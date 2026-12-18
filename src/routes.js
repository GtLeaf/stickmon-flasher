'use strict';
/** API 路由：公开浏览/下载 + 管理员 CRUD */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const installs = require('./installs');
const multer = require('multer');
const store = require('./db');
const { artifactSha256 } = require('./firmware-artifact');
const { changeFirmwareState } = require('./ota');
const { usbDevice, checkDevice, unpackUsbPackage, usbManifest } = require('./usb-package');
const online = require('./online');
const analytics = require('./analytics');
const { inspectSimulator, registerBundledSimulators } = require('./simulators');
const { consumeBytes, DAILY_BYTE_CAP } = require('./ratelimit');
const { supportsCombo, deviceSlugs } = require('../public/device-backup-core');
const { matchesPackage } = require('../public/photo-storage-repair');
const { RELEASE_STATUSES, isAdmin, tokenHash, mayReadFirmware, localAccessQuery } = require('./release-access');
const { V2_OFFSETS, parseUsbTable, resolveUsbFiles, readFirmwarePartition, validateV2OtaTable } = require('./firmware-layout');

// 默认 Stick 布局；boot_app0 是 otadata 镜像，位置取决于分区表。
const DEFAULT_OFFSETS = {
  bootloader: 0x0,
  partitions: 0x8000,
  boot_app0: 0xe000,
  firmware: 0x10000,
  littlefs: 0x450000,
};
const BIN_KEYS = Object.keys(DEFAULT_OFFSETS);
const isV2Device = device => deviceSlugs(process.env.OTA_DEVICE_SLUG).includes(device?.slug);
const MAX_BIN_SIZE = 20 * 1024 * 1024;
const MAX_IMG_SIZE = 5 * 1024 * 1024;

/**
 * 解析 partitions.csv：第一个 app 分区 → firmware 偏移，
 * subtype 为 spiffs/littlefs 的 data 分区 → littlefs，data/ota → boot_app0。
 * 解析失败/缺项时回退到 base（默认 DEFAULT_OFFSETS；多设备场景传设备的偏移模板）。
 * 每次调用重新读文件，改分区表无需重启。
 */
function loadOffsetsFromCsv(csvPath, base = DEFAULT_OFFSETS) {
  const offsets = { ...base };
  let appSeen = false, fsSeen = false, otaSeen = false;
  try {
    for (const line of fs.readFileSync(csvPath, 'utf8').split('\n')) {
      const cols = line.split(',').map((c) => c.trim());
      if (cols.length < 4 || !cols[0] || cols[0].startsWith('#')) continue;
      const [, type, subtype, offStr] = cols;
      const off = Number(offStr);
      if (!Number.isInteger(off) || off < 0) continue;
      if (type === 'app' && !appSeen) {
        offsets.firmware = off;
        appSeen = true;
      } else if (type === 'data' && (subtype === 'spiffs' || subtype === 'littlefs') && !fsSeen) {
        offsets.littlefs = off;
        fsSeen = true;
      } else if (type === 'data' && subtype === 'ota' && !otaSeen) {
        offsets.boot_app0 = off;
        otaSeen = true;
      }
    }
  } catch { /* csv 不存在或不可读，用默认偏移 */ }
  return offsets;
}

/** 无上传表时使用设备默认模板；表内未记录的 bootloader/partitions 也使用此配置。 */
function defaultOffsetsFor(ctx, device) {
  const base = isV2Device(device) ? V2_OFFSETS : { ...DEFAULT_OFFSETS,
    bootloader: ['ESP32', 'ESP32-S2'].includes(device?.chipFamily) ? 0x1000 : 0 };
  return device?.offsets && Object.keys(device.offsets).length
    ? { ...base, ...device.offsets } : loadOffsetsFromCsv(ctx.partitionsCsv, base);
}

/**
 * 解析 ESP-IDF 分区表二进制（partitions.bin，gen_esp32part 格式）：
 * 每条目 32 字节 = magic(0x50AA) + type + subtype + offset(LE32) + size(LE32) + label(16B) + flags(4B)；
 * MD5 校验行（magic 0xEBEB）出现即结束。解析不到任何条目时返回空数组。
 */
function parsePartitionTable(buf) {
  const entries = [];
  if (!Buffer.isBuffer(buf)) return entries;
  for (let off = 0; off + 32 <= buf.length; off += 32) {
    const magic = buf.readUInt16LE(off);
    if (magic === 0xEBEB) break;
    if (magic !== 0x50AA) continue;
    entries.push({
      type: buf[off + 2],
      subtype: buf[off + 3],
      offset: buf.readUInt32LE(off + 4),
      size: buf.readUInt32LE(off + 8),
      label: buf.subarray(off + 12, off + 28).toString('latin1').replace(/\0[\s\S]*$/, ''),
    });
  }
  return entries;
}

/**
 * 从 partitions.bin 推导应用、资源及 OTA 初始化镜像的烧录偏移：
 * - firmware：factory(subtype 0x00) 优先，其次 ota_0(0x10)，再次任意第一个 app 分区
 * - littlefs：data 分区中 subtype 为 spiffs(0x82) / littlefs(0x83) 的第一个
 *   （微雪布局中 resources 分区即 0x82，是资源镜像的烧录目标）
 * - boot_app0：data/ota(subtype 0x00)，不是芯片固定地址
 */
function offsetsFromPartitionBin(buf) {
  const entries = parsePartitionTable(buf);
  if (!entries.length) return {};
  const apps = entries.filter((e) => e.type === 0x00);
  const app = apps.find((e) => e.subtype === 0x00) || apps.find((e) => e.subtype === 0x10) || apps[0];
  const fsEntry = entries.find((e) => e.type === 0x01 && (e.subtype === 0x82 || e.subtype === 0x83));
  const otaEntry = entries.find((e) => e.type === 0x01 && e.subtype === 0x00);
  const out = {};
  if (app) out.firmware = app.offset;
  if (fsEntry) out.littlefs = fsEntry.offset;
  if (otaEntry) out.boot_app0 = otaEntry.offset;
  return out;
}

const IMAGE_TYPES = {
  'image/png': { ext: '.png', magic: [0x89, 0x50, 0x4e, 0x47] },
  'image/jpeg': { ext: '.jpg', magic: [0xff, 0xd8, 0xff] },
  'image/webp': { ext: '.webp', magic: [0x52, 0x49, 0x46, 0x46] }, // RIFF
};

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function hasMagic(p, magic) {
  const fd = fs.openSync(p, 'r');
  const buf = Buffer.alloc(magic.length);
  fs.readSync(fd, buf, 0, magic.length, 0);
  fs.closeSync(fd);
  return magic.every((b, i) => buf[i] === b);
}

/** 调度数据库备份（如果有存储） */
function maybeBackup(ctx) {
  if (ctx.storage && ctx.dbPath) {
    ctx.storage.scheduleBackup(ctx.dbPath);
  }
}

