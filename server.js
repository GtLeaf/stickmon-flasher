'use strict';
/**
 * GtLeaf 的小屋（原 StickMon Web Flasher）— 多游戏 × 多设备固件分发与浏览器直刷服务
 *
 * 技术栈：Express + node:sqlite（Node >= 22.5 内置，零原生依赖）
 * 前端刷机：esp-web-tools (esptool-js / Web Serial API)
 * 对象存储：S3 兼容存储（coze-coding-dev-sdk），FaaS 环境持久化
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const express = require('express');

const { initDb, migrateToV2 } = require('./src/db');
const { ensureAdmin, loginHandler, logoutHandler, meHandler, requireAdmin } = require('./src/auth');
const { apiLimiter, assetLimiter, loginLimiter, downloadLimiter } = require('./src/ratelimit');
const { registerRoutes, loadOffsetsFromCsv, DEFAULT_OFFSETS } = require('./src/routes');
const { restoreContentFromBackup } = require('./src/restore');
const storage = require('./src/storage');

const ROOT = __dirname;
const isProd = process.env.NODE_ENV === 'production';
const DATA_DIR = process.env.DATA_DIR || (isProd ? '/tmp/web-flasher-data' : path.join(ROOT, 'data'));
const PORT = Number(process.env.DEPLOY_RUN_PORT || process.env.PORT || 7100);
// 自动拉取构建产物：默认指向 StickMon 工程的 PlatformIO 构建输出目录，
// 可用 FIRMWARE_BUILD_DIR / BOOT_APP0_BIN 环境变量覆盖
const BUILD_DIR = process.env.FIRMWARE_BUILD_DIR
  || path.resolve(ROOT, '..', '..', '.pio', 'build', 'm5stick-s3');
const BOOT_APP0_BIN = process.env.BOOT_APP0_BIN
  || path.join(os.homedir(), '.platformio', 'packages', 'framework-arduinoespressif32', 'tools', 'partitions', 'boot_app0.bin');
// 烧录偏移从固件工程的分区表解析，可用 PARTITIONS_CSV 环境变量覆盖
const PARTITIONS_CSV = process.env.PARTITIONS_CSV
  || path.resolve(ROOT, '..', '..', 'partitions_stickmon_8mb.csv');

// ---- 运行时目录 ----
for (const d of ['firmware', 'tmp', 'images', 'slides', 'ads']) {
  fs.mkdirSync(path.join(DATA_DIR, d), { recursive: true });
}

async function bootstrap() {
  const dbPath = path.join(DATA_DIR, 'flasher.db');

  // 对象存储可用且本地库缺失时，启动时从 OSS 恢复数据库
  const useStorage = storage.isAvailable();
  if (useStorage) {
    const result = await storage.restoreDb(dbPath);
    if (result === 'restored') {
      console.log('[storage] 本地库缺失，已从对象存储恢复数据库');
    } else if (result === 'local') {
      console.log('[storage] 本地数据库存在，跳过对象存储恢复');
    } else {
      console.log('[storage] 无历史备份，使用空库启动');
    }
  } else {
    console.log('[storage] 对象存储未配置，数据仅保存在本地');
  }

  const db = initDb(dbPath);
  ensureAdmin(db);
  function cleanBattles() {
    try {
      if (require('./src/battles').cleanup(db) && useStorage) storage.scheduleBackup(dbPath);
    } catch (err) { console.error('对战记录清理失败',err.message); }
  }
  cleanBattles();
  setInterval(cleanBattles, 86400000).unref();

  // ---- 内容级自愈恢复：本地库从未恢复过备份且没有任何固件/广告时，从备份补齐 ----
  // 背景：restoreDb 仅在本地库文件缺失时恢复；首启早于首个备份的环境（如线上发布机）会因
  // 「本地有库一律以本地为准」永远跳过恢复，导致后续上传的固件/广告在其列表里不可见。
  // v2 内容感知：备份按时间戳从新到旧扫描，第一份「有固件/广告」的胜出——防「最新备份恰好
  // 为空」的断层；且只在真的补进内容时才调度备份（v1 曾因恢复空内容也备份，空备份随部署
  // 积压，把含固件的旧备份挤出保留窗口）。详见 src/restore.js 文件头注释。
  if (useStorage) {
    await restoreContentFromBackup(db, {
      listBackups: storage.listDbBackups,
      fetchBackup: storage.fetchBackup,
      backup: (p) => storage.scheduleBackup(p),
      dbPath,
    });
  }

  // ---- schema v2 迁移（多游戏 × 多设备）：播种默认游戏/设备/组合，存量固件挂载 ----
  // 必须放在内容级恢复之后：恢复补进来的固件行没有 game_id/device_id，由迁移统一挂载。
  // 幂等（settings.schema_version 控制），旧库/新库/恢复库三条路径都安全。
  migrateToV2(db, {
    defaultOffsets: loadOffsetsFromCsv(PARTITIONS_CSV, DEFAULT_OFFSETS),
    simulatorDir: fs.existsSync(path.join(ROOT, 'public', 'sim', 'index.html')) ? '' : null,
  });

  const statsChanged = require('./src/installs').backfill(db);
  if (statsChanged && useStorage && db.prepare('SELECT 1 FROM firmwares LIMIT 1').get()) storage.scheduleBackup(dbPath);

  if (require('./src/simulators').registerBundledSimulators(db) && useStorage) {
    storage.scheduleBackup(dbPath);
  }

  // ---- 初始轮播图播种：slides 表为空且存在 seed_slides/ 时导入 ----
  (function seedSlides() {
    const seedDir = path.join(ROOT, 'seed_slides');
    if (!fs.existsSync(seedDir)) return;
    const count = db.prepare('SELECT COUNT(*) AS n FROM slides').get().n;
    if (count > 0) return;
    const files = fs.readdirSync(seedDir).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).sort();
    if (!files.length) return;
    // 上传成功才落库（与手动上传路径同构）：杜绝「行在、对象不在」的断链行进备份链。
    // 旧顺序「先插行（裸文件名）→ 成功才 UPDATE 为 key」在 PUT 失败时会把断链行
    // 永久写进库（裸名拼出的对象 key 必 404，见 2026-09-04 线上 slide1 断链事故）
    (async () => {
      let imported = 0;
      for (const f of files) {
        const id = crypto.randomUUID();
        const ext = path.extname(f).toLowerCase();
        const dest = `${id}${ext}`;
        const localPath = path.join(DATA_DIR, 'slides', dest);
        fs.copyFileSync(path.join(seedDir, f), localPath);
        const mimeType = ext === '.png' ? 'image/png'
          : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
          : ext === '.webp' ? 'image/webp' : 'application/octet-stream';
        let file = dest; // 本地模式：裸文件名（走 /files 本地兜底）
        if (useStorage) {
          try {
            file = await storage.uploadSlide(id, localPath, mimeType); // 先传对象，成功拿 key
          } catch (e) {
            console.warn(`[storage] 初始轮播图 ${f} 上传失败，跳过该行（不产生断链数据）:`, e.message);
            continue; // 上传失败不插行：空缺好过断链
          }
        }
        db.prepare('INSERT INTO slides (id, file, sort, created_at) VALUES (?, ?, ?, ?)')
          .run(id, file, imported + 1, Date.now());
        imported++;
      }
      // 只有真的导入了内容才调度备份（防空备份随部署积压，见 restore.js v1 教训）
      if (imported > 0 && useStorage) storage.scheduleBackup(dbPath);
      console.log(`[slides] 已导入 ${imported}/${files.length} 张初始轮播图（来自 seed_slides/）`);
    })();
  })();

  const app = express();
  app.disable('x-powered-by');
  // 部署在 Nginx/Caddy 反代之后时设置 TRUST_PROXY=1，否则频控拿到的全是反代 IP
  if (process.env.TRUST_PROXY === '1') app.set('trust proxy', 1);

  // 账号请求单独限长，解析失败时不能将包含密码的请求体写入日志。
  app.use(['/api/account', '/api/device'], express.json({ limit: '4kb' }), (err, req, res, next) => {
    res.status(err.status === 413 ? 413 : 400).json({ error: '请检查提交的内容' });
  });
  app.use(express.json({ limit: '256kb' }));

  // 全局熔断：所有入站请求（含 404/攻击流量）计入全局速率闸
  const circuit = require('./src/circuitbreaker');
  app.use((req, res, next) => { circuit.trackRequest(); next(); });

  // 安全响应头
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'same-origin');
    next();
  });

  // 部署构建与源码分开。未打包的本地开发、管理页、调试页仍沿用原始文件。
  const dist = path.join(ROOT,'dist');
  const bundled = isProd && fs.existsSync(path.join(dist,'current','index.html'));
  const pages = bundled ? path.join(dist,'current') : path.join(ROOT,'public');
  if (bundled) {
    const {webAssets} = require('./src/web-assets');
    app.get('/bundles/:name',assetLimiter,circuit.egressMeter,webAssets(dist,useStorage ? storage : null));
  }
  // ---- 静态资源（页面本身，轻量，走通用频控）----
  // 模拟器产物（sim/）已做缓存确定化（scripts/hash-sim-assets.js）：
  //   内容哈希资产（name.<10hex>.ext）→ 一年强缓存 + immutable，浏览器与 CDN 确定性命中；
  //   index.html 入口 → no-cache 协商缓存（ETag 304），保证新构建发布后立即可见。
  // 其余资源仍用 1h 强缓存，靠 ?v= 查询串换版本。
  // 全部静态资源计入全局出口字节；模拟器产物（2.1MB 大头）熔断时优先 503。
  const SIM_HASHED_RE = /\.[0-9a-f]{10}\.[^.]+$/;
  app.use('/assets/sim', circuit.heavyGuard, apiLimiter, circuit.egressMeter, express.static(path.join(ROOT, 'public', 'sim'), {
    setHeaders: (res, filePath) => {
      if (SIM_HASHED_RE.test(filePath)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else {
        res.setHeader('Cache-Control', 'no-cache');
      }
    },
  }));
  app.use('/assets', assetLimiter, circuit.egressMeter, express.static(path.join(ROOT, 'public'), {
    maxAge: '1h',
    setHeaders(res, file) {
      // 公共驱动和动态导入的预检、相册转换器必须与本次入口一致。
      if (/\.(mjs|wasm)$/.test(file) || ['device-backup-core.js','usb-partition-table.js'].includes(path.basename(file))) {
        res.setHeader('Cache-Control','no-cache');
      }
    },
  }));

  // ---- API ----
  const ctx = {
    db, dataDir: DATA_DIR,
    buildDir: BUILD_DIR, bootApp0Bin: BOOT_APP0_BIN, partitionsCsv: PARTITIONS_CSV,
    storage: useStorage ? storage : null,
    dbPath,
  };
  app.post('/api/login', loginLimiter, loginHandler(ctx));
  app.post('/api/logout', logoutHandler(ctx));
  app.get('/api/me', meHandler(ctx));

  registerRoutes(app, ctx, { apiLimiter, downloadLimiter, requireAdmin: requireAdmin(ctx), heavyGuard: circuit.heavyGuard, circuitStats: circuit.stats });

  require('./src/ota').registerOtaRoutes(app, ctx, { apiLimiter, downloadLimiter, requireAdmin: requireAdmin(ctx), heavyGuard: circuit.heavyGuard });

  // ---- 页面 ----
  app.get('/battle', apiLimiter, (req, res) => {
    res.set('Cache-Control','no-store');
    res.set('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'");
    res.sendFile(path.join(pages, 'battle.html'));
  });
  app.get(['/login', '/register', '/account'], apiLimiter, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    res.sendFile(path.join(pages, 'account.html'));
  });
  app.get(['/', '/games/:slug'], apiLimiter, (req, res) => {
    res.setHeader('Cache-Control','no-cache');
    res.sendFile(path.join(pages, 'index.html'));
  });
  app.get('/debug-builds', apiLimiter, (req, res) => {
    const url = process.env.DEBUG_BUILDS_URL || (isProd
      ? 'https://gtleaf.github.io/stickmon-flasher/debug-builds/'
      : '/assets/debug-builds/');
    res.redirect(302, url);
  });
  app.get('/admin', apiLimiter, (req, res) => res.sendFile(path.join(ROOT, 'public', 'admin.html')));

  // 404 / 错误兜底
  app.use('/api', (req, res) => res.status(404).json({ error: 'not found' }));
  app.use((err, req, res, next) => {
    if (err && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: '文件超出大小限制' });
    }
    console.error('[server error]', err);
    res.status(500).json({ error: 'internal error' });
  });

  app.listen(PORT, () => {
    console.log(`GtLeaf 的小屋 listening on http://localhost:${PORT}`);
    console.log(`数据目录: ${DATA_DIR}`);
    if (useStorage) console.log('[storage] 持久化已启用（对象存储）');
  });
}

bootstrap().catch((err) => {
  console.error('[bootstrap] 启动失败:', err);
  process.exit(1);
});
