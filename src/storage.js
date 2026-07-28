'use strict';
/**
 * 对象存储封装：S3 兼容存储（coze-coding-dev-sdk）
 *
 * 环境变量：
 *   COZE_BUCKET_ENDPOINT_URL - 对象存储端点
 *   COZE_BUCKET_NAME         - 桶名称
 *   STORAGE_PREFIX           - 可选：对象 key 前缀（默认 stickmon-flasher/）
 *   PRESIGN_URL_TTL          - 可选：预签名 URL 有效期（秒，默认 600）
 *
 * 安全说明：预签名 URL 在有效期内可无限次下载且流量不经过本服务，
 * 过长有效期会被利用刷对象存储流量。默认 10 分钟，足以覆盖
 * "获取 manifest → 下载 5 个 bin（<8MB）" 的完整刷机流程。
 */

const { S3Storage } = require('coze-coding-dev-sdk');
const path = require('path');
const fs = require('fs');

const STORAGE_PREFIX = process.env.STORAGE_PREFIX || 'stickmon-flasher/';
const PRESIGN_TTL = Number(process.env.PRESIGN_URL_TTL || 600);

function withPrefix(key) {
  return STORAGE_PREFIX + key;
}

function stripPrefix(key) {
  return key.startsWith(STORAGE_PREFIX) ? key.slice(STORAGE_PREFIX.length) : key;
}

let _storage = null;
function getStorage() {
  if (!_storage) {
    _storage = new S3Storage({
      endpointUrl: process.env.COZE_BUCKET_ENDPOINT_URL,
      accessKey: '',
      secretKey: '',
      bucketName: process.env.COZE_BUCKET_NAME,
      region: 'cn-beijing',
    });
  }
  return _storage;
}

/** 判断对象存储是否可用（环境变量是否配置） */
function isAvailable() {
  return !!(process.env.COZE_BUCKET_ENDPOINT_URL && process.env.COZE_BUCKET_NAME);
}

// ---------- 固件文件 ----------

/** 上传固件 bin 文件，返回存储的 key（相对路径，不含前缀） */
async function uploadFirmwareBin(fwId, fileName, filePath, contentType = 'application/octet-stream') {
  const storage = getStorage();
  const buffer = fs.readFileSync(filePath);
  const fullKey = await storage.uploadFile({
    fileContent: buffer,
    fileName: withPrefix(`firmwares/${fwId}/${fileName}`),
    contentType,
  });
  return stripPrefix(fullKey);
}

/** 上传固件封面图，返回存储的 key */
async function uploadFirmwareImage(fwId, filePath, contentType) {
  const storage = getStorage();
  const buffer = fs.readFileSync(filePath);
  const ext = contentType === 'image/png' ? '.png'
    : contentType === 'image/jpeg' ? '.jpg'
    : contentType === 'image/webp' ? '.webp' : '.bin';
  const fullKey = await storage.uploadFile({
    fileContent: buffer,
    fileName: withPrefix(`firmware-images/${fwId}${ext}`),
    contentType,
  });
  return stripPrefix(fullKey);
}

/** 获取固件 bin 文件的预签名下载 URL */
async function getFirmwareBinUrl(relKey, expireSeconds = PRESIGN_TTL) {
  const storage = getStorage();
  return storage.generatePresignedUrl({ key: withPrefix(relKey), expireTime: expireSeconds });
}

/** 获取固件封面图的预签名 URL */
async function getFirmwareImageUrl(relKey, expireSeconds = PRESIGN_TTL) {
  const storage = getStorage();
  return storage.generatePresignedUrl({ key: withPrefix(relKey), expireTime: expireSeconds });
}

/** 删除固件相关所有文件（bin + 封面）
 *  @param {string[]} binKeys - bin 文件的存储 key 数组（相对路径，不含前缀）
 *  @param {string|null} imageKey - 封面图存储 key
 */
