'use strict';
/** 模拟器产物校验与随站点分发的微雪 V2 包登记；不修改设备/固件信息。 */
const fs = require('node:fs');
const path = require('node:path');
const store = require('./db');
const { deviceSlugs } = require('../public/device-backup-core');

const SIM_ROOT = path.join(__dirname, '..', 'public', 'sim');
const AMOLED_DIR = 'stickmon/waveshare-amoled-1-8-v2';

function inspectSimulator(dir, root = SIM_ROOT) {
  if (typeof dir !== 'string' || dir.length > 100 ||
      (dir !== '' && !/^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/i.test(dir))) {
    return { available: false, error: '模拟器目录格式无效' };
  }
  try {
    const realRoot = fs.realpathSync(root);
    const folder = fs.realpathSync(path.join(root, dir));
    if (folder !== realRoot && !folder.startsWith(realRoot + path.sep)) throw new Error('outside root');
    const entryPath = fs.realpathSync(path.join(folder, 'index.html'));
    if (!entryPath.startsWith(folder + path.sep)) throw new Error('entry outside bundle');
    const html = fs.readFileSync(entryPath, 'utf8');
    const manifestMatch = html.match(/var SIM_ASSETS = (\{[^}]*\});/);
    if (!manifestMatch) throw new Error('missing asset manifest');
    const manifest = JSON.parse(manifestMatch[1]);
    const script = html.match(/(?:data-)?src="([^"/]+\.js)"/);
    const resources = Object.entries(manifest).filter(([name]) => /\.(wasm|data)$/.test(name));
    if (!script || !resources.some(([name]) => name.endsWith('.wasm')) ||
        !resources.some(([name]) => name.endsWith('.data'))) throw new Error('incomplete asset manifest');
    for (const filename of [script[1], ...resources.map(([, value]) => value)]) {
      if (typeof filename !== 'string' || !/^[a-z0-9_.-]+$/i.test(filename) || filename.includes('..')) throw new Error('invalid asset');
      const file = fs.realpathSync(path.join(folder, filename));
      if (!file.startsWith(folder + path.sep) || !fs.statSync(file).isFile() || !fs.statSync(file).size) throw new Error('missing asset');
    }
    return { available: true, entry: `/assets/sim/${dir ? dir + '/' : ''}index.html` };
  } catch {
    return { available: false, error: '模拟器入口或 JS/WASM/资源包不完整，请先发布产物' };
  }
}

function registerBundledSimulators(db, root = SIM_ROOT) {
  const game = store.getGameBySlug(db, 'stickmon');
  if (!game || !inspectSimulator(AMOLED_DIR, root).available) return false;
  let registered = false;
  for (const slug of deviceSlugs(process.env.OTA_DEVICE_SLUG)) {
    const device = store.getDeviceBySlug(db, slug);
    if (!device || !store.getCombo(db, game.id, device.id)) continue;
    // 不覆盖管理员禁用或自定义的模拟器配置。
    if (store.getSimulator(db, game.id, device.id)) continue;
    store.upsertSimulator(db, {gameId:game.id,deviceId:device.id,dir:AMOLED_DIR,version:'amoled-v2-web-1',enabled:true});
    registered = true;
  }
  return registered;
}

module.exports = { SIM_ROOT, AMOLED_DIR, inspectSimulator, registerBundledSimulators };
