'use strict';
/** 微雪 V2 应用 OTA：离线签名发布、独立 stable/beta 指针与直达对象存储下载。
 * OTA_PUBLIC_BASE_URL：本机文件模式对外 HTTPS 地址；不信任请求 Host。
 * OTA_DEVICE_SLUG：额外的管理端 V2 设备 slug；规范名及历史名自动兼容。
 * 私钥只留在固件构建机，服务器仅持有公钥。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const store = require('./db');
const { consumeBytes } = require('./ratelimit');
const { deviceSlugs, supportsCombo } = require('../public/device-backup-core');
const { RELEASE_STATUSES, isAdmin } = require('./release-access');
const { readFirmwarePartition, validateV2OtaTable, resolveUsbFiles, layoutError } = require('./firmware-layout');
const PUBLIC_KEY = fs.readFileSync(path.join(__dirname, '../config/ota-public-key.pem'));
const TARGET = 'waveshare-amoled-1.8-v2';
const LAYOUT = 'waveshare-v2-16m-v1';
const HEX = /^[0-9a-f]{64}$/;

function validSaveCompatibility(meta) {
  const version = value => Number.isInteger(value) && value > 0 && value <= 0xffff;
  if (!version(meta.saveSchema) || !version(meta.saveVersion)) return false;
  // 旧签名清单未声明读取范围，设备继续按同格式更新处理。
  if (meta.minSaveSchema === undefined && meta.minSaveVersion === undefined) return true;
  return version(meta.minSaveSchema) && version(meta.minSaveVersion) &&
    meta.minSaveSchema <= meta.saveSchema && meta.minSaveVersion <= meta.saveVersion;
}

function decodeRelease(envelope, key = PUBLIC_KEY) {
  if (!envelope || typeof envelope.payload !== 'string' || typeof envelope.signature !== 'string' ||
      envelope.payload.length > 2800 || envelope.signature.length > 120) throw new Error('签名文件格式错误');
  const payload = Buffer.from(envelope.payload, 'base64'), signature = Buffer.from(envelope.signature, 'base64');
  if (payload.toString('base64') !== envelope.payload || signature.toString('base64') !== envelope.signature ||
      !crypto.verify('sha256', payload, key, signature)) throw new Error('发布签名无效');
  const meta = JSON.parse(payload.toString('utf8'));
  if (meta.debug !== false || meta.schema !== 1 || meta.target !== TARGET || !['lite', 'claw'].includes(meta.flavor) ||
      meta.layout !== LAYOUT || !validSaveCompatibility(meta) ||
      !Number.isSafeInteger(meta.build) || meta.build <= 0 || meta.build > 0xffffffff ||
      !Number.isInteger(meta.size) || meta.size <= 0 || meta.size > 0x300000 ||
      !HEX.test(meta.sha256) || !HEX.test(meta.resourceSha256) ||
      typeof meta.version !== 'string' || !meta.version || meta.version.length > 31) throw new Error('固件目标或兼容信息不支持');
  return meta;
}
function validateFirmware(db, id, meta) {
  const fw = store.getFirmware(db, id);
  if (!fw) throw new Error('固件不存在');
  const game = store.getGame(db, fw.gameId), device = store.getDevice(db, fw.deviceId);
  const app = fw.files.find(f => f.key === 'firmware');
  const resources = fw.files.find(f => f.key === 'littlefs');
  const ota = fw.files.find(f => f.key === 'boot_app0');
  if (!supportsCombo({ game, device }, process.env.OTA_DEVICE_SLUG) || device.flashMb !== 16 || device.chipFamily !== 'ESP32-S3' ||
      app?.offset !== 0x20000 || resources?.offset !== 0x620000 || ota?.offset !== 0xf000 ||
      app.size !== meta.size || app.sha256 !== meta.sha256) throw new Error('签名文件与微雪 V2 上传固件不匹配');
  return fw;
}

async function validateOtaFirmware(ctx, id, meta) {
  const fw = validateFirmware(ctx.db, id, meta);
  const bytes = await readFirmwarePartition(ctx, fw);
  let entries;
  try { entries = validateV2OtaTable(bytes); }
  catch (error) { throw layoutError('OTA 分区表不兼容：' + error.message); }
  const resolved = resolveUsbFiles(fw.files, entries);
  if (resolved.some((file, i) => file.offset !== fw.files[i].offset)) {
    throw layoutError('OTA 文件地址与原始 partitions.bin 不一致，请先核对 USB 构建包');
  }
  const current = validateFirmware(ctx.db, id, meta);
  if (JSON.stringify(current.files) !== JSON.stringify(fw.files)) throw layoutError('固件记录已更新，请重试');
  return current;
}
function initOtaSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS ota_releases (
    id TEXT PRIMARY KEY, firmware_id TEXT NOT NULL REFERENCES firmwares(id),
    target TEXT NOT NULL, flavor TEXT NOT NULL, build INTEGER NOT NULL,
    envelope TEXT NOT NULL, created_at INTEGER NOT NULL,
    UNIQUE(target, flavor, build)
  );
  CREATE TABLE IF NOT EXISTS ota_channels (
    target TEXT NOT NULL, flavor TEXT NOT NULL, channel TEXT NOT NULL,
    release_id TEXT NOT NULL REFERENCES ota_releases(id), updated_at INTEGER NOT NULL,
    PRIMARY KEY(target, flavor, channel)
  );`);
}

function channelAcceptsFirmware(fw, channel) {
  return channel === 'stable' ? fw?.releaseStatus === 'published'
    : ['beta', 'published'].includes(fw?.releaseStatus);
}

async function setChannelPointer(ctx, row, channel, decode) {
  const { db } = ctx;
  const fw = await validateOtaFirmware(ctx, row.firmware_id, decode(JSON.parse(row.envelope)));
  if (!channelAcceptsFirmware(fw, channel)) throw new Error(channel === 'stable'
    ? '请先将固件发布为正式版本，再推送正式 OTA' : '请先将固件设为内测或正式状态');
  const highKey = `ota_high_${row.flavor}_${channel}`;
  const max = db.prepare(`SELECT MAX(r.build) AS n FROM ota_channels c JOIN ota_releases r ON r.id=c.release_id
    WHERE c.target=? AND c.flavor=? AND c.channel=?`).get(TARGET, row.flavor, channel).n;
  const high = Number(store.getSetting(db, highKey) || max || 0);
  if (row.build < high) throw new Error('禁止降低通道 build；请以更高 build 发布修复版本');
  store.setSetting(db, highKey, String(row.build));
  db.prepare(`INSERT INTO ota_channels VALUES (?,?,?,?,?) ON CONFLICT(target,flavor,channel)
    DO UPDATE SET release_id=excluded.release_id,updated_at=excluded.updated_at`)
    .run(TARGET, row.flavor, channel, row.id, Date.now());
}

function inTransaction(db, write) {
  db.exec('BEGIN');
  try {
    write();
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// 上传替换与手动切换共用一个写锁和回滚流程。新包不继承旧包的邀请或 OTA 签名。
async function changeFirmwareState(ctx, fw, releaseStatus, otaReleaseId) {
  const { db, storage } = ctx;
  const decode = envelope => decodeRelease(envelope, ctx.otaPublicKey || PUBLIC_KEY);
  if (ctx.releaseWriting) throw Object.assign(new Error('固件发布正在保存，请稍后重试'), { status: 409 });
  const activate = ['beta', 'published'].includes(releaseStatus);
  if (activate && store.versionLocked(db, fw.gameId, fw.deviceId, fw.version, fw.id)) {
    throw Object.assign(new Error('此版本号已经正式发布，请使用新版本号'), { status: 409 });
  }
  const affected = [fw, ...(activate ? store.otherBetas(db, fw) : [])];
  const resumeBackups = storage?.pauseScheduledBackups?.();
  ctx.releaseWriting = true;
  try {
    const previousChannels = db.prepare('SELECT * FROM ota_channels').all();
    const previousHigh = db.prepare("SELECT key,value FROM settings WHERE key LIKE 'ota_high_%'").all();
    const previousLinks = affected.flatMap(record => store.listFirmwareTestLinks(db, record.id));
    inTransaction(db, () => {
      for (const record of affected) {
        const status = record.id === fw.id ? releaseStatus : 'withdrawn';
        store.updateFirmwareStatus(db, record.id, status);
        if (['draft', 'withdrawn'].includes(status)) db.prepare(`UPDATE firmware_test_links
          SET revoked_at=? WHERE firmware_id=? AND revoked_at IS NULL`).run(Date.now(), record.id);
        const removed = status === 'published' ? [] : status === 'beta' ? ['stable'] : ['stable', 'beta'];
        for (const channel of removed) db.prepare(`DELETE FROM ota_channels
          WHERE channel=? AND release_id IN (SELECT id FROM ota_releases WHERE firmware_id=?)`).run(channel, record.id);
      }
    });
    try {
      if (otaReleaseId) {
        const row = db.prepare('SELECT * FROM ota_releases WHERE id=? AND firmware_id=?').get(otaReleaseId, fw.id);
        if (!row) throw new Error('OTA 签名发布与此固件不匹配');
        await setChannelPointer(ctx, row, releaseStatus === 'published' ? 'stable' : 'beta', decode);
      }
      if (storage) await storage.backupNow(ctx.dbPath);
    } catch (err) {
      inTransaction(db, () => {
        for (const record of affected) {
          db.prepare('UPDATE firmwares SET release_status=?,updated_at=? WHERE id=?').run(record.releaseStatus, record.updatedAt, record.id);
          // 发布触发器会改时间，所以必须单独还原。
          db.prepare('UPDATE firmwares SET published_at=? WHERE id=?').run(record.publishedAt, record.id);
        }
        const restoreLink = db.prepare('UPDATE firmware_test_links SET revoked_at=? WHERE id=? AND firmware_id=?');
        for (const row of previousLinks) restoreLink.run(row.revokedAt, row.id, row.firmwareId);
        db.prepare('DELETE FROM ota_channels').run();
        const restoreChannel = db.prepare('INSERT INTO ota_channels VALUES (?,?,?,?,?)');
        for (const row of previousChannels) restoreChannel.run(row.target, row.flavor, row.channel, row.release_id, row.updated_at);
        db.prepare("DELETE FROM settings WHERE key LIKE 'ota_high_%'").run();
        for (const row of previousHigh) store.setSetting(db, row.key, row.value);
      });
      throw err;
    }
  } finally {
    ctx.releaseWriting = false;
    resumeBackups?.();
  }
}

function registerOtaRoutes(app, ctx, guards) {
  const { db, storage } = ctx;
  const decode = envelope => decodeRelease(envelope, ctx.otaPublicKey || PUBLIC_KEY);
  const { requireAdmin, apiLimiter, downloadLimiter, heavyGuard } = guards;
  // 写操作串行化，防两个发布或备份互相覆盖。
  let writing = false;
  async function mutate(req, res, next) {
    if (writing || ctx.releaseWriting) return res.status(409).json({ error: '固件发布正在保存，请稍后重试' });
    writing = true; ctx.releaseWriting = true;
    const resumeBackups = storage?.pauseScheduledBackups?.();
    try { await next(); } finally {
      writing = false; ctx.releaseWriting = false;
      resumeBackups?.();
    }
  }
  async function backup() {
    if (storage) await storage.backupNow(ctx.dbPath);
  }
  function releaseReadable(row, req, channel) {
    const fw = store.getFirmware(db, row.firmware_id);
    return db.prepare('SELECT channel FROM ota_channels WHERE release_id=?').all(row.id)
      .some(c => (!channel || c.channel === channel) && channelAcceptsFirmware(fw, c.channel) && (c.channel === 'stable' || isAdmin(db, req)));
  }
  app.get('/api/ota/v1/latest', apiLimiter, heavyGuard, async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    // 备份尚未完成时不暴露新指针；失败恢复后再开放检查。
    if (writing || ctx.releaseWriting) return res.status(503).json({ error: '更新发布正在保存，请稍后重试' });
    const { target, flavor, channel = 'stable' } = req.query;
    if (target !== TARGET || !['lite', 'claw'].includes(flavor) || !['stable', 'beta'].includes(channel))
      return res.status(400).json({ error: '不支持的更新目标' });
    if (channel === 'beta' && !isAdmin(db, req)) return res.status(401).json({ error: '内测 OTA 暂仅供管理员验证，设备内测接入尚未启用' });
    try {
      const row = db.prepare(`SELECT r.* FROM ota_channels c JOIN ota_releases r ON r.id=c.release_id
        WHERE c.target=? AND c.flavor=? AND c.channel=?`).get(target, flavor, channel);
      if (!row) return res.json({ noUpdate: true });
      const envelope = JSON.parse(row.envelope), meta = decode(envelope);
      const current = req.query.build;
      if (current !== undefined && !/^\d{1,10}$/.test(current)) return res.status(400).json({ error: 'build 格式错误' });
      if (current !== undefined && Number(current) >= meta.build) return res.json({ noUpdate: true });
      const fw = await validateOtaFirmware(ctx, row.firmware_id, meta);
      if (!channelAcceptsFirmware(fw, channel)) return res.json({ noUpdate: true });
      const entry = fw.files.find(f => f.key === 'firmware');
      let url;
      if (storage) url = await storage.getFirmwareBinUrl(entry.storageKey);
      else {
        const base = process.env.OTA_PUBLIC_BASE_URL;
        if (!base || !/^https:\/\//.test(base)) return res.status(503).json({ error: '配置 OTA_PUBLIC_BASE_URL HTTPS 地址' });
        url = new URL(`/api/ota/v1/releases/${row.id}/firmware.bin`, base).href;
      }
      if (!url.startsWith('https://')) throw new Error('固件下载地址必须使用 HTTPS');
      if (writing || ctx.releaseWriting) return res.status(503).json({ error: '更新发布正在保存，请稍后重试' });
      if (!releaseReadable(row, req, channel)) return res.json({ noUpdate: true });
      res.json({ ...envelope, url });
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      next(err);
    }
  });
  app.get('/api/ota/v1/releases/:id/firmware.bin', heavyGuard, downloadLimiter, async (req, res, next) => {
    try {
      if (writing || ctx.releaseWriting) return res.status(503).json({ error: '更新发布正在保存，请稍后重试' });
      const row = db.prepare('SELECT * FROM ota_releases WHERE id=?').get(req.params.id);
      if (!row) return res.sendStatus(404);
      if (!releaseReadable(row, req)) return res.sendStatus(404);
      const fw = await validateOtaFirmware(ctx, row.firmware_id, decode(JSON.parse(row.envelope)));
      const entry = fw.files.find(f => f.key === 'firmware');
      const url = storage ? await storage.getFirmwareBinUrl(entry.storageKey) : null;
      if (writing || ctx.releaseWriting) return res.status(503).json({ error: '更新发布正在保存，请稍后重试' });
      if (!releaseReadable(row, req)) return res.sendStatus(404);
      if (storage) return res.redirect(302, url);
      if (!consumeBytes(req, entry.size)) return res.sendStatus(429);
      res.set('Cache-Control', 'no-store'); res.set('X-Content-SHA256', entry.sha256);
      res.sendFile(path.join(ctx.dataDir, 'firmware', fw.id, entry.file));
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      next(err);
    }
  });
  app.get('/api/admin/ota', requireAdmin, (req, res) => {
    const releases = db.prepare('SELECT * FROM ota_releases ORDER BY created_at DESC').all()
      .map(r => ({ id: r.id, firmwareId: r.firmware_id, createdAt: r.created_at, ...decode(JSON.parse(r.envelope)) }));
    const slugs = deviceSlugs(process.env.OTA_DEVICE_SLUG);
    res.json({ releases, channels: db.prepare('SELECT * FROM ota_channels').all(), target: TARGET,
      deviceSlug: slugs.find(slug => store.getDeviceBySlug(db, slug)) || slugs[0], deviceSlugs: slugs });
  });

  /** 同一份文件由草稿转内测/正式；可在同一次保存中设置相应 OTA 通道。 */
  app.put('/api/admin/firmwares/:id/state', requireAdmin, async (req, res) => {
    const fw = store.getFirmware(db, req.params.id);
    if (!fw) return res.status(404).json({ error: '固件不存在' });
    const { releaseStatus, otaReleaseId, replaceBetaId } = req.body || {};
    if (!RELEASE_STATUSES.has(releaseStatus)) return res.status(400).json({ error: '发布状态无效' });
    if (otaReleaseId && !['beta', 'published'].includes(releaseStatus)) {
      return res.status(400).json({ error: '只有内测或正式版本可以推送 OTA' });
    }
    if (replaceBetaId !== undefined && replaceBetaId !== (store.otherBetas(db, fw)[0]?.id || '')) {
      return res.status(409).json({ error: '当前内测已变更，请刷新后重新确认' });
    }
    try {
      await changeFirmwareState(ctx, fw, releaseStatus, otaReleaseId);
      res.json({ ok: true, releaseStatus });
    } catch (err) {
      res.status(err.status === 409 ? 409 : 400).json({ error: '发布未更改：' + err.message });
    }
  });

  app.post('/api/admin/ota/releases', requireAdmin, (req, res) => mutate(req, res, async () => {
    let id;
    try {
      const { firmwareId, envelope } = req.body || {};
      const meta = decode(envelope);
      await validateOtaFirmware(ctx, firmwareId, meta);
      const clean = { payload: envelope.payload, signature: envelope.signature };
      id = crypto.randomUUID();
      db.prepare(`INSERT INTO ota_releases VALUES (?,?,?,?,?,?,?)`)
        .run(id, firmwareId, meta.target, meta.flavor, meta.build, JSON.stringify(clean), Date.now());
      try { await backup(); }
      catch (err) { db.prepare('DELETE FROM ota_releases WHERE id=?').run(id); throw new Error('备份失败，发布未保存：' + err.message); }
      res.json({ ok: true, id });
    } catch (err) { res.status(400).json({ error: err.message }); }
  }));
  app.put('/api/admin/ota/channels/:flavor/:channel', requireAdmin, (req, res) => mutate(req, res, async () => {
    const { flavor, channel } = req.params;
    if (!['lite', 'claw'].includes(flavor) || !['stable', 'beta'].includes(channel)) return res.sendStatus(400);
    const old = db.prepare('SELECT * FROM ota_channels WHERE target=? AND flavor=? AND channel=?').get(TARGET, flavor, channel);
    const highKey = `ota_high_${flavor}_${channel}`;
    const oldHigh = store.getSetting(db, highKey);
    try {
      const id = req.body?.releaseId;
      if (id) {
        const row = db.prepare('SELECT * FROM ota_releases WHERE id=? AND target=? AND flavor=?').get(id, TARGET, flavor);
        if (!row) throw new Error('发布记录与通道不匹配');
        await setChannelPointer(ctx, row, channel, decode);
      } else db.prepare('DELETE FROM ota_channels WHERE target=? AND flavor=? AND channel=?').run(TARGET, flavor, channel);
      try { await backup(); }
      catch (err) {
        db.prepare('DELETE FROM ota_channels WHERE target=? AND flavor=? AND channel=?').run(TARGET, flavor, channel);
        if (old) db.prepare('INSERT INTO ota_channels VALUES (?,?,?,?,?)').run(old.target, old.flavor, old.channel, old.release_id, old.updated_at);
        if (oldHigh !== null && oldHigh !== undefined) store.setSetting(db, highKey, oldHigh);
        else db.prepare('DELETE FROM settings WHERE key=?').run(highKey);
        throw new Error('备份失败，通道未更改：' + err.message);
      }
      res.json({ ok: true });
    } catch (err) { res.status(400).json({ error: err.message }); }
  }));
}
module.exports = { changeFirmwareState, initOtaSchema, registerOtaRoutes, decodeRelease, validateFirmware };
