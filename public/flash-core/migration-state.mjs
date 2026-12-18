// 仅检查设备现状。刷入、备份、恢复和断开连接共用这个判断。
import * as shared from '../device-backup-core.js';
import {recognizeLayout,validateChip} from './save-core.mjs';
import {sdgoodsDynamicSlots} from './sdgoods-slots.mjs';
import {isPhotoConfig} from './preflight-extract.mjs';

const core = shared.default || globalThis.DeviceBackupCore;
const SECTOR = 0x1000;
const GAME = 0x620000, PHOTOS = 0x640000, PHOTOS_SIZE = 0xd0000;
const erased = bytes => bytes.every(byte => byte === 0xff);

async function read(io,address,size) {
  const bytes = await io.read(address,size);
  if (!(bytes instanceof Uint8Array) || bytes.length !== size) throw Error('读取设备迁移状态不完整。');
  return bytes;
}

async function isBlank(io,address,size,md5) {
  if (io.digest) {
    return await io.digest(address,size) === md5(new Uint8Array(size).fill(0xff));
  }
  return erased(await read(io,address,size));
}

// 旧资源镜像启用了 SPIFFS 的位置签名，每块的签名都与容量、块号有关。
// 即使待搬移的相册尚未格式化，也能识别旧资源被局部替换的情况。
export function oldResourceBlock(bytes,address,layout) {
  const blocks = (layout === 'claw' ? 0x400000 : 0x900000) / SECTOR;
  const index = (address - GAME) / SECTOR;
  return (bytes[252] | bytes[253] << 8) === ((0x0529 ^ 256 ^ (blocks - index)) & 0xffff);
}

export async function hasRelocationEvidence(io,md5,layout='old') {
  const first = await read(io,GAME,SECTOR);
  const photoStart = await read(io,PHOTOS,SECTOR);
  const lastAddress = PHOTOS + PHOTOS_SIZE - SECTOR;
  const photoEnd = await read(io,lastAddress,SECTOR);
  if (isPhotoConfig(photoEnd,PHOTOS_SIZE)) return true;
  if (layout === 'sd16' || layout === 'sd32') {
    // 两种旧布局都从 GAME 开始存 LittleFS；复制完相册后这里才会整段擦除。
    return erased(first) && await isBlank(io,GAME,0x20000,md5);
  }
  if (oldResourceBlock(first,GAME,layout)) {
    return !oldResourceBlock(photoStart,PHOTOS,layout) || !oldResourceBlock(photoEnd,lastAddress,layout);
  }
  // 初始化 gamesave 中途断电时，旧资源前几页可能已擦除，而后面的旧资源仍在。
  const resource = PHOTOS + PHOTOS_SIZE;
  if (oldResourceBlock(await read(io,resource,SECTOR),resource,layout)) return true;
  return erased(first) && await isBlank(io,GAME,0x20000,md5);
}

export async function inspectMigrationState(io,md5,journal) {
  const chip = await io.identity();
  const capacity = chip.flashSize / 1048576;
  if (chip.family !== 'ESP32-S3' || ![16,32].includes(capacity)) return {state:'normal'};
  validateChip(chip,capacity === 16 ? 'waveshare-v2' : 'sdgoods');
  const mac = chip.mac;
  const phase = await journal.phase(mac);
  const file = phase === undefined ? undefined : await journal.get(mac);
  const sha256 = file?.sha256;
  if (phase && !file) throw Error('迁移记录已变化，请重新连接。');
  if (phase && phase !== 'backed-up') return {state:'pending',mac,phase,sha256,firstInstall:Boolean(file.initialTable)};

  const table = await read(io,core.TABLE_OFFSET,core.TABLE_SIZE);
  const layout = recognizeLayout(table,md5);
  let uncertain = false;
  if (['old','claw','sd16','sd32'].includes(layout)) {
    uncertain = await hasRelocationEvidence(io,md5,layout);
  } else if (!layout && erased(table)) {
    // 只有玩家区域仍为空的无表设备，才可按空板安装。
    const playerAreas = [[0x9000,0x6000],[GAME,0x20000+PHOTOS_SIZE]];
    if (capacity === 32) playerAreas.push([0xf20000,0xc0000],[0x1e20000,0x1c0000]);
    else playerAreas.push([0xa30000,0x5d0000]);
    for (const [at,size] of playerAreas) {
      if (!await isBlank(io,at,size,md5)) { uncertain = true; break; }
    }
  } else if (!layout) {
    try { core.parsePartitions(table,md5,chip.flashSize); }
    catch { uncertain = capacity !== 32 || !sdgoodsDynamicSlots(table,md5); }
  }
  if (uncertain) return {state:'uncertain',mac,sha256,table};
  return {state:phase === 'backed-up' ? 'backed-up' : 'normal',mac,sha256};
}
