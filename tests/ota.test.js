'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const store = require('../src/db');
const { decodeRelease, registerOtaRoutes } = require('../src/ota');
const { requireAdmin } = require('../src/auth');
const { registerRoutes } = require('../src/routes');
const { restoreContentFromBackup } = require('../src/restore');
const { table } = require('./helpers/device-backup-fixtures');
const partitions = Buffer.from(table());
const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const bytes = Buffer.from([0xe9, ...new Array(2047).fill(42)]);
const baseMeta = { debug: false, schema: 1, target: 'waveshare-amoled-1.8-v2', flavor: 'lite',
  layout: 'waveshare-v2-16m-v1', saveSchema: 2, saveVersion: 4, build: 100, version: '0.2.0',
  resourceSha256: 'a'.repeat(64), size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
function signed(changes = {}) {
  const payload = Buffer.from(JSON.stringify({ ...baseMeta, ...changes }));
  return { payload: payload.toString('base64'), signature: crypto.sign('sha256', payload, pair.privateKey).toString('base64') };
}
function seed(db, dir, deviceSlug = 'waveshare-amoled-1-8-v2') {
  store.insertGame(db, { id: 'game', slug: 'stickmon', name: 'StickMon' });
  store.insertDevice(db, { id: 'device', slug: deviceSlug, name: 'V2', flashMb: 16,
    offsets: { bootloader: 0, partitions: 0x8000, boot_app0: 0xf000, firmware: 0x20000, littlefs: 0x620000 } });
  store.upsertCombo(db, { gameId: 'game', deviceId: 'device' });
  store.insertFirmware(db, { id: 'fw', name: 'V2 Lite', version: '0.2.0', notes: '', image: null, gameId: 'game', deviceId: 'device',
    files: [{ key: 'firmware', file: 'firmware.bin', offset: 0x20000, size: bytes.length, sha256: baseMeta.sha256, storageKey: 'object/app' },
      { key: 'littlefs', file: 'littlefs.bin', offset: 0x620000, size: 1, sha256: 'a'.repeat(64) },
      { key: 'boot_app0', file: 'boot_app0.bin', offset: 0xf000, size: 1, sha256: 'b'.repeat(64) },
      { key: 'partitions', file: 'partitions.bin', offset: 0x8000, size: partitions.length,
        sha256: crypto.createHash('sha256').update(partitions).digest('hex'), storageKey: 'object/partitions' }], createdAt: 1, updatedAt: 1 });
  fs.mkdirSync(path.join(dir, 'firmware/fw'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'firmware/fw/firmware.bin'), bytes);
  fs.writeFileSync(path.join(dir, 'firmware/fw/partitions.bin'), partitions);
}
async function fixture(t, storage, deviceSlug) {
  if (storage && !storage.readFirmwarePartition) storage.readFirmwarePartition = async () => partitions;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stickmon-ota-test-'));
  const dbPath = path.join(dir, 'test.db'), db = store.initDb(dbPath); seed(db, dir, deviceSlug);
  for (const name of ['images', 'slides', 'ads', 'tmp']) fs.mkdirSync(path.join(dir, name));
  // 会话有效期与生产一致（12h），避免慢环境下用例执行超过会话寿命导致鉴权偶发失败
  db.prepare('INSERT INTO sessions VALUES (?,?,?)').run('session', 1, Date.now() + 12*3600*1000);
  const ctx = { db, dataDir: dir, dbPath, storage, otaPublicKey: pair.publicKey, partitionsCsv: path.join(dir, 'partitions.csv'), buildDir: dir };
  const pass = (req, res, next) => next();
  const guards = { apiLimiter: pass, downloadLimiter: pass, heavyGuard: pass, requireAdmin: requireAdmin(ctx) };
  const app = express(); app.use(express.json()); registerOtaRoutes(app, ctx, guards); registerRoutes(app, ctx, guards);
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const root = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { await new Promise(r => server.close(r)); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  async function api(url, method = 'GET', body, admin = true) {
    return fetch(root + url, { method, headers: { 'Content-Type': 'application/json', ...(admin ? { Cookie: 'stickmon_admin=session', 'X-Requested-With': 'fetch' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  }
  return { db, dir, dbPath, api, ctx };
}
test('ECDSA 验证拒绝篡改、错误公钥与不支持的目标', () => {
  assert.equal(decodeRelease(signed(), pair.publicKey).build, 100);
  const tampered = signed(); tampered.payload = Buffer.from(JSON.stringify({ ...baseMeta, build: 999 })).toString('base64');
  assert.throws(() => decodeRelease(tampered, pair.publicKey), /签名/);
  assert.throws(() => decodeRelease(signed()), /签名/);
  for (const changes of [{ target: 'waveshare-v1' }, { flavor: 'stick' }, { size: 0x300001 }, { saveSchema: 0 }, { layout: 'wrong' }, { build: 1.5 }, { debug: true }])
    assert.throws(() => decodeRelease(signed(changes), pair.publicKey));
});
test('签名清单兼容旧格式、当前格式与显式迁移范围，拒绝无效范围', () => {
  for (const changes of [
    {}, { saveSchema: 3, saveVersion: 5 },
    { saveSchema: 3, saveVersion: 5, minSaveSchema: 1, minSaveVersion: 1 },
    { saveSchema: 4, saveVersion: 6, minSaveSchema: 2, minSaveVersion: 4 },
  ]) assert.equal(decodeRelease(signed(changes), pair.publicKey).saveSchema, changes.saveSchema || 2);
  for (const changes of [
    { saveSchema: 65536 }, { saveVersion: 0 }, { saveVersion: '5' },
    { minSaveSchema: 1 }, { minSaveVersion: 1 },
    { minSaveSchema: 3, minSaveVersion: 1 }, { minSaveSchema: 1, minSaveVersion: 5 },
    { minSaveSchema: 0, minSaveVersion: 1 }, { minSaveSchema: 1.5, minSaveVersion: 1 },
    { minSaveSchema: null, minSaveVersion: null },
  ]) assert.throws(() => decodeRelease(signed(changes), pair.publicKey));
});
test('旧设备 slug 可发布新版 OTA，备份能力随组合下发，协议 target 仍独立', async t => {
  const { api } = await fixture(t, undefined, 'waves-amoled-1.8');
  const envelope = signed({ saveSchema: 3, saveVersion: 5, minSaveSchema: 1, minSaveVersion: 1 });
  const release = await api('/api/admin/ota/releases', 'POST', { firmwareId: 'fw', envelope });
  assert.equal(release.status, 200);
  const info = await (await api('/api/admin/ota')).json();
  assert.equal(info.deviceSlug, 'waves-amoled-1.8');
  const combo = await (await api('/api/combos/stickmon/waves-amoled-1.8')).json();
  assert.equal(combo.device.slug, 'waves-amoled-1.8');
  assert.equal(combo.capabilities.deviceBackup, true);
  for (const query of ['', '?target=waves-amoled-1.8&flavor=lite']) {
    assert.equal((await api('/api/ota/v1/latest' + query)).status, 400);
  }
  const empty = await api('/api/ota/v1/latest?target=waveshare-amoled-1.8-v2&flavor=lite');
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), { noUpdate: true });
});
test('配置自定义设备 slug 后 OTA 与备份能力一致', async t => {
  const previous = process.env.OTA_DEVICE_SLUG;
  process.env.OTA_DEVICE_SLUG = 'custom-v2';
  t.after(() => { if (previous === undefined) delete process.env.OTA_DEVICE_SLUG; else process.env.OTA_DEVICE_SLUG = previous; });
  const { api } = await fixture(t, undefined, 'custom-v2');
  assert.equal((await api('/api/admin/ota/releases', 'POST', { firmwareId: 'fw', envelope: signed() })).status, 200);
  const combo = await (await api('/api/combos/stickmon/custom-v2')).json();
  assert.equal(require('../public/device-backup-core').supportsCombo(combo), true);
});
test('发布与通道隔离、下载一致性、撤回及禁删', async t => {
  process.env.OTA_PUBLIC_BASE_URL = 'https://updates.example.test';
  t.after(() => delete process.env.OTA_PUBLIC_BASE_URL);
  const { api } = await fixture(t);
  assert.equal((await api('/api/admin/ota', 'GET', undefined, false)).status, 401);
  assert.equal((await api('/api/admin/ota/releases', 'POST', { firmwareId: 'fw', envelope: signed({ sha256: 'f'.repeat(64) }) })).status, 400);
  const res = await api('/api/admin/ota/releases', 'POST', { firmwareId: 'fw', envelope: signed() });
  assert.equal(res.status, 200); const { id } = await res.json();
  const latest = '/api/ota/v1/latest?target=waveshare-amoled-1.8-v2&flavor=lite';
  assert.deepEqual(await (await api(latest)).json(), { noUpdate: true });
  assert.equal((await api('/api/admin/ota/channels/claw/stable', 'PUT', { releaseId: id })).status, 400);
  assert.equal((await api('/api/admin/ota/channels/lite/stable', 'PUT', { releaseId: id })).status, 200);
  const payload = await (await api(latest)).json();
  assert.deepEqual(await (await api(latest + "&build=100")).json(), { noUpdate: true });
  assert.equal(decodeRelease(payload, pair.publicKey).sha256, baseMeta.sha256);
  assert.equal(payload.url, `https://updates.example.test/api/ota/v1/releases/${id}/firmware.bin`);
  assert.deepEqual(await (await api(latest.replace('flavor=lite', 'flavor=claw'))).json(), { noUpdate: true });
  assert.equal((await api('/api/admin/firmwares/fw', 'DELETE')).status, 409);
  assert.equal((await api('/api/admin/ota/channels/lite/stable', 'PUT', { releaseId: null })).status, 200);
  assert.deepEqual(await (await api(latest)).json(), { noUpdate: true });
  const download = await api(`/api/ota/v1/releases/${id}/firmware.bin`);
  assert.equal(download.status, 404);
  const old = await (await api('/api/admin/ota/releases', 'POST', { firmwareId: 'fw', envelope: signed({ build: 99 }) })).json();
  assert.equal((await api('/api/admin/ota/channels/lite/stable', 'PUT', { releaseId: old.id })).status, 400);
});
test('对象存储返回即时 HTTPS 下载地址，备份失败不推送', async t => {
  let failing = false, backups = 0;
  const storage = { backupNow: async () => { backups++; if (failing) throw new Error('offline'); },
    getFirmwareBinUrl: async key => `https://objects.example.test/${key}?fresh=1`, scheduleBackup: () => {} };
  const { api, db } = await fixture(t, storage);
  const { id } = await (await api('/api/admin/ota/releases', 'POST', { firmwareId: 'fw', envelope: signed() })).json();
  failing = true;
  assert.equal((await api('/api/admin/ota/channels/lite/stable', 'PUT', { releaseId: id })).status, 400);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ota_channels').get().n, 0);
  assert.equal(store.getSetting(db, 'ota_high_lite_stable'), null);
  failing = false;
  assert.equal((await api('/api/admin/ota/channels/lite/stable', 'PUT', { releaseId: id })).status, 200);
  const latest = await (await api('/api/ota/v1/latest?target=waveshare-amoled-1.8-v2&flavor=lite')).json();
  assert.equal(latest.url, 'https://objects.example.test/object/app?fresh=1');
  assert.ok(backups >= 3);
});
test('内容恢复保留 V2 设备关系、签名发布与更新通道', async t => {
  const { db, dbPath, api } = await fixture(t);
  const { id } = await (await api('/api/admin/ota/releases', 'POST', { firmwareId: 'fw', envelope: signed() })).json();
  await api('/api/admin/ota/channels/lite/stable', 'PUT', { releaseId: id });
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); const bytes = fs.readFileSync(dbPath);
  const dest = store.initDb(':memory:'); t.after(() => dest.close());
  store.setSetting(dest, 'admin_hash', 'local-admin');
  const result = await restoreContentFromBackup(dest, { listBackups: async () => [{ key: 'backup' }], fetchBackup: async () => bytes });
  assert.equal(result.restored.firmwares, 1);
  assert.equal(store.getFirmware(dest, 'fw').deviceId, 'device');
  assert.equal(store.getDevice(dest, 'device').flashMb, 16);
  assert.equal(dest.prepare('SELECT release_id FROM ota_channels').get().release_id, id);
  assert.equal(store.getSetting(dest, 'ota_high_lite_stable'), '100');
  assert.equal(store.getSetting(dest, 'admin_hash'), 'local-admin');
});
test('备份完成前不向设备暴露新通道', async t => {
  let hold = false, entered, release;
  const starting = new Promise(resolve => { entered = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  const storage = { backupNow: async () => { if (hold) { entered(); await pending; } },
    getFirmwareBinUrl: async () => 'https://objects.example.test/firmware.bin' };
  const { api } = await fixture(t, storage);
  const { id } = await (await api('/api/admin/ota/releases', 'POST', { firmwareId: 'fw', envelope: signed() })).json();
  hold = true;
  const publish = api('/api/admin/ota/channels/lite/stable', 'PUT', { releaseId: id });
  await starting;
  assert.equal((await api('/api/ota/v1/latest?target=waveshare-amoled-1.8-v2&flavor=lite')).status, 503);
  release(); assert.equal((await publish).status, 200);
  assert.equal((await api('/api/ota/v1/latest?target=waveshare-amoled-1.8-v2&flavor=lite')).status, 200);
});

test('草稿/内测/正式状态约束 OTA 通道与直链，撤回同时停掉更新入口', async t => {
  process.env.OTA_PUBLIC_BASE_URL = 'https://updates.example.test';
  t.after(() => delete process.env.OTA_PUBLIC_BASE_URL);
  const { db, api } = await fixture(t);
  store.updateFirmwareStatus(db, 'fw', 'draft');
  const { id } = await (await api('/api/admin/ota/releases', 'POST', { firmwareId: 'fw', envelope: signed() })).json();
  const file = `/api/ota/v1/releases/${id}/firmware.bin`;
  const latest = '/api/ota/v1/latest?target=waveshare-amoled-1.8-v2&flavor=lite';
  assert.equal((await api(file, 'GET', undefined, false)).status, 404);
  for (const channel of ['stable', 'beta']) assert.equal((await api('/api/admin/ota/channels/lite/' + channel, 'PUT', { releaseId: id })).status, 400);
  assert.equal((await api('/api/admin/firmwares/fw/state', 'PUT', { releaseStatus: 'beta', otaReleaseId: id })).status, 200);
  assert.equal((await api(latest + '&channel=beta', 'GET', undefined, false)).status, 401);
  assert.equal((await api(latest + '&channel=beta')).status, 200);
  assert.deepEqual(await (await api(latest, 'GET', undefined, false)).json(), { noUpdate: true });
  assert.equal((await api(file, 'GET', undefined, false)).status, 404);
  assert.deepEqual(Buffer.from(await (await api(file)).arrayBuffer()), bytes);
  assert.equal((await api('/api/admin/ota/channels/lite/stable', 'PUT', { releaseId: id })).status, 400);
  assert.equal((await api('/api/admin/firmwares/fw/state', 'PUT', { releaseStatus: 'published', otaReleaseId: id })).status, 200);
  assert.equal((await api(latest, 'GET', undefined, false)).status, 200);
  assert.deepEqual(Buffer.from(await (await api(file, 'GET', undefined, false)).arrayBuffer()), bytes);
  assert.equal((await api('/api/admin/firmwares/fw/state', 'PUT', { releaseStatus: 'withdrawn' })).status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ota_channels').get().n, 0);
  assert.equal(store.getSetting(db, 'ota_high_lite_stable'), '100');
  assert.equal((await api(file, 'GET', undefined, false)).status, 404);
  assert.deepEqual(await (await api(latest, 'GET', undefined, false)).json(), { noUpdate: true });
});

test('联合正式发布备份失败还原固件状态、通道与最高 build', async t => {
  let fail = false;
  const { db, api } = await fixture(t, { backupNow: async () => { if (fail) throw Error('offline'); }, scheduleBackup() {} });
  store.updateFirmwareStatus(db, 'fw', 'beta');
  const { id } = await (await api('/api/admin/ota/releases', 'POST', { firmwareId: 'fw', envelope: signed() })).json();
  await api('/api/admin/ota/channels/lite/beta', 'PUT', { releaseId: id });
  fail = true;
  assert.equal((await api('/api/admin/firmwares/fw/state', 'PUT', { releaseStatus: 'published', otaReleaseId: id })).status, 400);
  assert.equal(store.getFirmware(db, 'fw').releaseStatus, 'beta');
  assert.equal(db.prepare("SELECT release_id FROM ota_channels WHERE channel='beta'").get().release_id, id);
  assert.equal(db.prepare("SELECT release_id FROM ota_channels WHERE channel='stable'").get(), undefined);
  assert.equal(store.getSetting(db, 'ota_high_lite_stable'), null);
  assert.equal(store.getSetting(db, 'ota_high_lite_beta'), '100');
});

test('OTA 检查原始分区表，地址元数据正确也不能发布不兼容布局', async t => {
  const { db, dir, api } = await fixture(t);
  const { parseUsbTable } = require('../src/firmware-layout');
  const entries = parseUsbTable(partitions).map(e => e.label === 'ota_1' ? { ...e, size: 0x200000 } : e);
  const incompatible = Buffer.from(table(entries));
  fs.writeFileSync(path.join(dir, 'firmware/fw/partitions.bin'), incompatible);
  const fw = store.getFirmware(db, 'fw');
  const files = fw.files.map(f => f.key === 'partitions' ? { ...f, sha256: crypto.createHash('sha256').update(incompatible).digest('hex') } : f);
  db.prepare('UPDATE firmwares SET files=? WHERE id=?').run(JSON.stringify(files), 'fw');
  const response = await api('/api/admin/ota/releases', 'POST', { firmwareId: 'fw', envelope: signed() });
  assert.equal(response.status, 400); assert.match((await response.json()).error, /OTA 分区表不兼容/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ota_releases').get().n, 0);
  // 历史数据库中已有的签名记录也必须在设置通道时重新核对表。
  db.prepare('INSERT INTO ota_releases VALUES (?,?,?,?,?,?,?)').run('old', 'fw', baseMeta.target, 'lite', 100, JSON.stringify(signed()), 1);
  assert.equal((await api('/api/admin/ota/channels/lite/stable', 'PUT', { releaseId: 'old' })).status, 400);
  // 状态机按 err.status 透传：布局冲突与 manifest 链路一致为 409，拒绝与回滚语义不变。
  const stateResponse = await api('/api/admin/firmwares/fw/state', 'PUT', { releaseStatus: 'beta', otaReleaseId: 'old' });
  assert.equal(stateResponse.status, 409); assert.match((await stateResponse.json()).error, /OTA 分区表不兼容/);
  assert.equal(store.getFirmware(db, 'fw').releaseStatus, 'published');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ota_channels').get().n, 0);
  // 即使旧数据库已经有指针，查询更新和直接下载也不能绕过布局检查。
  db.prepare('INSERT INTO ota_channels VALUES (?,?,?,?,?)').run(baseMeta.target, 'lite', 'stable', 'old', 1);
  assert.equal((await api('/api/ota/v1/latest?target=waveshare-amoled-1.8-v2&flavor=lite')).status, 409);
  assert.equal((await api('/api/ota/v1/releases/old/firmware.bin')).status, 409);
});
