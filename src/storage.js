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
async function uploadFirmwareImage(fwId, buffer, contentType) {
  const storage = getStorage();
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

/** 仅供服务端校验原始分区表及复制封面；固件大文件仍通过预签名 URL 直接下载。 */
async function readFirmwareAsset(relKey) {
  return getStorage().readFile({ fileKey: withPrefix(relKey) });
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

// ---------- 侧边广告图（二维码） ----------

/** 上传广告图，返回存储的 key */
async function uploadAd(adId, filePath, contentType) {
  const storage = getStorage();
  const buffer = fs.readFileSync(filePath);
  const ext = contentType === 'image/png' ? '.png'
    : contentType === 'image/jpeg' ? '.jpg'
    : contentType === 'image/webp' ? '.webp' : '.bin';
  const fullKey = await storage.uploadFile({
    fileContent: buffer,
    fileName: withPrefix(`ads/${adId}${ext}`),
    contentType,
  });
  return stripPrefix(fullKey);
}

/** 获取广告图预签名 URL */
async function getAdUrl(relKey, expireSeconds = PRESIGN_TTL) {
  const storage = getStorage();
  return storage.generatePresignedUrl({ key: withPrefix(relKey), expireTime: expireSeconds });
}

/** 删除广告图 */
async function deleteAd(relKey) {
  const storage = getStorage();
  return storage.deleteFile({ fileKey: withPrefix(relKey) }).catch(() => false);
}

// ---------- 游戏封面 / 设备图（多游戏多设备，schema v2） ----------

function imgExt(contentType) {
  return contentType === 'image/png' ? '.png'
    : contentType === 'image/jpeg' ? '.jpg'
    : contentType === 'image/webp' ? '.webp' : '.bin';
}

/** 上传游戏封面图，返回存储的 key */
async function uploadGameCover(gameId, filePath, contentType) {
  const storage = getStorage();
  const buffer = fs.readFileSync(filePath);
  const fullKey = await storage.uploadFile({
    fileContent: buffer,
    fileName: withPrefix(`game-covers/${gameId}${imgExt(contentType)}`),
    contentType,
  });
  return stripPrefix(fullKey);
}

/** 上传设备图，返回存储的 key */
async function uploadDeviceImage(deviceId, filePath, contentType) {
  const storage = getStorage();
  const buffer = fs.readFileSync(filePath);
  const fullKey = await storage.uploadFile({
    fileContent: buffer,
    fileName: withPrefix(`device-images/${deviceId}${imgExt(contentType)}`),
    contentType,
  });
  return stripPrefix(fullKey);
}

/** 通用图片预签名 URL（与 getFirmwareImageUrl 同实现，供游戏封面/设备图使用） */
async function getImageUrl(relKey, expireSeconds = PRESIGN_TTL) {
  const storage = getStorage();
  return storage.generatePresignedUrl({ key: withPrefix(relKey), expireTime: expireSeconds });
}

/** 通用图片删除 */
async function deleteImage(relKey) {
  const storage = getStorage();
  return storage.deleteFile({ fileKey: withPrefix(relKey) }).catch(() => false);
}

// ---------- 数据库备份 ----------

const DB_BACKUP_PREFIX = 'db/';
const DB_BACKUP_MAIN = 'flasher.db';
const DB_BACKUP_WAL = 'flasher.db-wal';
const DB_BACKUP_SHM = 'flasher.db-shm';
// 保留 10 份：线上事故（2026-09）表明空备份会随部署积压，5 份窗口太窄会把含固件的旧备份挤掉
const MAX_DB_BACKUPS = 10;

/** 列出 db/ 前缀下的所有 db 文件，按时间倒序（最新的在前） */
async function listDbBackups() {
  const storage = getStorage();
  const result = await storage.listFiles({ prefix: withPrefix(DB_BACKUP_PREFIX), maxKeys: 50 });
  // 只保留主 .db 文件，按名称倒序（UUID 前缀大致可排序，但更可靠的是靠 LastModified）
  const dbFiles = result.keys.filter((k) => {
    const name = k.Key ? k.Key.split('/').pop() : k.split('/').pop();
    return name.endsWith('.db') && !name.endsWith('.db-wal') && !name.endsWith('.db-shm');
  });
  // listFiles 返回的 key 格式可能是 string 或 { Key }，做兼容。
  // SDK 不返回 LastModified，按文件名中的时间戳（flasher_<ts>.db）倒序。
  const tsOf = (key) => {
    const m = /flasher_(\d{10,})/.exec(key);
    return m ? Number(m[1]) : 0;
  };
  return dbFiles
    .map((k) => ({ key: typeof k === 'string' ? k : k.Key }))
    .sort((a, b) => tsOf(b.key) - tsOf(a.key));
}

/**
 * 从对象存储恢复数据库到本地路径。
 * 返回 'restored'（已恢复）| 'local'（本地已有库，跳过）| 'empty'（无备份/失败）。
 * 仅在本地库不存在或为空时才覆盖——备份用于"本地数据丢失"场景（新沙箱/数据卷清空），
 * 正常运行中以本地库为准，避免陈旧的远端备份覆盖较新的本地数据。
 */
async function restoreDb(localPath) {
  if (fs.existsSync(localPath) && fs.statSync(localPath).size > 0) {
    return 'local';
  }
  const storage = getStorage();
  try {
    const backups = await listDbBackups();
    if (!backups.length) return 'empty';
    const latestKey = backups[0].key;
    const latestFullKey = latestKey.startsWith(STORAGE_PREFIX) ? latestKey : withPrefix(latestKey);

    // 读取主 db 文件（新格式备份已 checkpoint，主文件即完整快照）
    const buf = await storage.readFile({ fileKey: latestFullKey });
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    fs.writeFileSync(localPath, buf);
    // 清掉可能残留的跨代 WAL/SHM，防止与恢复快照错配
    for (const suffix of ['-wal', '-shm']) {
      try { fs.rmSync(localPath + suffix, { force: true }); } catch { /* 忽略 */ }
    }
    console.log(`[storage] 数据库已从对象存储恢复（${buf.length} 字节）`);
    return 'restored';
  } catch (e) {
    console.warn('[storage] 恢复数据库失败，将使用空库启动:', e.message);
    return 'empty';
  }
}

/** 读取指定 key 的数据库备份内容（只读，不落地本地库路径）。返回 Buffer */
async function fetchBackup(key) {
  const storage = getStorage();
  const fullKey = key.startsWith(STORAGE_PREFIX) ? key : withPrefix(key);
  return storage.readFile({ fileKey: fullKey });
}

/** 删除旧备份：保留最新 MAX_DB_BACKUPS 个主 .db，其余（含旧格式遗留的 wal/shm 孤儿文件）全部清除 */
async function cleanupOldBackups() {
  const storage = getStorage();
  try {
    const result = await storage.listFiles({ prefix: withPrefix(DB_BACKUP_PREFIX), maxKeys: 200 });
    const allKeys = result.keys.map((k) => (typeof k === 'string' ? k : k.Key));
    const backups = await listDbBackups(); // 已按文件名时间戳倒序
    const keep = new Set(
      backups.slice(0, MAX_DB_BACKUPS).map((b) =>
        b.key.startsWith(STORAGE_PREFIX) ? b.key : withPrefix(b.key)
      )
    );
    for (const key of allKeys) {
      const full = key.startsWith(STORAGE_PREFIX) ? key : withPrefix(key);
      if (!keep.has(full)) {
        await storage.deleteFile({ fileKey: full }).catch(() => {});
      }
    }
  } catch (e) {
    console.warn('[storage] 清理旧备份失败:', e.message);
  }
}

/** 备份本地数据库到对象存储（失败不抛出，仅打日志） */
let _backupTimer = null;
let _backupPending = false;
let _backupPath = null;
let _backupPauses = 0;
let _lastBackupTimestamp = 0;
function scheduleBackup(localPath, delayMs = 2000) {
  _backupPending = true;
  _backupPath = localPath;
  if (_backupTimer || _backupPauses) return;
  _backupTimer = setTimeout(async () => {
    _backupTimer = null;
    if (!_backupPending) return;
    _backupPending = false;
    try {
      await doBackup(_backupPath);
      await cleanupOldBackups().catch(e => console.warn('[storage] 清理旧备份失败:', e.message));
    } catch (e) {
      console.warn('[storage] 数据库备份失败:', e.message);
    }
  }, delayMs);
}

/** 发布流程暂时修改 DB 时暂停延迟备份，结束或回滚后再拍最终状态。 */
function pauseScheduledBackups() {
  _backupPauses++;
  if (_backupTimer) { clearTimeout(_backupTimer); _backupTimer = null; }
  let resumed = false;
  return () => {
    if (resumed) return;
    resumed = true;
    _backupPauses--;
    if (!_backupPauses && _backupPending) scheduleBackup(_backupPath);
  };
}

async function doBackup(localPath) {
  const storage = getStorage();
  // WAL 模式下近期写入都在 -wal 文件里，主 .db 可能只是 4096 字节空壳。
  // 先做 TRUNCATE checkpoint：把 WAL 合并进主文件并清空 WAL，
  // 使主 .db 成为完整自包含快照（单文件即可恢复，无需配对 WAL/SHM——
  // SDK 上传会自动给文件名加随机后缀，WAL/SHM 的 key 恢复时无法配对，备份它们没有意义）。
  try {
    const { DatabaseSync } = require('node:sqlite');
    const ck = new DatabaseSync(localPath);
    const result = ck.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    if (result.busy) { ck.close(); throw new Error('数据库 checkpoint 忙'); }
    ck.close();
  } catch (e) {
    throw new Error('数据库 checkpoint 失败：' + e.message);
  }
  // 备份主 db 文件（使用时间戳确保唯一性，同时便于恢复时找最新的）
  const timestamp = Math.max(Date.now(), _lastBackupTimestamp + 1);
  _lastBackupTimestamp = timestamp;
  const mainName = `flasher_${timestamp}.db`;
  const buf = fs.readFileSync(localPath);
  await storage.uploadFile({
    fileContent: buf,
    fileName: withPrefix(DB_BACKUP_PREFIX + mainName),
    contentType: 'application/octet-stream',
  });
  console.log(`[storage] 数据库已备份到对象存储（${buf.length} 字节，时间戳 ${timestamp}）`);
  await cleanupOldBackups().catch(e => console.warn('[storage] 清理旧备份失败:', e.message));
}

// 对象存储可能在文件名末尾附加随机后缀，按上传前的时间戳和摘要识别。
const webPrefix = withPrefix('web-assets/');
async function listWebBundles() {
  const result = await getStorage().listFiles({prefix:webPrefix,maxKeys:50});
  return result.keys.flatMap(item => {
    const key = typeof item === 'string' ? item : item.Key;
    if (!key?.startsWith(webPrefix)) return [];
    const match = /^(\d{13})-([a-f0-9]{64})(?:_[\w-]+)?\.gz$/.exec(key.slice(webPrefix.length));
    return match ? [{key,stamp:Number(match[1]),hash:match[2]}] : [];
  }).sort((a,b)=>b.stamp-a.stamp);
}
function putWebBundle(hash,bytes) {
  return getStorage().uploadFile({fileName:webPrefix+Date.now()+'-'+hash+'.gz',
    fileContent:bytes,contentType:'application/octet-stream'});
}
function readWebBundle(key) { return getStorage().readFile({fileKey:key}); }
function deleteWebBundle(key) {
  if (!key.startsWith(webPrefix)) throw Error('无效的静态资源路径');
  return getStorage().deleteFile({fileKey:key});
}

module.exports = {
  listWebBundles, putWebBundle, readWebBundle, deleteWebBundle,
  isAvailable,
  PRESIGN_TTL,
  // firmware
  uploadFirmwareBin, uploadFirmwareImage, readFirmwareImage: readFirmwareAsset,
  getFirmwareBinUrl, getFirmwareImageUrl, readFirmwarePartition: readFirmwareAsset,
  deleteFirmwareFiles,
  // slides
  uploadSlide, getSlideUrl, deleteSlide,
  // ads
  uploadAd, getAdUrl, deleteAd,
  // games / devices images
  uploadGameCover, uploadDeviceImage, getImageUrl, deleteImage,
  // db backup
  restoreDb, listDbBackups, fetchBackup, scheduleBackup, pauseScheduledBackups, backupNow: doBackup,
};
