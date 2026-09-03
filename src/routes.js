'use strict';
/** API 路由：公开浏览/下载 + 管理员 CRUD */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const store = require('./db');
const online = require('./online');
const analytics = require('./analytics');
const { consumeBytes, DAILY_BYTE_CAP } = require('./ratelimit');

// ESP32-S3 固定偏移（bootloader / partitions / boot_app0 由芯片与 SDK 约定），
// firmware 与 littlefs 的偏移从固件工程的 partitions.csv 解析
const DEFAULT_OFFSETS = {
  bootloader: 0x0,
  partitions: 0x8000,
  boot_app0: 0xe000,
  firmware: 0x10000,
  littlefs: 0x450000,
};
const BIN_KEYS = Object.keys(DEFAULT_OFFSETS);
const MAX_BIN_SIZE = 20 * 1024 * 1024;
const MAX_IMG_SIZE = 5 * 1024 * 1024;

/**
 * 解析 partitions.csv：第一个 app 分区 → firmware 偏移，
 * subtype 为 spiffs/littlefs 的 data 分区 → littlefs 偏移。
 * 解析失败时回退到 DEFAULT_OFFSETS。每次调用重新读文件，改分区表无需重启。
 */
function loadOffsetsFromCsv(csvPath) {
  const offsets = { ...DEFAULT_OFFSETS };
  let appSeen = false, fsSeen = false;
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
      }
    }
  } catch { /* csv 不存在或不可读，用默认偏移 */ }
  return offsets;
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
    limits: { fileSize: MAX_BIN_SIZE, files: 8 },
  });

  // ---------- 公开接口 ----------

  /** 在线心跳：前端每 15s 上报一次，返回当前实时在线数 */
  app.post('/api/heartbeat', apiLimiter, (req, res) => {
    res.json({ online: online.beat(req.body?.clientId) });
  });

  /** 埋点批量接收：先做类型/白名单校验，再异步转发到 PostHog。 */
  app.post('/api/events', apiLimiter, analytics.handleEvents);

  /** 固件列表（主页画廊数据） */
  app.get('/api/firmwares', apiLimiter, async (req, res) => {
    const list = store.listFirmwares(db).map((fw) => ({
      id: fw.id, name: fw.name, version: fw.version, notes: fw.notes,
      chip: fw.chip, downloads: fw.downloads, createdAt: fw.createdAt,
      updatedAt: fw.updatedAt, totalSize: fw.totalSize,
      image: fw.image ? `/api/firmwares/${fw.id}/image` : null,
    }));
    res.json({ firmwares: list });
  });

  /** 固件封面图：有对象存储则 302 到预签名 URL，否则本地文件 */
  app.get('/api/firmwares/:id/image', apiLimiter, async (req, res) => {
    const fw = store.getFirmware(db, req.params.id);
    if (!fw || !fw.image) return res.status(404).json({ error: 'not found' });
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
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.sendFile(p);
  });

  /** esp-web-tools manifest（浏览器刷机入口，一次刷机拉取一次 → 记一次下载量） */
  app.get('/api/firmwares/:id/manifest.json', heavyGuard, downloadLimiter, async (req, res) => {
    const fw = store.getFirmware(db, req.params.id);
    if (!fw) return res.status(404).json({ error: 'not found' });
    store.bumpDownloads(db, fw.id, 1);
    maybeBackup(ctx);

    let parts;
    if (storage) {
      // 对象存储模式：生成预签名 URL
      const partPromises = fw.files.map(async (f) => {
        const url = await storage.getFirmwareBinUrl(f.storageKey || `firmwares/${fw.id}/${f.file}`);
        return { path: url, offset: f.offset };
      });
      parts = await Promise.all(partPromises);
    } else {
      // 本地模式
      parts = fw.files.map((f) => ({
        path: `/files/${fw.id}/${encodeURIComponent(f.file)}`,
        offset: f.offset,
      }));
    }

    const requestId = crypto.randomUUID();
    res.setHeader('X-Analytics-Request-Id', requestId);
    analytics.recordServerEvent('manifest_requested', {
      firmware_id: fw.id,
      firmware_version: fw.version,
      http_status: 200,
      request_id: requestId,
    });
    res.json({
      name: fw.name,
      version: fw.version,
      new_install_prompt_erase: false,
      // StickMon 不支持 Improv Wi-Fi 配网，跳过探测可避免安装确认与串口关闭产生竞态。
      new_install_improv_wait_time: 0,
      builds: [{
        chipFamily: fw.chip,
        parts,
      }],
    });
  });

  /** bin 文件下载（频控 + 每日流量配额）—— 仅本地模式使用，对象存储模式走预签名 URL */
  app.get('/files/:id/:filename', heavyGuard, downloadLimiter, (req, res) => {
    const fw = store.getFirmware(db, req.params.id);
    if (!fw) return res.status(404).json({ error: 'not found' });
    const entry = fw.files.find((f) => f.file === req.params.filename);
    if (!entry) return res.status(404).json({ error: 'not found' });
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
   * 与 doBackup 同策略：先 TRUNCATE checkpoint 把 WAL 合并进主文件，导出的是自包含单文件快照。
   */
  app.get('/api/admin/db-export', requireAdmin, (req, res) => {
    try {
      const dbPath = ctx.dbPath;
      if (!fs.existsSync(dbPath)) return res.status(404).json({ error: '数据库文件不存在' });
      const { DatabaseSync } = require('node:sqlite');
      const ck = new DatabaseSync(dbPath);
      try { ck.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } finally { ck.close(); }
      res.download(dbPath, `flasher-export-${Date.now()}.db`);
    } catch (e) {
      res.status(500).json({ error: '导出失败：' + e.message });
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

  /** 下一个建议版本号（上传表单自动填入） */
  app.get('/api/admin/next-version', requireAdmin, (req, res) => {
    res.json({ version: store.suggestNextVersion(db) });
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
  app.post('/api/admin/firmwares', requireAdmin, upload.fields([
    ...BIN_KEYS.map((k) => ({ name: k, maxCount: 1 })),
    { name: 'image', maxCount: 1 },
  ]), async (req, res) => {
    const allFiles = Object.values(req.files || {}).flat();
    const cleanup = () => {
      for (const f of allFiles) {
        try { if (fs.existsSync(f.path)) fs.rmSync(f.path, { force: true }); } catch {}
      }
    };
    try {
      const name = String(req.body.name || '').trim().slice(0, 64);
      const version = String(req.body.version || '').trim().slice(0, 32);
      const notes = String(req.body.notes || '').trim().slice(0, 2000);
      if (!name || !version) return res.status(400).json({ error: '名称与版本号必填' });
      if (!req.files || !req.files.firmware) {
        return res.status(400).json({ error: 'firmware.bin 必须上传' });
      }

      const id = crypto.randomUUID();
      const offsets = loadOffsetsFromCsv(ctx.partitionsCsv);
      const files = [];
      for (const key of BIN_KEYS) {
        const arr = req.files[key];
        if (!arr || !arr.length) continue;
        const f = arr[0];
        const entry = {
          key, offset: offsets[key],
          file: `${key}.bin`,
          size: f.size,
          sha256: sha256File(f.path),
        };
        if (storage) {
          // 上传到对象存储，保存 storageKey
          const skey = await storage.uploadFirmwareBin(id, `${key}.bin`, f.path);
          entry.storageKey = skey;
          fs.rmSync(f.path, { force: true });
        } else {
          // 本地文件
          const dir = path.join(fwRoot, id);
          fs.mkdirSync(dir, { recursive: true });
          fs.renameSync(f.path, path.join(dir, `${key}.bin`));
        }
        files.push(entry);
      }

      // 封面图：MIME + 魔数双重校验
      let imageName = null;
      const imgArr = req.files.image;
      if (imgArr && imgArr.length) {
        const img = imgArr[0];
        const type = IMAGE_TYPES[img.mimetype];
        if (!type || img.size > MAX_IMG_SIZE || !hasMagic(img.path, type.magic)) {
          return res.status(400).json({ error: '封面图仅支持 PNG / JPEG / WebP，且不超过 5MB' });
        }
        if (storage) {
          imageName = await storage.uploadFirmwareImage(id, img.path, img.mimetype);
          fs.rmSync(img.path, { force: true });
        } else {
          imageName = `${id}${type.ext}`;
          fs.renameSync(img.path, path.join(imgRoot, imageName));
        }
      }

      const now = Date.now();
      store.insertFirmware(db, {
        id, name, version, notes, image: imageName, files,
        chip: 'ESP32-S3', createdAt: now, updatedAt: now,
      });
      maybeBackup(ctx);
      res.json({ ok: true, id });
    } finally {
      cleanup();
    }
  });

  /** 修改元数据（名称/版本/说明）。bin 文件不可替换，需换文件请删旧传新 */
  app.put('/api/admin/firmwares/:id', requireAdmin, (req, res) => {
    const fw = store.getFirmware(db, req.params.id);
    if (!fw) return res.status(404).json({ error: 'not found' });
    const name = String(req.body.name ?? fw.name).trim().slice(0, 64);
    const version = String(req.body.version ?? fw.version).trim().slice(0, 32);
    const notes = String(req.body.notes ?? fw.notes).trim().slice(0, 2000);
    if (!name || !version) return res.status(400).json({ error: '名称与版本号必填' });
    store.updateFirmwareMeta(db, fw.id, { name, version, notes });
    maybeBackup(ctx);
    res.json({ ok: true });
  });

  /** 删除固件（连带磁盘文件与封面图） */
  app.delete('/api/admin/firmwares/:id', requireAdmin, async (req, res) => {
    const fw = store.getFirmware(db, req.params.id);
    if (!fw) return res.status(404).json({ error: 'not found' });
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

module.exports = { registerRoutes, DEFAULT_OFFSETS };