function registerRoutes(app, ctx, { apiLimiter, downloadLimiter, requireAdmin, heavyGuard, circuitStats }) {
  require('./accounts').register(app, ctx.db, { apiLimiter, requireAdmin, backup: () => maybeBackup(ctx) });
  require('./device-diagnostics').register(app, ctx.db, { apiLimiter, requireAdmin, backup: () => maybeBackup(ctx) });
  const { db, dataDir, storage } = ctx;
  const fwRoot = path.join(dataDir, 'firmware');
  const imgRoot = path.join(dataDir, 'images');
  const slideRoot = path.join(dataDir, 'slides');
  const adRoot = path.join(dataDir, 'ads');

  const upload = multer({
    storage: multer.diskStorage({
      destination: path.join(dataDir, 'tmp'),
      filename: (req, file, cb) => cb(null, `${crypto.randomUUID()}.part`),
    }),
    limits: { fileSize: 34 * 1024 * 1024, files: 8 },
  });

  // ---------- 公开接口 ----------

  /** 在线心跳：前端每 15s 上报一次，返回当前实时在线数 */
  app.post('/api/heartbeat', apiLimiter, (req, res) => {
    res.json({ online: online.beat(req.body?.clientId) });
  });

  /** 埋点批量接收：先做类型/白名单校验，再异步转发到 PostHog。 */
  app.post('/api/events', apiLimiter, analytics.handleEvents);

  // ---------- 多游戏 × 多设备（schema v2）公开接口 ----------

  /** 封面/设备图 URL 统一走公开路由（302 签名 / 本地文件），列表接口零签名开销 */
  function presentGame(g) {
    return {
      slug: g.slug, name: g.name, tagline: g.tagline, description: g.description,
      coverUrl: g.cover ? `/api/games/${g.id}/cover` : null,
      sort: g.sort, installCount: g.installCount, legacyDownloads: g.legacyDownloads,
      totalInstalls: g.installCount + g.legacyDownloads,
    };
  }

  function presentDevice(d) {
    return {
      slug: d.slug, name: d.name, vendor: d.vendor, chipFamily: d.chipFamily,
      flashMb: d.flashMb, screenDesc: d.screenDesc, buttonDesc: d.buttonDesc,
      imageUrl: d.image ? `/api/devices/${d.id}/image` : null,
      sort: d.sort,
    };
  }

  function offersPhotoRepair(fw, files = fw.files, checkOffsets = false) {
    if (!matchesPackage(files, checkOffsets)) return false;
    const device = fw.deviceId && store.getDevice(db, fw.deviceId);
    const game = fw.gameId && store.getGame(db, fw.gameId);
    return device?.chipFamily === 'ESP32-S3' && device.flashMb === 16 &&
      supportsCombo({ game, device }, process.env.OTA_DEVICE_SLUG);
  }

  function presentFirmware(fw, { admin = false, preview = false, query = '' } = {}) {
    const result = {
      id: fw.id, name: fw.name, version: fw.version, notes: fw.notes,
      chip: fw.chip, downloads: fw.downloads, createdAt: fw.createdAt,
      publishedAt: fw.publishedAt, installCount: fw.installCount,
      updatedAt: fw.updatedAt, totalSize: fw.totalSize,
      gameId: fw.gameId, deviceId: fw.deviceId, releaseStatus: fw.releaseStatus,
      image: fw.image ? `/api/firmwares/${fw.id}/image${query}` : null,
      manifestUrl: `/api/firmwares/${fw.id}/manifest.json${query}`,
    };
    const target = usbDevice(fw.gameId && store.getGame(db,fw.gameId), fw.deviceId && store.getDevice(db,fw.deviceId));
    if (target) {
      result.usbManifestUrl = `/files/${fw.id}/manifest.json${query || (fw.releaseStatus === 'published' ? '' : '?private=1')}`;
      result.migration = fw.files.find(f=>f.key==='partitions')?.usbManifest?.saveMigration;
    } else if (offersPhotoRepair(fw)) result.photoStorageRepair = true;
    if (admin) result.artifactSha256 = fw.artifactSha256;
    else if (preview && fw.releaseStatus === 'beta') result.artifactSha256 = fw.artifactSha256?.slice(0, 8);
    if (admin) Object.assign(result, { files: fw.files, testResult: fw.testResult,
      testNotes: fw.testNotes, testLinks: store.listFirmwareTestLinks(db, fw.id) });
    return result;
  }

  // 发布备份完成前不暴露临时状态，失败后会还原记录和通道。
  app.use(['/api/games', '/api/combos', '/api/firmwares', '/files'], (req, res, next) => {
    if (ctx.releaseWriting) return res.status(503).json({ error: '固件发布正在保存，请稍后重试' });
    next();
  });
  app.use('/api/admin', (req, res, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && ctx.releaseWriting) {
      return res.status(409).json({ error: '固件发布正在保存，请稍后重试' });
    }
    next();
  });

  /**
   * GET /api/games —— 首页初始化数据源：启用游戏列表，每个游戏内嵌可见组合。
   * 组合可见性规则：有固件 → 完整展示；无固件有模拟器 → 展示（前端刷机区置灰）；两者都无 → 不出现。
   */
  app.get('/api/games', apiLimiter, (req, res) => {
    const games = store.listGames(db)
      .filter((g) => g.enabled)
      .map((g) => {
        const byDevice = new Map();
        let fallbackCover = null;
        for (const fw of store.listPublicReleaseImages(db, g.id)) {
          const summary = byDevice.get(fw.deviceId) || { firmwareCount: 0, fallbackCover: null };
          summary.firmwareCount++;
          if (fw.hasImage && !summary.fallbackCover) {
            summary.fallbackCover = `/api/firmwares/${fw.id}/image`;
            fallbackCover ??= summary.fallbackCover;
          }
          byDevice.set(fw.deviceId, summary);
        }
        const combos = store.listCombosByGame(db, g.id)
          .filter((c) => c.enabled && c.device.enabled)
          .map((c) => ({
            device: presentDevice(c.device),
            ...(byDevice.get(c.deviceId) || { firmwareCount: 0, fallbackCover: null }),
            hasSimulator: (() => {
              const sim = store.getSimulator(db, g.id, c.deviceId);
              return !!(sim && sim.enabled && inspectSimulator(sim.dir, ctx.simRoot).available);
            })(),
          }))
          .filter((c) => c.firmwareCount > 0 || c.hasSimulator);
        return { ...presentGame(g), combos, fallbackCover };
      })
      .filter((g) => g.combos.length > 0);
    res.json({ games });
  });

  /**
   * GET /api/combos/:gameSlug/:deviceSlug —— 组合详情：
   * 游戏文案 + 设备参数 + 模拟器入口 + 该组合固件列表（展示端主数据源）。
   */
  app.get('/api/combos/:gameSlug/:deviceSlug', apiLimiter, (req, res) => {
    const combo = store.getComboBySlugs(db, String(req.params.gameSlug), String(req.params.deviceSlug));
    if (!combo) return res.status(404).json({ error: '组合不存在或未启用' });
    const game = store.getGame(db, combo.gameId);
    const device = store.getDevice(db, combo.deviceId);
    const sim = store.getSimulator(db, combo.gameId, combo.deviceId);
    const simulator = sim && sim.enabled ? inspectSimulator(sim.dir, ctx.simRoot) : { available: false };
    const firmwares = store.listFirmwaresByCombo(db, combo.gameId, combo.deviceId)
      .filter(fw => fw.releaseStatus === 'published').map(fw => presentFirmware(fw));
    res.json({
      game: presentGame(game),
      device: presentDevice(device),
      capabilities: { deviceBackup: Boolean(usbDevice(game, device)), usbDevice: usbDevice(game, device) },
      simulator: simulator.available
        ? { available: true, entry: simulator.entry }
        : { available: false },
      firmwares,
    });
  });

  /** 游戏封面 / 设备图（公开）：存储模式 302 签名 URL；本地模式从 data/images 读 */
  function registerEntityImageRoute(route, field, fetchRow, label) {
    app.get(route, apiLimiter, async (req, res) => {
      const row = fetchRow(String(req.params.id));
      if (!row || !row[field]) return res.status(404).json({ error: 'not found' });
      if (storage) {
        try {
          const url = await storage.getImageUrl(row[field]);
          return res.redirect(302, url);
        } catch (e) {
          console.warn(`[storage] 生成${label} URL 失败:`, e.message);
          return res.status(500).json({ error: '无法获取图片' });
        }
      }
      const p = path.join(imgRoot, path.basename(row[field]));
      if (!p.startsWith(imgRoot) || !fs.existsSync(p)) return res.status(404).json({ error: 'not found' });
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.sendFile(p);
    });
  }

  registerEntityImageRoute('/api/games/:id/cover', 'cover', (id) => store.getGame(db, id), '游戏封面');
  registerEntityImageRoute('/api/devices/:id/image', 'image', (id) => store.getDevice(db, id), '设备图');

  /** 固件列表（主页画廊数据） */
  app.get('/api/firmwares', apiLimiter, async (req, res) => {
    const list = store.listFirmwares(db).filter(fw => fw.releaseStatus === 'published').map(fw => presentFirmware(fw));
    res.json({ firmwares: list });
  });

  /** 单版本内测页：管理员可自测草稿，分享链接只授权 beta 版本。 */
  app.get('/api/firmwares/:id/preview', apiLimiter, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const fw = store.getFirmware(db, req.params.id);
    if (!mayReadFirmware(db, req, fw)) return res.status(404).json({ error: '内测链接无效、已过期或已撤销' });
    const game = store.getGame(db, fw.gameId), device = store.getDevice(db, fw.deviceId);
    if (!game || !device) return res.status(404).json({ error: '固件所属游戏或设备不存在' });
    res.json({ game: presentGame(game), device: presentDevice(device),
      capabilities: { deviceBackup: Boolean(usbDevice(game, device)), usbDevice: usbDevice(game, device) },
      firmware: presentFirmware(fw, { preview: true, admin: isAdmin(db, req), query: localAccessQuery(req) }), testAccess: fw.releaseStatus !== 'published' });
  });

  /** 固件封面图：有对象存储则 302 到预签名 URL，否则本地文件 */
  app.get('/api/firmwares/:id/image', apiLimiter, async (req, res) => {
    const fw = store.getFirmware(db, req.params.id);
    if (!mayReadFirmware(db, req, fw) || !fw.image) return res.status(404).json({ error: 'not found' });
    res.set('Cache-Control', 'no-store');
    if (storage) {
      try {
        const url = await storage.getFirmwareImageUrl(fw.image);
        return res.redirect(302, url);
      } catch (e) {
        console.warn('[storage] 生成封面图 URL 失败:', e.message);
        return res.status(500).json({ error: '无法获取图片' });
      }
    }
    // 本地文件兜底
    const p = path.join(imgRoot, fw.image);
    if (!p.startsWith(imgRoot) || !fs.existsSync(p)) return res.status(404).json({ error: 'not found' });
    res.setHeader('Cache-Control', fw.releaseStatus === 'published' ? 'public, max-age=3600' : 'no-store');
    res.sendFile(p);
  });

  app.post('/api/firmwares/:id/installed', apiLimiter, (req, res) => {
    const result = installs.record(db, req.params.id, req.body?.receipt);
    if (!result) return res.status(400).json({error:'无效或已过期的刷入回执'});
    if (result.added) maybeBackup(ctx);
    res.json(result);
  });

  /** 两种浏览器清单共用访问控制和下载计数，受保护设备只开放共享驱动清单。 */
  app.get(['/api/firmwares/:id/manifest.json','/files/:id/manifest.json'], heavyGuard, downloadLimiter, async (req, res, next) => {
    try {
      const fw = store.getFirmware(db, req.params.id);
      if (!mayReadFirmware(db, req, fw)) return res.status(404).json({ error: 'not found' });
      res.set('Cache-Control', 'no-store');
      if (ctx.releaseWriting) return res.status(503).json({ error: '固件发布正在保存，请稍后重试' });
      const fwDevice = fw.deviceId ? store.getDevice(db, fw.deviceId) : null;
      const fwGame = fw.gameId ? store.getGame(db, fw.gameId) : null;
      const shared = req.path.startsWith('/files/');
      const target = usbDevice(fwGame,fwDevice);
      const packaged = fw.files.some(f=>f.usbManifest);
      if (shared && !target) return res.status(404).json({error:'当前组合未启用存档迁移。'});
      if (target) {
        try { checkDevice(target,fwDevice); }
        catch (error) { return res.status(409).json({error:error.message}); }
      }
      let files = fw.files, bytes;
      if (fw.files.some(file => file.key === 'partitions')) {
        bytes = await readFirmwarePartition(ctx, fw);
        if (!packaged) {
          const offsets = defaultOffsetsFor(ctx, fwDevice || { chipFamily: fw.chip });
          const entries = parseUsbTable(bytes, fwDevice?.flashMb, offsets.partitions);
          files = resolveUsbFiles(fw.files, entries, offsets);
          if (target && entries.some(e=>e.label==='gamesave')) {
            return res.status(409).json({error:'新分区固件缺少迁移信息，请重新上传完整 ZIP。'});
          }
        }
      }
      // 文件读取及签名 URL 生成都有异步等待，完成后重新检查撤回、令牌及发布事务。
      function stillReadable() {
        if (ctx.releaseWriting) { res.status(503).json({ error: '固件发布正在保存，请稍后重试' }); return false; }
        const current = store.getFirmware(db, fw.id);
        if (!mayReadFirmware(db, req, current)) { res.status(404).json({ error: 'not found' }); return false; }
        if (current.releaseStatus !== fw.releaseStatus || current.updatedAt !== fw.updatedAt ||
            JSON.stringify(current.files) !== JSON.stringify(fw.files)) {
          res.status(409).json({ error: '固件记录已更新，请重新开始刷机' }); return false;
        }
        return true;
      }
      if (!stillReadable()) return;
      const flashFiles = files.filter(f => f.offset !== null);

      let parts, manifest;
      if (shared) {
        if (!bytes) return res.status(409).json({error:'该历史版本缺少原始分区表，请选择完整固件包。'});
        try { manifest = await usbManifest(files,bytes,target); }
        catch (error) { return res.status(409).json({error:'无法安全刷入此版本：'+error.message}); }
        parts = flashFiles;
      } else if (target || packaged) {
        // 旧标签页不检查实机布局。即使目标是历史固件，也可能覆盖已经迁移的存档。
        return res.status(409).json({error:'请刷新刷机页面，使用支持存档保护的新版刷机工具。'});
      } else if (storage && fw.releaseStatus === 'published') {
        // 对象存储模式：生成预签名 URL
        const partPromises = flashFiles.map(async (f) => {
          const url = await storage.getFirmwareBinUrl(f.storageKey || `firmwares/${fw.id}/${f.file}`);
          return { path: url, offset: f.offset };
        });
        parts = await Promise.all(partPromises);
      } else {
        // 本地模式
        parts = flashFiles.map((f) => ({
          path: `/files/${fw.id}/${encodeURIComponent(f.file)}${localAccessQuery(req)}`,
          offset: f.offset,
        }));
      }

      if (!stillReadable()) return;
      if (JSON.stringify(files) !== JSON.stringify(fw.files)) {
        // 全包通过自身布局校验后，才纠正历史模板造成的地址；保留文件、哈希及发布状态。
        db.prepare('UPDATE firmwares SET files=?,artifact_sha256=? WHERE id=?').run(JSON.stringify(files), artifactSha256(files), fw.id);
      }
      store.bumpDownloads(db, fw.id, 1);
      maybeBackup(ctx);

      const requestId = crypto.randomUUID();
      res.setHeader('X-Analytics-Request-Id', requestId);
      if (fw.releaseStatus === 'published' && !req.query.token && !req.query.private) {
        res.setHeader('X-Install-Receipt', installs.ticket(db,fw.id,requestId));
      }
      analytics.recordServerEvent('manifest_requested', {
        firmware_id: fw.id,
        firmware_version: fw.version,
        http_status: 200,
        request_id: requestId,
      });
      // chipFamily 以固件所属设备的配置为准；历史数据（无 device_id）回退到固件行的 chip 字段
      // 刷机链路排查日志：每次 esp-web-tools 拉取 manifest 都记录（app.log 可查）
      console.log('[manifest] fw=%s "%s" v%s device=%s chip=%s parts=%d offsets=[%s] storage=%s',
        fw.id, fw.name, fw.version,
        fwDevice ? fwDevice.slug : '(未挂设备)',
        (fwDevice && fwDevice.chipFamily) || fw.chip,
        parts.length,
        parts.map((p) => p.offset).join(','),
        storage ? 'presigned' : 'local');
      if (shared) return res.json(manifest);
      res.json({
        name: fw.name,
        version: fw.version,
        ...(offersPhotoRepair(fw, flashFiles, true) ? { photoStorageRepair: true } : {}),
        new_install_prompt_erase: false,
        // StickMon 不支持 Improv Wi-Fi 配网，跳过探测可避免安装确认与串口关闭产生竞态。
        new_install_improv_wait_time: 0,
        builds: [{
          chipFamily: (fwDevice && fwDevice.chipFamily) || fw.chip,
          parts,
        }],
      });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      next(error);
    }
  });

  /** 镜像和预检程序逐文件鉴权，对象存储模式只重定向到短期签名地址。 */
  app.get('/files/:id/:filename', heavyGuard, downloadLimiter, async (req, res, next) => {
    const fw = store.getFirmware(db, req.params.id);
    if (!mayReadFirmware(db, req, fw)) return res.status(404).json({ error: 'not found' });
    const entry = fw.files.find((f) => f.file === req.params.filename);
    if (!entry) return res.status(404).json({ error: 'not found' });
    if (storage) {
      try {
        res.set('Cache-Control', 'no-store');
        const url = await storage.getFirmwareBinUrl(entry.storageKey || `firmwares/${fw.id}/${entry.file}`);
        if (ctx.releaseWriting) return res.status(503).json({error:'正在保存发布状态。'});
        const current = store.getFirmware(db,fw.id);
        if (!mayReadFirmware(db,req,current) || current.updatedAt !== fw.updatedAt ||
            current.releaseStatus !== fw.releaseStatus) return res.status(404).json({error:'not found'});
        return res.redirect(302,url);
      } catch (err) { return next(err); }
    }
    const requestId = crypto.randomUUID();
    res.setHeader('X-Analytics-Request-Id', requestId);
    res.on('finish', () => {
      const success = res.statusCode >= 200 && res.statusCode < 300;
      const properties = {
        firmware_id: fw.id,
        file_key: entry.file,
        bytes: success ? entry.size : 0,
        http_status: res.statusCode,
        request_id: requestId,
      };
      if (!success) properties.error_code = 'download_failed';
      analytics.recordServerEvent(success ? 'bin_download_finished' : 'bin_download_failed', properties);
    });
    if (!consumeBytes(req, entry.size)) {
      return res.status(429).json({
        error: `当日下载流量超限（每 IP 每日 ${Math.round(DAILY_BYTE_CAP / 1024 / 1024)}MB），请明天再来`,
      });
    }
    const p = path.join(fwRoot, fw.id, entry.file);
    if (!fs.existsSync(p)) return res.status(404).json({ error: 'not found' });
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-SHA256', entry.sha256);
    res.sendFile(p);
  });

  // ---------- 首页轮播图 ----------

  const imageUpload = multer({
    storage: multer.diskStorage({
      destination: path.join(dataDir, 'tmp'),
      filename: (req, file, cb) => cb(null, `${crypto.randomUUID()}.part`),
    }),
    limits: { fileSize: MAX_IMG_SIZE, files: 6 },
  });

  /** 轮播列表（公开）：返回预签名 URL（对象存储模式）或本地路径 */
  app.get('/api/slides', apiLimiter, async (req, res) => {
    const slides = store.listSlides(db);
    if (storage) {
      const items = await Promise.all(slides.map(async (s) => {
        try {
          const url = await storage.getSlideUrl(s.file);
          return { id: s.id, url };
        } catch {
          return { id: s.id, url: null };
        }
      }));
      return res.json({ slides: items.filter((s) => s.url) });
    }
    res.json({ slides: slides.map((s) => ({ id: s.id, url: `/api/slides/${s.id}/image` })) });
  });

  /** 轮播图片（公开）—— 本地模式兜底 */
  app.get('/api/slides/:id/image', apiLimiter, (req, res) => {
    const slide = store.getSlide(db, req.params.id);
    if (!slide) return res.status(404).json({ error: 'not found' });
    if (storage) {
      // 对象存储模式应走 /api/slides 返回的预签名 URL，这里做个兜底重定向
      storage.getSlideUrl(slide.file)
        .then((url) => res.redirect(302, url))
        .catch(() => res.status(500).json({ error: '无法获取图片' }));
      return;
    }
    const p = path.join(slideRoot, slide.file);
    if (!p.startsWith(slideRoot) || !fs.existsSync(p)) return res.status(404).json({ error: 'not found' });
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.sendFile(p);
  });

  /** 全局流量/熔断状态（管理员）：成本可观测 */
  app.get('/api/admin/stats', requireAdmin, (req, res) => {
    res.json(circuitStats());
  });

  /**
   * 导出数据库快照（管理员）：对象存储跨环境隔离，线上 DB 原文无法从沙箱侧获取，
   * 提供此接口让管理员随时把当前库（含固件/广告/轮播全部行）下载到本地留档。
   * 手动快照只用于迁移站点内容。先创建独立副本再清除玩家数据，不改动在线库和自动灾备。
   */
  app.get('/api/admin/db-export', requireAdmin, (req, res) => {
    const file = path.join(dataDir, 'tmp', `export-${crypto.randomUUID()}.db`);
    const cleanup = () => fs.rmSync(file, { force: true });
    try {
      if (!fs.existsSync(ctx.dbPath)) return res.status(404).json({ error: '数据库文件不存在' });
      db.prepare('VACUUM INTO ?').run(file);
      const { DatabaseSync } = require('node:sqlite');
      const snapshot = new DatabaseSync(file);
      try {
        snapshot.exec(`PRAGMA journal_mode=DELETE;
          DELETE FROM player_teams;
          DELETE FROM player_devices;
          DELETE FROM player_sessions;
          DELETE FROM player_accounts;
          DELETE FROM sessions;
          DELETE FROM settings WHERE key='admin_hash';
          VACUUM;`);
      } finally { snapshot.close(); }
      res.set('Cache-Control', 'no-store');
      res.download(file, `flasher-export-${Date.now()}.db`, err => {
        cleanup();
        if (err && !res.headersSent) res.status(500).json({ error: '下载失败' });
      });
    } catch {
      cleanup();
      res.status(500).json({ error: '导出失败' });
    }
  });

  /** 上传轮播图（管理员，一次最多 6 张） */
  app.post('/api/admin/slides', requireAdmin, imageUpload.array('images', 6), async (req, res) => {
    const files = req.files || [];
    const cleanup = () => files.forEach((f) => fs.rmSync(f.path, { force: true }));
    try {
      if (!files.length) return res.status(400).json({ error: '请选择至少一张图片' });
      const added = [];
      for (const f of files) {
        const type = IMAGE_TYPES[f.mimetype];
        if (!type || !hasMagic(f.path, type.magic)) {
          return res.status(400).json({ error: '仅支持 PNG / JPEG / WebP，且每张不超过 5MB' });
        }
        const id = crypto.randomUUID();
        let file;
        if (storage) {
          // 上传到对象存储
          const key = await storage.uploadSlide(id, f.path, f.mimetype);
          file = key;
          fs.rmSync(f.path, { force: true });
        } else {
          file = `${id}${type.ext}`;
          fs.renameSync(f.path, path.join(slideRoot, file));
        }
        store.insertSlide(db, { id, file });
        added.push(id);
      }
      maybeBackup(ctx);
      res.json({ ok: true, added });
    } finally {
      // 清理剩余的临时文件
      for (const f of files) {
        try { if (fs.existsSync(f.path)) fs.rmSync(f.path, { force: true }); } catch {}
      }
    }
  });

  /** 删除轮播图（管理员） */
  app.delete('/api/admin/slides/:id', requireAdmin, async (req, res) => {
    const slide = store.getSlide(db, req.params.id);
    if (!slide) return res.status(404).json({ error: 'not found' });
    store.deleteSlide(db, slide.id);
    if (storage) {
      storage.deleteSlide(slide.file).catch(() => {});
    } else {
      fs.rmSync(path.join(slideRoot, slide.file), { force: true });
    }
    maybeBackup(ctx);
    res.json({ ok: true });
  });

  /** 调整轮播顺序（管理员）：body { dir: -1 | 1 } */
  app.put('/api/admin/slides/:id/move', requireAdmin, (req, res) => {
    const dir = Number(req.body && req.body.dir);
    if (dir !== -1 && dir !== 1) return res.status(400).json({ error: 'dir 必须为 -1 或 1' });
    if (!store.swapSlideOrder(db, req.params.id, dir)) {
      return res.status(400).json({ error: '无法移动（不存在或已在边缘）' });
    }
    maybeBackup(ctx);
    res.json({ ok: true });
  });

  // ---------- 侧边广告位（二维码） ----------

  const AD_SIDES = new Set(['left', 'right']);
  const MAX_ADS_PER_SIDE = 2; // 前端每侧最多展示条数（按添加顺序取前 N 条）

  /** 校验并规整广告文案字段，返回 { title, note, link, side } 或 { error } */
  function parseAdFields(body) {
    const title = String((body && body.title) || '').trim().slice(0, 50);
    const note = String((body && body.note) || '').trim().slice(0, 100);
    const link = String((body && body.link) || '').trim().slice(0, 300);
    const side = String((body && body.side) || 'right').trim();
    if (!AD_SIDES.has(side)) return { error: 'side 必须为 left 或 right' };
    if (link && !/^https?:\/\//i.test(link)) return { error: '链接需以 http:// 或 https:// 开头' };
    if (!title) return { error: '标题不能为空' };
    return { title, note, link, side };
  }

  /** 移动端广告形态设置键与合法取值 */
  const MOBILE_AD_STYLE_KEY = 'mobile_ad_style';
  const MOBILE_AD_STYLES = new Set(['both', 'inline', 'bar', 'none']);
  const getMobileAdStyle = () => {
    const v = store.getSetting(db, MOBILE_AD_STYLE_KEY);
    return MOBILE_AD_STYLES.has(v) ? v : 'both';
  };

  /** 广告列表（公开）：仅启用的，每侧最多 MAX_ADS_PER_SIDE 条，带签名 URL；mobileStyle 供窄屏形态渲染 */
  app.get('/api/ads', apiLimiter, async (req, res) => {
    const mobileStyle = getMobileAdStyle();
    const ads = store.listEnabledAds(db);
    const pick = [];
    for (const side of AD_SIDES) {
      pick.push(...ads.filter((a) => a.side === side).slice(0, MAX_ADS_PER_SIDE));
    }
    if (storage) {
      const items = await Promise.all(pick.map(async (a) => {
        try {
          const url = await storage.getAdUrl(a.file);
          return { id: a.id, title: a.title, note: a.note, link: a.link, side: a.side, url };
        } catch {
          return null;
        }
      }));
      return res.json({ ads: items.filter(Boolean), mobileStyle });
    }
    res.json({
      ads: pick.map((a) => ({
        id: a.id, title: a.title, note: a.note, link: a.link, side: a.side,
        url: `/api/ads/${a.id}/image`,
      })),
      mobileStyle,
    });
  });

  /** 设置移动端广告形态（管理员）：{ style: 'both' | 'inline' | 'bar' | 'none' } */
  app.put('/api/admin/settings/mobile-ad-style', requireAdmin, (req, res) => {
    const style = String((req.body && req.body.style) || '');
    if (!MOBILE_AD_STYLES.has(style)) {
      return res.status(400).json({ error: 'style 必须为 both / inline / bar / none' });
    }
    store.setSetting(db, MOBILE_AD_STYLE_KEY, style);
    maybeBackup(ctx);
    res.json({ ok: true, mobileStyle: style });
  });

  /** 广告图片（公开）—— 本地模式兜底 */
  app.get('/api/ads/:id/image', apiLimiter, (req, res) => {
    const ad = store.getAd(db, req.params.id);
    if (!ad) return res.status(404).json({ error: 'not found' });
    if (storage) {
      storage.getAdUrl(ad.file)
        .then((url) => res.redirect(302, url))
        .catch(() => res.status(500).json({ error: '无法获取图片' }));
      return;
    }
    const p = path.join(adRoot, ad.file);
    if (!p.startsWith(adRoot) || !fs.existsSync(p)) return res.status(404).json({ error: 'not found' });
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.sendFile(p);
  });

  /** 广告列表（管理员）：全部（含已停用），完整字段 + 签名 URL */
  app.get('/api/admin/ads', requireAdmin, async (req, res) => {
    const ads = store.listAds(db);
    if (storage) {
      const items = await Promise.all(ads.map(async (a) => {
        let url = null;
        try { url = await storage.getAdUrl(a.file); } catch { /* 签名失败不阻断列表 */ }
        return { ...a, url };
      }));
      return res.json({ ads: items });
    }
    res.json({ ads: ads.map((a) => ({ ...a, url: `/api/ads/${a.id}/image` })) });
  });

  /** 新增广告（管理员）：multipart 单图 + title/note/link/side 字段 */
  app.post('/api/admin/ads', requireAdmin, imageUpload.single('image'), async (req, res) => {
    const f = req.file;
    const cleanup = () => { if (f) fs.rmSync(f.path, { force: true }); };
    try {
      if (!f) return res.status(400).json({ error: '请选择二维码图片' });
      const fields = parseAdFields(req.body);
      if (fields.error) return res.status(400).json({ error: fields.error });
      const type = IMAGE_TYPES[f.mimetype];
      if (!type || !hasMagic(f.path, type.magic)) {
        return res.status(400).json({ error: '仅支持 PNG / JPEG / WebP，且不超过 5MB' });
      }
      const id = crypto.randomUUID();
      let file;
      if (storage) {
        file = await storage.uploadAd(id, f.path, f.mimetype);
        fs.rmSync(f.path, { force: true });
      } else {
        file = `${id}${type.ext}`;
        fs.renameSync(f.path, path.join(adRoot, file));
      }
      store.insertAd(db, { id, file, ...fields });
      maybeBackup(ctx);
      res.json({ ok: true, id });
    } finally {
      try { if (f && fs.existsSync(f.path)) fs.rmSync(f.path, { force: true }); } catch {}
    }
  });

  /** 编辑广告（管理员）：JSON 改 title/note/link/side/enabled（不支持换图，换图请删除后重新上传） */
  app.put('/api/admin/ads/:id', requireAdmin, (req, res) => {
    const ad = store.getAd(db, req.params.id);
    if (!ad) return res.status(404).json({ error: 'not found' });
    const fields = parseAdFields(req.body);
    if (fields.error) return res.status(400).json({ error: fields.error });
    const enabled = req.body && typeof req.body.enabled === 'boolean' ? req.body.enabled : ad.enabled;
    store.updateAdMeta(db, ad.id, { ...fields, enabled });
    maybeBackup(ctx);
    res.json({ ok: true });
  });

  /** 删除广告（管理员）：连带删除图片文件 */
  app.delete('/api/admin/ads/:id', requireAdmin, async (req, res) => {
    const ad = store.getAd(db, req.params.id);
    if (!ad) return res.status(404).json({ error: 'not found' });
    store.deleteAd(db, ad.id);
    if (storage) {
      storage.deleteAd(ad.file).catch(() => {});
    } else {
      fs.rmSync(path.join(adRoot, ad.file), { force: true });
    }
    maybeBackup(ctx);
    res.json({ ok: true });
  });

  // ---------- 管理员接口 ----------

  /** 下一个建议版本号（上传表单自动填入）；带 gameId/deviceId 时按组合维度推算 */
  app.get('/api/admin/next-version', requireAdmin, (req, res) => {
    const { gameId, deviceId } = req.query || {};
    res.json({ version: store.suggestNextVersion(db, gameId || undefined, deviceId || undefined) });
  });

  // ---------- 游戏管理 ----------

  // slug 允许点号（设备型号常见，如 waves-amoled-1.8）；仅首尾必须是字母/数字由首字符约束
  const SLUG_RE = /^[a-z0-9][a-z0-9.-]{0,49}$/;
  const SLUG_HINT = 'slug 必填：小写字母/数字/中划线/点，字母或数字开头，最长 50';

  /** 校验游戏表单字段（创建时 slug 必填且锁定，编辑时不允许改 slug） */
  // 编辑场景字段缺省时沿用现值（区分「字段未提交」与「提交了空串」）
  function parseGameFields(body, { isCreate, existing }) {
    const b = body || {};
    const pick = (k, dft) => (typeof b[k] === 'undefined' ? (existing ? existing[k] : dft) : b[k]);
    const slug = String(b.slug || '').trim().toLowerCase();
    const name = String(pick('name', '')).trim().slice(0, 64);
    const tagline = String(pick('tagline', '')).trim().slice(0, 100);
    const description = String(pick('description', '')).trim().slice(0, 2000);
    const sortRaw = pick('sort', 0);
    const sort = Number.isInteger(Number(sortRaw)) ? Number(sortRaw) : 0;
    if (isCreate && !SLUG_RE.test(slug)) {
      return { error: SLUG_HINT };
    }
    if (!name) return { error: '游戏名称不能为空' };
    return { slug, name, tagline, description, sort };
  }

  function isUniqueErr(e) {
    return e && String(e.message || '').includes('UNIQUE');
  }

  /** 处理实体单图上传（游戏封面/设备图共用）：校验 → 存储/落盘，返回 { key } 或 { error } */
  async function saveEntityImage(file, id, uploadFn) {
    const type = IMAGE_TYPES[file.mimetype];
    if (!type || file.size > MAX_IMG_SIZE || !hasMagic(file.path, type.magic)) {
      return { error: '图片仅支持 PNG / JPEG / WebP，且不超过 5MB' };
    }
    if (storage) {
      const key = await uploadFn(id, file.path, file.mimetype);
      fs.rmSync(file.path, { force: true });
      return { key };
    }
    const key = `${id}${type.ext}`;
    fs.renameSync(file.path, path.join(imgRoot, key));
    return { key };
  }

  /** 游戏列表（管理员）：含适配组合与引用计数（删除保护提示用） */
  app.get('/api/admin/games', requireAdmin, (req, res) => {
    const games = store.listGames(db).map((g) => ({
      ...g,
      coverUrl: g.cover ? `/api/games/${g.id}/cover` : null,
      refs: store.countGameRefs(db, g.id),
      combos: store.listCombosByGame(db, g.id).map((c) => ({
        deviceId: c.deviceId, deviceSlug: c.device.slug, deviceName: c.device.name,
        sort: c.sort, enabled: c.enabled,
      })),
    }));
    res.json({ games });
  });

  /** 新增游戏（multipart：cover 图可选 + 文本字段） */
  app.post('/api/admin/games', requireAdmin, imageUpload.single('cover'), async (req, res) => {
    const f = req.file;
    const cleanup = () => { try { if (f && fs.existsSync(f.path)) fs.rmSync(f.path, { force: true }); } catch {} };
    try {
      const fields = parseGameFields(req.body, { isCreate: true });
      if (fields.error) return res.status(400).json({ error: fields.error });
      const id = crypto.randomUUID();
      let cover = null;
      if (f) {
        const r = await saveEntityImage(f, id, storage.uploadGameCover);
        if (r.error) return res.status(400).json({ error: r.error });
        cover = r.key;
      }
      try {
        store.insertGame(db, { id, cover, ...fields });
      } catch (e) {
        if (isUniqueErr(e)) return res.status(409).json({ error: 'slug 已存在' });
        throw e;
      }
      maybeBackup(ctx);
      res.json({ ok: true, id });
    } finally {
      cleanup();
    }
  });

  /** 编辑游戏（multipart：cover 图可选替换；slug 锁定不可改） */
  app.put('/api/admin/games/:id', requireAdmin, imageUpload.single('cover'), async (req, res) => {
    const f = req.file;
    const cleanup = () => { try { if (f && fs.existsSync(f.path)) fs.rmSync(f.path, { force: true }); } catch {} };
    try {
      const game = store.getGame(db, req.params.id);
      if (!game) return res.status(404).json({ error: 'not found' });
      const fields = parseGameFields({ ...req.body, slug: game.slug }, { isCreate: false, existing: game });
      if (fields.error) return res.status(400).json({ error: fields.error });
      let cover = game.cover;
      if (f) {
        const r = await saveEntityImage(f, game.id, storage.uploadGameCover);
        if (r.error) return res.status(400).json({ error: r.error });
        if (cover) {
          if (storage) storage.deleteImage(cover).catch(() => {});
          else fs.rmSync(path.join(imgRoot, path.basename(cover)), { force: true });
        }
        cover = r.key;
      }
      const enabled = req.body && typeof req.body.enabled !== 'undefined'
        ? (req.body.enabled === '1' || req.body.enabled === 'true' || req.body.enabled === true)
        : game.enabled;
      store.updateGame(db, game.id, { ...fields, cover, enabled });
      maybeBackup(ctx);
      res.json({ ok: true });
    } finally {
      cleanup();
    }
  });

  /** 删除游戏（保护：存在组合或固件时 409，只能下架） */
  app.delete('/api/admin/games/:id', requireAdmin, (req, res) => {
    const game = store.getGame(db, req.params.id);
    if (!game) return res.status(404).json({ error: 'not found' });
    const refs = store.countGameRefs(db, game.id);
    if (refs.combos > 0 || refs.firmwares > 0) {
      return res.status(409).json({ error: `游戏下仍有 ${refs.combos} 个设备组合 / ${refs.firmwares} 条固件，只能下架不能删除` });
    }
    store.deleteGame(db, game.id);
    if (game.cover) {
      if (storage) storage.deleteImage(game.cover).catch(() => {});
      else fs.rmSync(path.join(imgRoot, path.basename(game.cover)), { force: true });
    }
    maybeBackup(ctx);
    res.json({ ok: true });
  });

  // ---------- 设备管理 ----------

  const CHIP_FAMILIES = new Set(['ESP32', 'ESP32-S2', 'ESP32-S3', 'ESP32-C3', 'ESP32-C6', 'ESP32-H2']);
  const OFFSET_KEYS = ['bootloader', 'partitions', 'boot_app0', 'firmware', 'littlefs'];

  /** 校验烧录偏移模板：五个键齐全，值为 0..16MB 整数（接受 "0x10000" 字符串或数字） */
  function parseOffsets(input) {
    let obj = input;
    if (typeof input === 'string') {
      try { obj = JSON.parse(input); } catch { return { error: 'offsets 必须是 JSON 对象' }; }
    }
    if (!obj || typeof obj !== 'object') return { error: 'offsets 必须是 JSON 对象' };
    const out = {};
    for (const k of OFFSET_KEYS) {
      const v = Number(obj[k]);
      if (!Number.isInteger(v) || v < 0 || v > 16 * 1024 * 1024) {
        return { error: `offsets.${k} 必须是 0 ~ 16MB 的整数（收到 ${obj[k]}）` };
      }
      out[k] = v;
    }
    return out;
  }

  function parseDeviceFields(body, { isCreate, existing }) {
    const b = body || {};
    const pick = (k, dft) => (typeof b[k] === 'undefined' ? (existing ? existing[k] : dft) : b[k]);
    const slug = String(b.slug || '').trim().toLowerCase();
    const v2 = isV2Device({ slug });
    const name = String(pick('name', '')).trim().slice(0, 64);
    const vendor = String(pick('vendor', '')).trim().slice(0, 64);
    const chipFamily = String(pick('chipFamily', 'ESP32-S3')).trim();
    const flashMb = Number(pick('flashMb', v2 ? 16 : 8));
    const screenDesc = String(pick('screenDesc', '')).trim().slice(0, 100);
    const buttonDesc = String(pick('buttonDesc', '')).trim().slice(0, 300);
    const sortRaw = pick('sort', 0);
    const sort = Number.isInteger(Number(sortRaw)) ? Number(sortRaw) : 0;
    if (isCreate && !SLUG_RE.test(slug)) {
      return { error: SLUG_HINT };
    }
    if (!name) return { error: '设备名称不能为空' };
    if (!CHIP_FAMILIES.has(chipFamily)) {
      return { error: `chipFamily 必须是 ${[...CHIP_FAMILIES].join(' / ')}` };
    }
    if (!Number.isInteger(flashMb) || flashMb < 1 || flashMb > 128) {
      return { error: 'flashMb 必须是 1 ~ 128 的整数' };
    }
    if (v2 && (chipFamily !== 'ESP32-S3' || flashMb !== 16)) {
      return { error: '微雪 V2 必须配置为 ESP32-S3、16 MB。' };
    }
    const offsets = parseOffsets(pick('offsets', v2 ? V2_OFFSETS : DEFAULT_OFFSETS));
    if (offsets.error) return offsets;
    if (v2 && BIN_KEYS.some(key => offsets[key] !== V2_OFFSETS[key])) {
      return { error: '微雪 V2 设备模板必须使用 boot_app0=0xf000、firmware=0x20000、littlefs=0x620000（bootloader=0、partitions=0x8000）。' };
    }
    return { slug, name, vendor, chipFamily, flashMb, screenDesc, buttonDesc, offsets, sort };
  }

  /** 设备列表（管理员）：含引用计数 */
  app.get('/api/admin/devices', requireAdmin, (req, res) => {
    const devices = store.listDevices(db).map((d) => ({
      ...d,
      imageUrl: d.image ? `/api/devices/${d.id}/image` : null,
      refs: store.countDeviceRefs(db, d.id),
    }));
    res.json({ devices });
  });

  /** 新增设备（multipart：image 设备图可选 + 文本字段，offsets 为 JSON 字符串） */
  app.post('/api/admin/devices', requireAdmin, imageUpload.single('image'), async (req, res) => {
    const f = req.file;
    const cleanup = () => { try { if (f && fs.existsSync(f.path)) fs.rmSync(f.path, { force: true }); } catch {} };
    try {
      const fields = parseDeviceFields(req.body, { isCreate: true });
      if (fields.error) return res.status(400).json({ error: fields.error });
      const id = crypto.randomUUID();
      let image = null;
      if (f) {
        const r = await saveEntityImage(f, id, storage.uploadDeviceImage);
        if (r.error) return res.status(400).json({ error: r.error });
        image = r.key;
      }
      try {
        store.insertDevice(db, { id, image, ...fields });
      } catch (e) {
        if (isUniqueErr(e)) return res.status(409).json({ error: 'slug 已存在' });
        throw e;
      }
      // 新设备若是微雪 V2 候选 slug 且组合已存在，立即登记模拟器（幂等）。
      try { if (registerBundledSimulators(db, ctx.simRoot)) maybeBackup(ctx); } catch (e) { console.warn('[simulators] 设备后登记失败：', e.message); }
      maybeBackup(ctx);
      res.json({ ok: true, id });
    } finally {
      cleanup();
    }
  });

  /** 编辑设备（multipart：image 可选替换；slug 锁定） */
  app.put('/api/admin/devices/:id', requireAdmin, imageUpload.single('image'), async (req, res) => {
    const f = req.file;
    const cleanup = () => { try { if (f && fs.existsSync(f.path)) fs.rmSync(f.path, { force: true }); } catch {} };
    try {
      const device = store.getDevice(db, req.params.id);
      if (!device) return res.status(404).json({ error: 'not found' });
      const fields = parseDeviceFields({ ...req.body, slug: device.slug }, { isCreate: false, existing: device });
      if (fields.error) return res.status(400).json({ error: fields.error });
      let image = device.image;
      if (f) {
        const r = await saveEntityImage(f, device.id, storage.uploadDeviceImage);
        if (r.error) return res.status(400).json({ error: r.error });
        if (image) {
          if (storage) storage.deleteImage(image).catch(() => {});
          else fs.rmSync(path.join(imgRoot, path.basename(image)), { force: true });
        }
        image = r.key;
      }
      const enabled = req.body && typeof req.body.enabled !== 'undefined'
        ? (req.body.enabled === '1' || req.body.enabled === 'true' || req.body.enabled === true)
        : device.enabled;
      store.updateDevice(db, device.id, { ...fields, image, enabled });
      maybeBackup(ctx);
      res.json({ ok: true });
    } finally {
      cleanup();
    }
  });

  /** 删除设备（保护：存在组合或固件时 409） */
  app.delete('/api/admin/devices/:id', requireAdmin, (req, res) => {
    const device = store.getDevice(db, req.params.id);
    if (!device) return res.status(404).json({ error: 'not found' });
    const refs = store.countDeviceRefs(db, device.id);
    if (refs.combos > 0 || refs.firmwares > 0) {
      return res.status(409).json({ error: `设备仍被 ${refs.combos} 个组合 / ${refs.firmwares} 条固件引用，只能下架不能删除` });
    }
    store.deleteDevice(db, device.id);
    if (device.image) {
      if (storage) storage.deleteImage(device.image).catch(() => {});
      else fs.rmSync(path.join(imgRoot, path.basename(device.image)), { force: true });
    }
    maybeBackup(ctx);
    res.json({ ok: true });
  });

  // ---------- 组合管理（游戏 × 设备 适配关系） ----------

  /** 建立组合 */
  app.post('/api/admin/combos', requireAdmin, (req, res) => {
    const gameId = String((req.body && req.body.gameId) || '');
    const deviceId = String((req.body && req.body.deviceId) || '');
    const sort = Number.isInteger(Number(req.body && req.body.sort)) ? Number(req.body.sort) : 0;
    if (!store.getGame(db, gameId)) return res.status(404).json({ error: '游戏不存在' });
    if (!store.getDevice(db, deviceId)) return res.status(404).json({ error: '设备不存在' });
    store.upsertCombo(db, { gameId, deviceId, sort, enabled: true });
    // 新组合建立后立即尝试登记随仓库附带的模拟器（幂等；已有登记/产物缺失时自动跳过），
    // 避免线上新建微雪组合后必须再部署一次模拟器才出现。
    try { if (registerBundledSimulators(db, ctx.simRoot)) maybeBackup(ctx); } catch (e) { console.warn('[simulators] 组合后登记失败：', e.message); }
    maybeBackup(ctx);
    res.json({ ok: true });
  });

  /** 更新组合（排序 / 启停） */
  app.put('/api/admin/combos/:gameId/:deviceId', requireAdmin, (req, res) => {
    const combo = store.getCombo(db, req.params.gameId, req.params.deviceId);
    if (!combo) return res.status(404).json({ error: '组合不存在' });
    const sort = Number.isInteger(Number(req.body && req.body.sort)) ? Number(req.body.sort) : combo.sort;
    const enabled = req.body && typeof req.body.enabled === 'boolean' ? req.body.enabled : combo.enabled;
    store.updateCombo(db, combo.gameId, combo.deviceId, { sort, enabled });
    maybeBackup(ctx);
    res.json({ ok: true });
  });

  /** 删除组合（保护：组合下有固件时 409） */
  app.delete('/api/admin/combos/:gameId/:deviceId', requireAdmin, (req, res) => {
    const { gameId, deviceId } = req.params;
    const combo = store.getCombo(db, gameId, deviceId);
    if (!combo) return res.status(404).json({ error: '组合不存在' });
    const n = store.countFirmwaresByCombo(db, gameId, deviceId);
    if (n > 0) return res.status(409).json({ error: `组合下仍有 ${n} 条固件，请先删除固件或停用组合` });
    store.deleteCombo(db, gameId, deviceId);
    // 组合删除后，其模拟器登记一并清理（目录文件保留，仅摘牌）
    db.prepare('DELETE FROM simulators WHERE game_id = ? AND device_id = ?').run(gameId, deviceId);
    maybeBackup(ctx);
    res.json({ ok: true });
  });

  // ---------- 模拟器管理（状态矩阵 + 启停开关；产物文件仍由 Actions/脚本链路推送） ----------

  /** 模拟器矩阵（管理员）：全部组合 × 模拟器登记状态 × 固件计数 */
  app.get('/api/admin/simulators', requireAdmin, (req, res) => {
    res.json({ matrix: store.listSimulatorMatrix(db) });
  });

  /** 模拟器启停 / 目录登记（管理员）：已登记的组合可开关；未登记的组合可补登记 dir */
  app.put('/api/admin/simulators/:gameId/:deviceId', requireAdmin, (req, res) => {
    const { gameId, deviceId } = req.params;
    if (!store.getCombo(db, gameId, deviceId)) return res.status(404).json({ error: '组合不存在' });
    const sim = store.getSimulator(db, gameId, deviceId);
    const enabled = req.body && typeof req.body.enabled === 'boolean' ? req.body.enabled : (sim ? sim.enabled : true);
    const requestedDir = typeof (req.body && req.body.dir) === 'string' ? req.body.dir.trim() : (sim ? sim.dir : '');
    const inspection = inspectSimulator(requestedDir, ctx.simRoot);
    if (enabled && !inspection.available) return res.status(400).json({ error: inspection.error });
    if (!enabled && (typeof requestedDir !== 'string' || requestedDir.length > 100 ||
        (requestedDir !== '' && !/^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/i.test(requestedDir)))) {
      return res.status(400).json({ error: '模拟器目录格式无效' });
    }
    if (sim) {
      const dir = typeof (req.body && req.body.dir) === 'string' ? String(req.body.dir).trim().slice(0, 100) : sim.dir;
      store.upsertSimulator(db, { gameId, deviceId, dir, version: sim.version, enabled });
    } else {
      const dir = typeof (req.body && req.body.dir) === 'string' ? String(req.body.dir).trim().slice(0, 100) : '';
      store.upsertSimulator(db, { gameId, deviceId, dir, version: '', enabled });
    }
    maybeBackup(ctx);
    res.json({ ok: true });
  });

  // ---------- 构建产物自动拉取 ----------

  /** 按相对路径定位各 bin：boot_app0 在 PlatformIO 框架目录，其余在工程构建目录 */
  function resolveBuildFiles() {
    return BIN_KEYS.map((key) => {
      const p = key === 'boot_app0'
        ? ctx.bootApp0Bin
        : path.join(ctx.buildDir, `${key}.bin`);
      let exists = false, size = 0, mtime = null;
      try {
        const st = fs.statSync(p);
        exists = st.isFile();
        size = st.size;
        mtime = Math.round(st.mtimeMs);
      } catch { /* 文件不存在 */ }
      return { key, path: p, exists, size, mtime };
    });
  }

  /** 构建产物清单（管理员）：文件是否存在 + 大小 + 修改时间 + 总大小 */
  app.get('/api/admin/build-info', requireAdmin, (req, res) => {
    const files = resolveBuildFiles();
    res.json({
      buildDir: ctx.buildDir,
      files,
      totalSize: files.filter((f) => f.exists).reduce((s, f) => s + f.size, 0),
      ready: files.some((f) => f.key === 'firmware' && f.exists),
    });
  });

  /** 单个构建产物下载（管理员）：供管理页自动填入文件选择框 */
  app.get('/api/admin/build-files/:key', requireAdmin, (req, res) => {
    const f = resolveBuildFiles().find((x) => x.key === req.params.key);
    if (!f || !f.exists) return res.status(404).json({ error: 'not found' });
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(f.path);
  });

  /** 上传新固件（multipart：5 个 bin + 可选封面图 + 元数据） */
  app.get('/api/admin/firmwares', requireAdmin, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ firmwares: store.listFirmwares(db).map(fw => presentFirmware(fw, { admin: true })) });
  });

  app.put('/api/admin/firmwares/:id/test-result', requireAdmin, (req, res) => {
    const fw = store.getFirmware(db, req.params.id);
    if (!fw) return res.status(404).json({ error: '固件不存在' });
    const result = req.body?.result, notes = String(req.body?.notes || '').trim().slice(0, 2000);
    if (!['none', 'pass', 'fail'].includes(result)) return res.status(400).json({ error: '测试结果无效' });
    db.prepare('UPDATE firmwares SET test_result=?, test_notes=?, updated_at=? WHERE id=?')
      .run(result, notes, Date.now(), fw.id);
    maybeBackup(ctx);
    res.json({ ok: true });
  });

  app.get('/api/admin/firmwares/:id/test-links', requireAdmin, (req, res) => {
    if (!store.getFirmware(db, req.params.id)) return res.status(404).json({ error: '固件不存在' });
    res.set('Cache-Control', 'no-store');
    res.json({ testLinks: store.listFirmwareTestLinks(db, req.params.id) });
  });

  app.post('/api/admin/firmwares/:id/test-links', requireAdmin, (req, res) => {
    const fw = store.getFirmware(db, req.params.id);
    if (!fw) return res.status(404).json({ error: '固件不存在' });
    if (fw.releaseStatus !== 'beta') return res.status(409).json({ error: '请先将固件设为内测状态' });
    const days = req.body?.expiresInDays ?? 3;
    if (!Number.isInteger(days) || days < 1 || days > 30) return res.status(400).json({ error: '内测链接有效期为 1 至 30 天' });
    const token = crypto.randomBytes(32).toString('base64url'), id = crypto.randomUUID(), now = Date.now();
    const expiresAt = now + days * 86400000;
    store.insertFirmwareTestLink(db, { id, firmwareId: fw.id, tokenHash: tokenHash(token), createdAt: now, expiresAt });
    maybeBackup(ctx);
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, id, token, expiresAt, path: `/?preview=${encodeURIComponent(fw.id)}#token=${token}` });
  });

  app.delete('/api/admin/firmwares/:id/test-links/:linkId', requireAdmin, (req, res) => {
    if (!store.getFirmware(db, req.params.id)) return res.status(404).json({ error: '固件不存在' });
    if (!store.revokeFirmwareTestLink(db, req.params.linkId, req.params.id)) return res.status(404).json({ error: '内测链接不存在或已撤销' });
    maybeBackup(ctx);
    res.json({ ok: true });
  });

  app.post('/api/admin/firmwares', requireAdmin, upload.fields([
    ...BIN_KEYS.map((k) => ({ name: k, maxCount: 1 })),
    { name: 'package', maxCount: 1 },
    { name: 'image', maxCount: 1 },
  ]), async (req, res, next) => {
    const allFiles = Object.values(req.files || {}).flat();
    const id = crypto.randomUUID(), files = [];
    let imageName = null, staging, saved = false;
    const cleanup = () => {
      for (const f of allFiles) {
        try { if (fs.existsSync(f.path)) fs.rmSync(f.path, { force: true }); } catch {}
      }
    };
    try {
      if (ctx.releaseWriting) return res.status(409).json({ error: '固件发布正在保存，请稍后重试' });
      const name = String(req.body.name || '').trim().slice(0, 64);
      const version = String(req.body.version || '').trim().slice(0, 32);
      const notes = String(req.body.notes || '').trim().slice(0, 2000);
      const gameId = String(req.body.gameId || '').trim();
      const deviceId = String(req.body.deviceId || '').trim();
      const releaseStatus = req.body.releaseStatus || 'draft';
      if (releaseStatus !== 'draft') return res.status(400).json({ error: '新固件必须先保存为草稿，再进入内测或发布' });
      if (!name || !version) return res.status(400).json({ error: '名称与版本号必填' });
      // 固件必须挂在「游戏 × 设备」组合上：烧录偏移模板与 manifest chipFamily 都取自设备
      const game = store.getGame(db, gameId);
      const device = store.getDevice(db, deviceId);
      if (!game || !device) return res.status(400).json({ error: '必须选择有效的游戏与设备' });
      if (!store.getCombo(db, gameId, deviceId)) {
        return res.status(400).json({ error: '该游戏未适配此设备，请先在「游戏」页建立组合' });
      }
      const archive = req.files?.package?.[0];
      const target = usbDevice(game,device);
      if (archive && BIN_KEYS.some(k=>req.files[k])) return res.status(400).json({error:'完整 ZIP 与散装 BIN 不能混传。'});
      if (BIN_KEYS.some(k=>req.files?.[k]?.[0].size > MAX_BIN_SIZE)) return res.status(400).json({error:'单个 BIN 文件不能超过 20 MB。'});
      if (!archive && !req.files?.firmware) {
        return res.status(400).json({ error: 'firmware.bin 必须上传' });
      }
      const v2 = supportsCombo({ game, device }, process.env.OTA_DEVICE_SLUG);
      if (v2 && (device.chipFamily !== 'ESP32-S3' || device.flashMb !== 16)) {
        return res.status(400).json({ error: '微雪 V2 必须配置为 ESP32-S3、16 MB。' });
      }

      let bundled;
      if (archive) {
        staging = fs.mkdtempSync(path.join(dataDir,'tmp','usb-'));
        try {
          checkDevice(target,device);
          bundled = await unpackUsbPackage(archive.path,staging,target);
        } catch (error) { return res.status(400).json({error:'USB 固件包无效：'+error.message}); }
      } else if (target === 'sdgoods') {
        return res.status(400).json({error:'谷仓请上传完整 USB 固件 ZIP。'});
      }
      // 上传包的真实分区表优先；缺少时沿用设备模板，避免被其他设备的全局 CSV 覆盖。
      const effectiveOffsets = defaultOffsetsFor(ctx, device);
      let currentV2Layout = false;
      const partArr = req.files.partitions;
      if (partArr && partArr.length) {
        try {
          const bytes = fs.readFileSync(partArr[0].path);
          const entries = parseUsbTable(bytes, device.flashMb, effectiveOffsets.partitions);
          if (target && entries.some(e=>e.label==='gamesave')) {
            return res.status(400).json({error:'新分区必须上传含存档预检程序的完整 ZIP。'});
          }
          const resolved = resolveUsbFiles(BIN_KEYS.filter(key => req.files[key]?.length)
            .map(key => ({ key, size: req.files[key][0].size })), entries, effectiveOffsets);
          for (const file of resolved) effectiveOffsets[file.key] = file.offset;
          if (v2) {
            try { validateV2OtaTable(bytes); currentV2Layout = true; } catch { /* 历史 USB 布局不改变当前 OTA 模板 */ }
          }
          console.log('[upload] partitions.bin 解析命中: %s',
            resolved.filter(file => file.offset !== null).map(file => `${file.key}=0x${file.offset.toString(16)}`).join(' '));
        } catch (error) {
          return res.status(400).json({ error: `上传分区表或镜像无效：${error.message}` });
        }
      }
      const incoming = bundled || BIN_KEYS.filter(key=>req.files[key]).map(key=>{
        const f = req.files[key][0];
        return {key,offset:effectiveOffsets[key],file:`${key}.bin`,size:f.size,sha256:sha256File(f.path)};
      });
      const digest = artifactSha256(incoming);
      if (!digest) return res.status(400).json({ error: '无法计算构建 SHA，请检查文件和烧录地址' });
      const betaId = () => store.otherBetas(db, { gameId, deviceId, version })[0]?.id || '';
      const expectedBeta = req.body.replaceBetaId ?? betaId();
      // 对象存储和封面读取期间可能有并发上传。落库前再查一次，避免重复写入或撤错内测。
      function stopUpload() {
        if (ctx.releaseWriting) return res.status(409).json({ error: '固件发布正在保存，请稍后重试上传' });
        const existing = store.findArtifact(db, gameId, deviceId, digest);
        if (existing) return res.json({ ok: true, reused: true, id: existing.id, version: existing.version,
          releaseStatus: existing.releaseStatus, artifactSha256: digest });
        if (store.versionLocked(db, gameId, deviceId, version)) {
          return res.status(409).json({ error: '此版本号已经正式发布，请使用新版本号' });
        }
        if (expectedBeta !== betaId()) return res.status(409).json({ error: '当前内测已变更，请刷新后重新确认' });
      }
      if (stopUpload()) return;
      // 封面按版本独立存储，删除旧固件不应破坏新版本。客户端仅提供来源版本 ID。
      const image = req.files.image?.[0];
      const coverFrom = String(req.body.coverFrom || '');
      let cover;
      if (image && coverFrom) return res.status(400).json({error:'更换封面和沿用封面只能选择一种。'});
      if (coverFrom) {
        const previous = store.getFirmware(db,coverFrom);
        if (!previous?.image || previous.gameId !== gameId || previous.deviceId !== deviceId) {
          return res.status(400).json({error:'找不到同一游戏和设备的上版封面，请重新选择。'});
        }
        try {
          const data = storage ? await storage.readFirmwareImage(previous.image)
            : fs.readFileSync(path.join(imgRoot,path.basename(previous.image)));
          cover = {data, mime:Object.keys(IMAGE_TYPES).find(key => data.subarray(0,4).equals(Buffer.from(IMAGE_TYPES[key].magic)))};
        } catch {
          return res.status(409).json({error:'读取上版封面失败，请重试或取消沿用。'});
        }
      } else if (image) {
        if (image.size > MAX_IMG_SIZE) return res.status(400).json({error:'封面图不能超过 5MB'});
        cover = {data:fs.readFileSync(image.path), mime:image.mimetype};
      }
      if (cover) {
        const type = IMAGE_TYPES[cover.mime];
        if (!type || cover.data.length > MAX_IMG_SIZE || !cover.data.subarray(0,4).equals(Buffer.from(type.magic))) {
          return res.status(400).json({error:'封面图仅支持 PNG / JPEG / WebP，且不超过 5MB'});
        }
      }

      for (const entry of incoming) {
        const source = bundled ? path.join(staging,entry.file) : req.files[entry.key][0].path;
        if (storage) {
          entry.storageKey = await storage.uploadFirmwareBin(id,entry.file,source);
        } else {
          const dir = path.join(fwRoot,id);
          fs.mkdirSync(dir,{recursive:true});
          fs.renameSync(source,path.join(dir,entry.file));
        }
        files.push(entry);
      }

      if (cover) {
        if (storage) {
          imageName = await storage.uploadFirmwareImage(id, cover.data, cover.mime);
        } else {
          imageName = id + IMAGE_TYPES[cover.mime].ext;
          fs.writeFileSync(path.join(imgRoot,imageName),cover.data,{flag:'wx'});
        }
      }

      // 上传对象存储有异步等待；发布可能在上传中开始，落库前必须再次检查。
      if (stopUpload()) return;
      const now = Date.now();
      db.exec('BEGIN');
      try {
        store.insertFirmware(db, {
          id, name, version, notes, image: imageName, files,
          chip: device.chipFamily || 'ESP32-S3',
          gameId, deviceId, releaseStatus, createdAt: now, updatedAt: now,
        });
        // 只有真实分区表已通过验证，才同步修正已有 V2 设备模板。
        if (v2 && currentV2Layout && BIN_KEYS.some(key => device.offsets?.[key] !== V2_OFFSETS[key])) {
          db.prepare('UPDATE devices SET offsets_json=?, updated_at=? WHERE id=?')
            .run(JSON.stringify(V2_OFFSETS), now, device.id);
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      saved = true;
      const result = { ok: true, id, version, artifactSha256: digest, releaseStatus, reused: false };
      if (expectedBeta) {
        try {
          await changeFirmwareState(ctx, store.getFirmware(db, id), 'beta');
          result.releaseStatus = 'beta';
        } catch (error) {
          console.warn('[upload] 替换内测失败', error.message);
          result.warning = '内测切换失败，已保留原内测。新包暂存为草稿，请检查备份后手动开启内测。';
        }
      }
      if (result.releaseStatus === 'draft') maybeBackup(ctx);
      res.json(result);
    } catch (error) {
      next(error);
    } finally {
      cleanup();
      if (staging) fs.rmSync(staging,{recursive:true,force:true});
      if (!saved && (files.length || imageName)) {
        if (storage) {
          try { await storage.deleteFirmwareFiles?.(files.map(f=>f.storageKey || `firmwares/${id}/${f.file}`),imageName); }
          catch { console.warn('[upload] 清理未完成上传失败，固件编号 %s',id); }
        } else {
          fs.rmSync(path.join(fwRoot,id),{recursive:true,force:true});
          if (imageName) fs.rmSync(path.join(imgRoot,imageName),{force:true});
        }
      }
    }
  });

  /** 修改元数据（名称/版本/说明）。文件不可替换，正式发布后版本号锁定 */
  app.put('/api/admin/firmwares/:id', requireAdmin, (req, res) => {
    const fw = store.getFirmware(db, req.params.id);
    if (!fw) return res.status(404).json({ error: 'not found' });
    const name = String(req.body.name ?? fw.name).trim().slice(0, 64);
    const version = String(req.body.version ?? fw.version).trim().slice(0, 32);
    const notes = String(req.body.notes ?? fw.notes).trim().slice(0, 2000);
    if (!name || !version) return res.status(400).json({ error: '名称与版本号必填' });
    if (version !== fw.version) {
      if (fw.publishedAt != null || fw.releaseStatus === 'published' ||
          store.versionLocked(db, fw.gameId, fw.deviceId, version)) {
        return res.status(409).json({ error: '正式发布过的版本号不可修改或复用' });
      }
      if (fw.releaseStatus === 'beta' && store.otherBetas(db, { ...fw, version }).length) {
        return res.status(409).json({ error: '该版本号已有内测，请先撤回原内测' });
      }
    }
    store.updateFirmwareMeta(db, fw.id, { name, version, notes });
    maybeBackup(ctx);
    res.json({ ok: true });
  });

  /** 删除固件（连带磁盘文件与封面图） */
  app.delete('/api/admin/firmwares/:id', requireAdmin, async (req, res) => {
    const fw = store.getFirmware(db, req.params.id);
    if (!fw) return res.status(404).json({ error: 'not found' });
    if (fw.publishedAt != null || fw.releaseStatus === 'published') {
      return res.status(409).json({ error: '正式发布过的构建需保留记录，可撤回，不能删除' });
    }
    if (db.prepare('SELECT 1 FROM ota_releases WHERE firmware_id=?').get(fw.id)) {
      return res.status(409).json({ error: '此固件被 OTA 发布引用，保留文件供已开始的下载完成；可撤回更新通道' });
    }
    store.deleteFirmware(db, fw.id);
    if (storage) {
      // 异步删除对象存储文件，不等待
      const binKeys = fw.files.map((f) => f.storageKey || `firmwares/${fw.id}/${f.file}`);
      storage.deleteFirmwareFiles(binKeys, fw.image).catch(() => {});
    } else {
      fs.rmSync(path.join(fwRoot, fw.id), { recursive: true, force: true });
      if (fw.image) fs.rmSync(path.join(imgRoot, fw.image), { force: true });
    }
    maybeBackup(ctx);
    res.json({ ok: true });
  });
}

module.exports = { registerRoutes, DEFAULT_OFFSETS, loadOffsetsFromCsv, parsePartitionTable, offsetsFromPartitionBin };