async function deleteFirmwareFiles(binKeys, imageKey) {
  const storage = getStorage();
  const tasks = [];
  for (const key of binKeys || []) {
    if (key) tasks.push(storage.deleteFile({ fileKey: withPrefix(key) }).catch(() => {}));
  }
  if (imageKey) {
    tasks.push(storage.deleteFile({ fileKey: withPrefix(imageKey) }).catch(() => {}));
  }
  await Promise.all(tasks);
}

// ---------- 轮播图 ----------

/** 上传轮播图，返回存储的 key */
async function uploadSlide(slideId, filePath, contentType) {
  const storage = getStorage();
  const buffer = fs.readFileSync(filePath);
  const ext = contentType === 'image/png' ? '.png'
    : contentType === 'image/jpeg' ? '.jpg'
    : contentType === 'image/webp' ? '.webp' : '.bin';
  const fullKey = await storage.uploadFile({
    fileContent: buffer,
    fileName: withPrefix(`slides/${slideId}${ext}`),
    contentType,
  });
  return stripPrefix(fullKey);
}

/** 获取轮播图预签名 URL */
async function getSlideUrl(relKey, expireSeconds = PRESIGN_TTL) {
  const storage = getStorage();
  return storage.generatePresignedUrl({ key: withPrefix(relKey), expireTime: expireSeconds });
}

/** 删除轮播图 */
async function deleteSlide(relKey) {
  const storage = getStorage();
  return storage.deleteFile({ fileKey: withPrefix(relKey) }).catch(() => false);
}

// ---------- 数据库备份 ----------

const DB_BACKUP_PREFIX = 'db/';
const DB_BACKUP_MAIN = 'flasher.db';
const DB_BACKUP_WAL = 'flasher.db-wal';
const DB_BACKUP_SHM = 'flasher.db-shm';
const MAX_DB_BACKUPS = 5;

/** 列出 db/ 前缀下的所有 db 文件，按时间倒序（最新的在前） */
async function listDbBackups() {
  const storage = getStorage();
  const result = await storage.listFiles({ prefix: withPrefix(DB_BACKUP_PREFIX), maxKeys: 50 });
  // 只保留主 .db 文件，按名称倒序（UUID 前缀大致可排序，但更可靠的是靠 LastModified）
  const dbFiles = result.keys.filter((k) => {
    const name = k.Key ? k.Key.split('/').pop() : k.split('/').pop();
    return name.endsWith('.db') && !name.endsWith('.db-wal') && !name.endsWith('.db-shm');
  });
  // listFiles 返回的 key 格式可能是 string 或 { Key, LastModified }，做兼容
  return dbFiles.map((k) => typeof k === 'string' ? { key: k } : { key: k.Key }).sort((a, b) =>
    (b.LastModified || 0) - (a.LastModified || 0)
  );
}

/** 从对象存储恢复数据库到本地路径（不存在则返回 false） */
async function restoreDb(localPath) {
  const storage = getStorage();
  try {
    const backups = await listDbBackups();
    if (!backups.length) return false;
    const latestKey = backups[0].key;
    const latestFullKey = latestKey.startsWith(STORAGE_PREFIX) ? latestKey : withPrefix(latestKey);
    // 提取 UUID 前缀，用于匹配 wal/shm
    const latestName = latestFullKey.split('/').pop();
    const uuidPrefix = latestName.replace('.db', '').replace(/^flasher_?/, '');
    const basePrefix = withPrefix(DB_BACKUP_PREFIX);
    const keyWithoutPrefix = latestFullKey.startsWith(STORAGE_PREFIX)
      ? latestFullKey.slice(STORAGE_PREFIX.length)
      : latestFullKey;
    const dirPart = keyWithoutPrefix.slice(0, keyWithoutPrefix.lastIndexOf('/') + 1);

    // 读取主 db 文件
    const buf = await storage.readFile({ fileKey: latestFullKey });
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    fs.writeFileSync(localPath, buf);

    // 尝试读取 WAL / SHM（文件名带相同的 UUID 前缀）
    for (const [suffix, targetSuffix] of [['.db-wal', '-wal'], ['.db-shm', '-shm']]) {
      try {
        // WAL/SHM 的 key 规律：db/flasher_<uuid>.db-wal
        const walName = latestName.replace('.db', suffix);
        const walKey = withPrefix(DB_BACKUP_PREFIX + walName);
        const walBuf = await storage.readFile({ fileKey: walKey });
        fs.writeFileSync(localPath + targetSuffix, walBuf);
      } catch { /* 忽略，不影响启动 */ }
    }
    console.log(`[storage] 数据库已从对象存储恢复（${buf.length} 字节）`);
    return true;
  } catch (e) {
    console.warn('[storage] 恢复数据库失败，将使用空库启动:', e.message);
    return false;
  }
}

