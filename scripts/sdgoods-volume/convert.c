// 使用 LittleFS 和 ESP-IDF FatFs 转换谷仓、微雪旧相册。源镜像始终只读。
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "lfs.h"
#include "ff.h"
#include "diskio.h"

enum { sector = 4096, fat_sectors = 204 };
static unsigned char fat[fat_sectors * sector], block[sector];
static FILE *source;
// 0 号盘是新相册，1 号盘是去掉磨损均衡层的微雪 brainfs。只允许读源盘。
static unsigned brain_sectors;
static int read_block(const struct lfs_config *cfg, lfs_block_t id, lfs_off_t off, void *dst, lfs_size_t n) {
    if (id >= cfg->block_count || off > sector || n > sector-off ||
        fseek(source, id * sector + off, SEEK_SET) || fread(dst, 1, n, source) != n) return LFS_ERR_IO;
    return 0;
}
DSTATUS disk_initialize(BYTE drive) { return drive == 0 || (drive == 1 && brain_sectors) ? 0 : STA_NOINIT; }
DSTATUS disk_status(BYTE drive) { return disk_initialize(drive); }
DRESULT disk_read(BYTE drive, BYTE *buf, LBA_t at, UINT count) {
    if (drive == 1) {
        if (at >= brain_sectors || count > brain_sectors-at) return RES_PARERR;
        return fseek(source,at*sector,SEEK_SET) || fread(buf,sector,count,source)!=count ? RES_ERROR : RES_OK;
    }
    if (drive || at >= fat_sectors || count > fat_sectors-at) return RES_PARERR;
    memcpy(buf, fat + at*sector, count*sector); return RES_OK;
}
DRESULT disk_write(BYTE drive, const BYTE *buf, LBA_t at, UINT count) {
    if (drive || at >= fat_sectors || count > fat_sectors-at) return RES_PARERR;
    memcpy(fat + at*sector, buf, count*sector); return RES_OK;
}
DRESULT disk_ioctl(BYTE drive, BYTE cmd, void *buf) {
    if (drive) return RES_PARERR;
    switch (cmd) {
        case GET_SECTOR_COUNT: *(LBA_t *)buf=fat_sectors; break;
        case GET_BLOCK_SIZE: *(DWORD *)buf=1; break;
        case CTRL_SYNC: break;
        default: return RES_PARERR;
    }
    return RES_OK;
}
static int known_file(const char *name) {
    if (!strcmp(name,"save-a.bin") || !strcmp(name,"save-b.bin")) return 1;
    return strlen(name)==11 && !strncmp(name,"slot",4) && name[4]>='0' && name[4]<='4' && !strcmp(name+5,".photo");
}
static int copy_file(lfs_t *fs, const struct lfs_info *info) {
    char name[64];
    int n = snprintf(name,sizeof(name),"photos/%s",info->name);
    if (n < 0 || (size_t)n >= sizeof(name) || info->size > sizeof(fat)) return -1;
    lfs_file_t old;
    FIL fresh;
    if (lfs_file_open(fs,&old,name,LFS_O_RDONLY) || f_open(&fresh,name,FA_CREATE_NEW|FA_WRITE)) return -1;
    for (size_t off=0; off<info->size;) {
        size_t len=info->size-off < sector ? info->size-off : sector;
        UINT written=0;
        if (lfs_file_read(fs,&old,block,len)!=(lfs_ssize_t)len ||
            f_write(&fresh,block,len,&written) || written!=len) return -1;
        off+=len;
    }
    // 重新按原文件名打开目标，验证长文件名与实际文件内容。
    if (f_close(&fresh) || f_open(&fresh,name,FA_READ) ||
        f_size(&fresh) != info->size || lfs_file_rewind(fs,&old)) return -1;
    unsigned char check[sector];
    for (size_t off = 0; off < info->size;) {
        size_t len = info->size - off < sector ? info->size - off : sector;
        UINT count = 0;
        if (lfs_file_read(fs,&old,block,len) != (lfs_ssize_t)len ||
            f_read(&fresh,check,len,&count) || count != len || memcmp(block,check,len)) return -1;
        off += len;
    }
    return lfs_file_close(fs,&old) || f_close(&fresh) ? -1 : 0;
}
static int copy_directory(lfs_t *fs, const char *path, int root) {
    lfs_dir_t dir;
    if (lfs_dir_open(fs,&dir,path)) return -1;
    struct lfs_info info;
    int result;
    while ((result=lfs_dir_read(fs,&dir,&info))>0) {
        if (!strcmp(info.name,".") || !strcmp(info.name,"..")) continue;
        if (root) {
            if (info.type!=LFS_TYPE_DIR || strcmp(info.name,"photos") || copy_directory(fs,"photos",0)) return -1;
        } else {
            // 只转换有明确固件读写语义的文件。未知文件保留在原件并停止刷入。
            if (info.type!=LFS_TYPE_REG || !known_file(info.name) || copy_file(fs,&info)) return -1;
        }
    }
    return result < 0 ? -1 : lfs_dir_close(fs,&dir);
}
// 只搬运 /brain/photos 内固件认识的文件。助手目录留在原始备份里。
static int copy_brain_file(const FILINFO *info) {
    char name[80];
    int n=snprintf(name,sizeof(name),"1:/photos/%s",info->fname);
    if (n<0 || (size_t)n>=sizeof(name) || info->fsize>sizeof(fat)) return -1;
    FIL old, fresh;
    if (f_open(&old,name,FA_READ) || f_open(&fresh,name+2,FA_CREATE_NEW|FA_WRITE)) return -1;
    for (unsigned pass=0; pass<2; pass++) {
        if (pass && (f_close(&fresh) || f_open(&fresh,name+2,FA_READ) ||
                     f_size(&fresh)!=info->fsize || f_lseek(&old,0))) return -1;
        while (!f_eof(&old)) {
            UINT got, count;
            unsigned char check[sector];
            if (f_read(&old,block,sector,&got) || !got) return -1;
            if (pass) {
                if (f_read(&fresh,check,got,&count) || count!=got || memcmp(block,check,got)) return -1;
            } else if (f_write(&fresh,block,got,&count) || count!=got) return -1;
        }
    }
    return f_close(&old) || f_close(&fresh) ? -1 : 0;
}
static int copy_brain(void) {
    FATFS old;
    FF_DIR dir;
    FILINFO info;
    if (f_mount(&old,"1:",1) || old.fs_type!=FS_FAT12) return -1;
    // 只有确认目录不存在，才能按没有相册处理。同名普通文件属于异常布局。
    FRESULT result=f_stat("1:/photos",&info);
    if (result==FR_NO_FILE) return f_mount(NULL,"1:",0);
    if (result || !(info.fattrib & AM_DIR) || f_opendir(&dir,"1:/photos")) return -1;
    while (!(result=f_readdir(&dir,&info)) && info.fname[0]) {
        for (char *p=info.fname; *p; ++p) if (*p>='A' && *p<='Z') *p+='a'-'A';
        if ((info.fattrib & AM_DIR) || !known_file(info.fname) || copy_brain_file(&info)) return -1;
    }
    return result || f_closedir(&dir) || f_mount(NULL,"1:",0) ? -1 : 0;
}
int main(void) {
    source=fopen("brain.bin","rb");
    int brain=source!=NULL;
    if (!brain) source=fopen("userdata.bin","rb");
    if (!source || fseek(source,0,SEEK_END)) return 1;
    long size=ftell(source);
    if (brain) {
        if (size!=1474*sector) return 1;
        brain_sectors=size/sector;
    } else if (size!=0xc0000 && size!=0x1c0000) return 1;
    struct lfs_config cfg={.read=read_block,.read_size=16,.prog_size=16,.block_size=sector,
        .block_count=size/sector,.cache_size=512,.lookahead_size=32,.block_cycles=500};
    lfs_t fs;
    if (!brain && lfs_mount(&fs,&cfg)) return 1;
    FATFS dest;
    MKFS_PARM format={.fmt=FM_FAT|FM_SFD,.n_fat=2,.n_root=128,.au_size=sector};
    memset(fat,0xff,sizeof(fat));
    if (f_mkfs("",&format,block,sizeof(block)) || f_mount(&dest,"",1) ||
        f_mkdir("photos")) return 1;
    if (brain ? copy_brain() : (copy_directory(&fs,"/",1) || lfs_unmount(&fs))) return 1;
    if (f_mount(NULL,"",0)) return 1;
    FILE *out=fopen("fat.bin","wb");
    if (!out || fwrite(fat,1,sizeof(fat),out)!=sizeof(fat) || fclose(out)) return 1;
    return 0;
}
