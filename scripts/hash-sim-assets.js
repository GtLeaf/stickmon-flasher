#!/usr/bin/env node
'use strict';
/**
 * 模拟器资源缓存确定化（P0）
 *
 * 把 public/sim/ 下的 stickmon.js / stickmon.wasm / stickmon.data / device-body.webp
 * 重命名为内容哈希文件名（name.<md5前10位>.ext），并重写 sim/index.html 中的引用：
 *   - <script src="stickmon.<hash>.js">
 *   - CSS 中的 device-body.<hash>.webp
 *   - locateFile 改为 SIM_ASSETS 清单映射（wasm/data）
 *
 * 配合 server.js /assets/sim 的 setHeaders：
 *   哈希资产 → Cache-Control: public, max-age=1年, immutable（浏览器与 CDN 确定性缓存）
 *   index.html → Cache-Control: no-cache（入口每次协商，更新立即可见）
 *
 * 使用时机：每次从游戏仓库重新构建后：
 *   cp /path/to/build/<base>.{js,wasm,data} public/sim/
 *   node scripts/hash-sim-assets.js
 * （device-body.webp 仅面板图变更时拷贝，脚本会沿用已有哈希版）
 *
 * 多游戏 × 多设备：每个组合的模拟器产物放在独立子目录，按目录哈希化：
 *   node scripts/hash-sim-assets.js --dir stickmon/sticks3            # public/sim/stickmon/sticks3/
 *   node scripts/hash-sim-assets.js --dir gameb/waves-amoled-1.8 --base gameb
 * 默认（无参数）保持历史行为：处理 public/sim 根目录、基础名 stickmon。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ---- 参数解析：--dir <子目录>（默认 '' = public/sim 根）、--base <产物基础名>（默认 stickmon） ----
const argv = process.argv.slice(2);
function argValue(flag, fallback) {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? String(argv[i + 1]) : fallback;
}
const SUB_DIR = argValue('--dir', '').replace(/^\/+|\/+$/g, '');
const BASE = argValue('--base', 'stickmon');
if (!/^[a-z0-9_-]+$/i.test(BASE)) { console.error('[hash-sim] 非法基础名'); process.exit(1); }
if (SUB_DIR && !/^[a-z0-9][a-z0-9/_-]*$/i.test(SUB_DIR) || SUB_DIR.includes('..')) {
  console.error(`[hash-sim] 非法子目录: ${SUB_DIR}`);
  process.exit(1);
}

const SIM_ROOT = path.resolve(argValue('--root', path.join(__dirname, '..', 'public', 'sim')));
const SIM_DIR = SUB_DIR ? path.join(SIM_ROOT, SUB_DIR) : SIM_ROOT;
const HASH_LEN = 10;
const HASH_RE = /\.[0-9a-f]{10}\./;

if (!fs.existsSync(path.join(SIM_DIR, 'index.html'))) {
  console.error(`[hash-sim] 目录不存在或缺少 index.html: public/sim/${SUB_DIR}`);
  process.exit(1);
}

const REQUIRED = [`${BASE}.js`, `${BASE}.wasm`, `${BASE}.data`]; // 每次构建必须新鲜拷贝
const OPTIONAL = fs.existsSync(path.join(SIM_DIR, 'device-body.webp')) || /device-body/.test(fs.readFileSync(path.join(SIM_DIR, 'index.html'), 'utf8')) ? ['device-body.webp'] : []; // 仅变更时拷贝，缺失则沿用已有哈希版

function hashFile(file) {
  return crypto.createHash('md5').update(fs.readFileSync(file)).digest('hex').slice(0, HASH_LEN);
}

function hashedName(name, h) {
  const ext = path.extname(name);
  return `${path.basename(name, ext)}.${h}${ext}`;
}

for (const name of REQUIRED) {
  if (!fs.existsSync(path.join(SIM_DIR, name))) {
    console.error(`[hash-sim] 缺少完整构建产物: ${name}`);
    process.exit(1);
  }
}

const hashed = {}; // 原名 -> 哈希名

for (const name of [...REQUIRED, ...OPTIONAL]) {
  const src = path.join(SIM_DIR, name);
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  if (!fs.existsSync(src)) {
    if (OPTIONAL.includes(name)) {
      const existing = fs.readdirSync(SIM_DIR).find(
        (f) => f.startsWith(`${base}.`) && f.endsWith(ext) && HASH_RE.test(f)
      );
      if (existing) {
        hashed[name] = existing;
        console.log(`keep ${name} -> ${existing} (未变更，沿用)`);
        continue;
      }
    }
    console.error(`[hash-sim] 缺少待哈希文件: public/sim/${name}`);
    console.error('[hash-sim] 请先从 StickMon 仓库拷贝新构建产物再执行本脚本');
    process.exit(1);
  }
  const h = hashFile(src);
  const target = hashedName(name, h);
  // Keep old hashes: a cached old entry may still be fetching its WASM/data.
  // Prune only during an explicit maintenance window, never on publication.
  fs.renameSync(src, path.join(SIM_DIR, target));
  hashed[name] = target;
  console.log(`hash ${name} -> ${target}`);
}

// ---- 重写 sim/index.html 引用 ----
const indexPath = path.join(SIM_DIR, 'index.html');
let html = fs.readFileSync(indexPath, 'utf8');
const before = html;

// 1) <script src="<base>[.hash].js(?v=N)">
const baseEscaped = BASE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
html = html.replace(
  new RegExp(`src="${baseEscaped}(?:\\.[0-9a-f]{10})?\\.js(?:\\?v=\\d+)?"`),
  `src="${hashed[`${BASE}.js`]}"`
);
// 2) CSS 中的 device-body[.hash].webp(?v=N)
html = html.replace(
  /device-body(?:\.[0-9a-f]{10})?\.webp(?:\?v=\d+)?/g,
  hashed['device-body.webp']
);
// 3) locateFile 行（Module 对象字面量的属性）：替换为清单映射（兼容旧的 ?v=N 形式）
html = html.replace(
  /([ \t]*)locateFile: function\(path\) \{[^}]*\},?/,
  `$1locateFile: function(path) { return SIM_ASSETS[path] || path; },`
);
// 4) SIM_ASSETS 清单（必须在 Module 对象字面量之外）：已存在则替换，否则插到 var Module = { 之前
const manifest = `var SIM_ASSETS = ${JSON.stringify({
  [`${BASE}.wasm`]: hashed[`${BASE}.wasm`],
  [`${BASE}.data`]: hashed[`${BASE}.data`],
})};`;
if (/var SIM_ASSETS = \{[^}]*\};/.test(html)) {
  html = html.replace(/var SIM_ASSETS = \{[^}]*\};/, manifest);
} else {
  html = html.replace(
    /([ \t]*)var Module = \{/,
    `$1// 哈希资产清单（scripts/hash-sim-assets.js 自动生成，请勿手改）\n$1${manifest}\n\n$1var Module = {`
  );
}
// 5) 清理可能残留的旧版本串注释
html = html.replace(/[ \t]*\/\/ 带版本查询串加载 wasm\/data[^\n]*\n/, '');

if (html === before) {
  // 产物内容未变（哈希相同）时引用无需改写，属正常幂等场景
  console.log('[hash-sim] index.html 引用无需变更（产物哈希未变）');
} else {
  const temporary = indexPath + '.tmp';
  fs.writeFileSync(temporary, html);
  fs.renameSync(temporary, indexPath);
  console.log('[hash-sim] index.html 引用已更新');
}