/** 删除旧的数据库备份，保留最新的 MAX_DB_BACKUPS 个 */
async function cleanupOldBackups() {
  const storage = getStorage();
  try {
    const backups = await listDbBackups();
    if (backups.length <= MAX_DB_BACKUPS) return;
    const toDelete = backups.slice(MAX_DB_BACKUPS);
    for (const b of toDelete) {
      const key = b.key.startsWith(STORAGE_PREFIX) ? b.key : withPrefix(b.key);
      const name = key.split('/').pop();
      const uuidPart = name.replace('.db', '').replace(/^flasher_?/, '');
      await storage.deleteFile({ fileKey: key }).catch(() => {});
      // 同时删除对应的 wal/shm
      for (const suffix of ['.db-wal', '.db-shm']) {
        const walName = name.replace('.db', suffix);
        const walKey = withPrefix(DB_BACKUP_PREFIX + walName);
        await storage.deleteFile({ fileKey: walKey }).catch(() => {});
      }
    }
  } catch (e) {
    console.warn('[storage] 清理旧备份失败:', e.message);
  }
}

/** 备份本地数据库到对象存储（失败不抛出，仅打日志） */
let _backupTimer = null;
let _backupPending = false;
function scheduleBackup(localPath, delayMs = 2000) {
  _backupPending = true;
  if (_backupTimer) return;
  _backupTimer = setTimeout(async () => {
    _backupTimer = null;
    if (!_backupPending) return;
    _backupPending = false;
    try {
      await doBackup(localPath);
      await cleanupOldBackups();
    } catch (e) {
      console.warn('[storage] 数据库备份失败:', e.message);
    }
  }, delayMs);
}

async function doBackup(localPath) {
  const storage = getStorage();
  // 备份主 db 文件（使用时间戳确保唯一性，同时便于恢复时找最新的）
  const timestamp = Date.now();
  const mainName = `flasher_${timestamp}.db`;
  const buf = fs.readFileSync(localPath);
  const mainKey = await storage.uploadFile({
    fileContent: buf,
    fileName: withPrefix(DB_BACKUP_PREFIX + mainName),
    contentType: 'application/octet-stream',
  });
  // 备份 WAL / SHM（如果存在）
  for (const [suffix, fileSuffix] of [['-wal', '.db-wal'], ['-shm', '.db-shm']]) {
    const p = localPath + suffix;
    if (fs.existsSync(p)) {
      const wbuf = fs.readFileSync(p);
      const walName = `flasher_${timestamp}${fileSuffix}`;
      await storage.uploadFile({
        fileContent: wbuf,
        fileName: withPrefix(DB_BACKUP_PREFIX + walName),
        contentType: 'application/octet-stream',
      }).catch(() => {});
    }
  }
  console.log(`[storage] 数据库已备份到对象存储（${buf.length} 字节，时间戳 ${timestamp}）`);
}

module.exports = {
  isAvailable,
  PRESIGN_TTL,
  // firmware
  uploadFirmwareBin, uploadFirmwareImage,
  getFirmwareBinUrl, getFirmwareImageUrl,
  deleteFirmwareFiles,
  // slides
  uploadSlide, getSlideUrl, deleteSlide,
  // db backup
  restoreDb, scheduleBackup,
};
