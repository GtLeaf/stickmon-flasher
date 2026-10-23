'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const express = require('express');
const store = require('../src/db');
const { registerRoutes } = require('../src/routes');
const { registerOtaRoutes } = require('../src/ota');
const { requireAdmin } = require('../src/auth');
const { restoreContentFromBackup } = require('../src/restore');

async function fixture(t, storage) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stickmon-releases-'));
  const dbPath = path.join(dir, 'test.db'), db = store.initDb(dbPath);
  for (const name of ['firmware', 'tmp', 'images', 'slides', 'ads']) fs.mkdirSync(path.join(dir, name));
  store.insertGame(db, { id: 'g', slug: 'stickmon', name: 'StickMon' });
  store.insertDevice(db, { id: 'd', slug: 'sticks3', name: 'StickS3', offsets: { firmware: 0x10000 } });
  store.upsertCombo(db, { gameId: 'g', deviceId: 'd' });
  db.prepare('INSERT INTO sessions VALUES (?,?,?)').run('session', 1, Date.now() + 60000);
  function seed(id, releaseStatus) {
    const bytes = Buffer.from([1, 2, 3, 4]);
    fs.mkdirSync(path.join(dir, 'firmware', id));
    fs.writeFileSync(path.join(dir, 'firmware', id, 'firmware.bin'), bytes);
    fs.writeFileSync(path.join(dir, 'images', id + '.png'), bytes);
    store.insertFirmware(db, { id, name: id, version: '1', notes: '', image: id + '.png', gameId: 'g', deviceId: 'd', releaseStatus,
      files: [{ key: 'firmware', file: 'firmware.bin', offset: 0x10000, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), storageKey: 'test/' + id }],
      createdAt: Date.now(), updatedAt: Date.now() });
  }
  const app = express(); app.use(express.json());
  const pass = (_req, _res, next) => next();
  const ctx = { db, dbPath, dataDir: dir, storage };
  const guards = { apiLimiter: pass, downloadLimiter: pass, heavyGuard: pass, requireAdmin: requireAdmin(ctx) };
  registerRoutes(app, ctx, guards); registerOtaRoutes(app, ctx, guards);
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { await new Promise(resolve => server.close(resolve)); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  async function api(url, { admin = false, method = 'GET', body, raw = false } = {}) {
    return fetch(base + url, { method, redirect: 'manual', headers: {
      ...(admin ? { Cookie: 'stickmon_admin=session', 'X-Requested-With': 'fetch' } : {}),
      ...(!raw && body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    }, body: body === undefined ? undefined : raw ? body : JSON.stringify(body) });
  }
  return { db, dbPath, dir, api, seed };
}

test('公开列表、组合计数与文件入口隔离，管理员仍能自测所有状态', async t => {
  const { db, api, seed } = await fixture(t);
  for (const status of ['draft', 'beta', 'published', 'withdrawn']) seed(status, status);
  assert.deepEqual((await (await api('/api/firmwares')).json()).firmwares.map(f => f.id), ['published']);
  const combo = await (await api('/api/combos/stickmon/sticks3')).json();
  assert.deepEqual(combo.firmwares.map(f => f.id), ['published']);
  assert.equal((await (await api('/api/games')).json()).games[0].combos[0].firmwareCount, 1);
  for (const status of ['draft', 'beta', 'withdrawn']) {
    for (const suffix of ['/manifest.json', '/image', '/preview']) assert.equal((await api('/api/firmwares/' + status + suffix)).status, 404);
    assert.equal((await api('/files/' + status + '/firmware.bin')).status, 404);
    assert.equal(store.getFirmware(db, status).downloads, 0);
    assert.equal((await api('/api/firmwares/' + status + '/manifest.json', { admin: true })).status, 200);
    assert.equal((await api('/files/' + status + '/firmware.bin', { admin: true })).status, 200);
  }
  assert.equal((await api('/api/admin/firmwares')).status, 401);
  const admin = await (await api('/api/admin/firmwares', { admin: true })).json();
  assert.equal(admin.firmwares.length, 4);
  assert.ok(admin.firmwares.every(f => f.files && f.testResult === 'none' && Array.isArray(f.testLinks)));
});

test('新上传默认草稿，不能通过上传直接公开，内测空组合不出公开首页', async t => {
  const { db, api } = await fixture(t);
  const form = new FormData();
  for (const [k, v] of Object.entries({ gameId: 'g', deviceId: 'd', name: 'New', version: '2' })) form.set(k, v);
  form.set('firmware', new Blob([new Uint8Array([1, 2, 3])]), 'firmware.bin');
  const result = await api('/api/admin/firmwares', { admin: true, method: 'POST', body: form, raw: true });
  assert.equal(result.status, 200);
  assert.equal(store.getFirmware(db, (await result.json()).id).releaseStatus, 'draft');
  assert.deepEqual((await (await api('/api/games')).json()).games, []);
  form.set('releaseStatus', 'published');
  assert.equal((await api('/api/admin/firmwares', { admin: true, method: 'POST', body: form, raw: true })).status, 400);
});

test('内测链接仅授权同一 beta 版本，过期/撤销/撤回立即失效且明文不入库', async t => {
  const { db, api, seed } = await fixture(t); seed('beta', 'beta'); seed('other', 'beta'); seed('draft', 'draft');
  assert.equal((await api('/api/admin/firmwares/draft/test-links', { admin: true, method: 'POST' })).status, 409);
  const link = await (await api('/api/admin/firmwares/beta/test-links', { admin: true, method: 'POST', body: { expiresInDays: 1 } })).json();
  assert.match(link.path, /^\/\?preview=beta#token=/);
  const row = db.prepare('SELECT * FROM firmware_test_links').get();
  assert.equal(row.token_hash, crypto.createHash('sha256').update(link.token).digest('hex'));
  assert.ok(!JSON.stringify(row).includes(link.token));
  const url = `/api/firmwares/beta/preview?token=${link.token}`;
  const preview = await (await api(url)).json(); assert.equal(preview.firmware.id, 'beta');
  const manifest = await (await api(preview.firmware.manifestUrl)).json();
  assert.ok(manifest.builds[0].parts[0].path.includes('?token='));
  assert.equal((await api(manifest.builds[0].parts[0].path)).status, 200);
  assert.equal((await api(`/api/firmwares/other/preview?token=${link.token}`)).status, 404);
  assert.equal((await api('/api/firmwares/beta/preview?token=' + 'a'.repeat(43))).status, 404);
  const listed = await (await api('/api/admin/firmwares/beta/test-links', { admin: true })).json();
  assert.ok(!JSON.stringify(listed).includes(link.token)); assert.ok(!JSON.stringify(listed).includes(row.token_hash));
  db.prepare('UPDATE firmware_test_links SET expires_at=? WHERE id=?').run(Date.now() - 1, link.id);
  assert.equal((await api(url)).status, 404);
  db.prepare('UPDATE firmware_test_links SET expires_at=? WHERE id=?').run(Date.now() + 60000, link.id);
  assert.equal((await api(url)).status, 200);
  assert.equal((await api('/api/admin/firmwares/beta/test-links/' + link.id, { admin: true, method: 'DELETE' })).status, 200);
  assert.equal((await api(url)).status, 404);
  const nextLink = await (await api('/api/admin/firmwares/beta/test-links', { admin: true, method: 'POST' })).json();
  for (const releaseStatus of ['withdrawn', 'draft', 'beta']) {
    assert.equal((await api('/api/admin/firmwares/beta/state', { admin: true, method: 'PUT', body: { releaseStatus } })).status, 200);
  }
  assert.ok(db.prepare('SELECT revoked_at FROM firmware_test_links WHERE id=?').get(nextLink.id).revoked_at);
  assert.equal((await api(`/api/firmwares/beta/preview?token=${nextLink.token}`)).status, 404);
});

test('非公开对象存储 manifest 先经过本站鉴权，拒绝请求不生成签名', async t => {
  let signatures = 0;
  const { api, seed } = await fixture(t, { scheduleBackup() {}, getFirmwareBinUrl: async () => { signatures++; return 'https://objects.example.test/firmware'; } });
  seed('beta', 'beta');
  assert.equal((await api('/api/firmwares/beta/manifest.json')).status, 404); assert.equal(signatures, 0);
  const link = await (await api('/api/admin/firmwares/beta/test-links', { admin: true, method: 'POST' })).json();
  const manifest = await (await api(`/api/firmwares/beta/manifest.json?token=${link.token}`)).json();
  assert.equal(signatures, 0);
  const file = manifest.builds[0].parts[0].path;
  assert.equal((await api(file)).status, 302); assert.equal(signatures, 1);
  await api('/api/admin/firmwares/beta/test-links/' + link.id, { admin: true, method: 'DELETE' });
  assert.equal((await api(file)).status, 404); assert.equal(signatures, 1);
});

test('发布状态与测试备注可保存，正式公开后撤回，备份失败会还原状态', async t => {
  let fail = false;
  const { db, api, seed } = await fixture(t, { scheduleBackup() {}, backupNow: async () => { if (fail) throw Error('offline'); } });
  seed('fw', 'draft');
  const state = releaseStatus => api('/api/admin/firmwares/fw/state', { admin: true, method: 'PUT', body: { releaseStatus } });
  assert.equal((await state('beta')).status, 200);
  const link = await (await api('/api/admin/firmwares/fw/test-links', { admin: true, method: 'POST' })).json();
  assert.equal((await api('/api/admin/firmwares/fw/test-result', { admin: true, method: 'PUT', body: { result: 'pass', notes: '真机通过' } })).status, 200);
  assert.equal(store.getFirmware(db, 'fw').testResult, 'pass');
  assert.equal((await state('published')).status, 200);
  assert.equal((await (await api('/api/firmwares')).json()).firmwares.length, 1);
  fail = true;
  assert.equal((await state('withdrawn')).status, 400);
  assert.equal(store.getFirmware(db, 'fw').releaseStatus, 'published');
  assert.equal(db.prepare('SELECT revoked_at FROM firmware_test_links WHERE id=?').get(link.id).revoked_at, null);
  fail = false;
  assert.equal((await state('withdrawn')).status, 200);
  assert.ok(db.prepare('SELECT revoked_at FROM firmware_test_links WHERE id=?').get(link.id).revoked_at);
  assert.equal((await api('/api/firmwares/fw/manifest.json')).status, 404);
});

test('旧数据库迁移保持现有固件正式，内容恢复保留内测状态、备注和令牌哈希', async t => {
  const legacyPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'stickmon-legacy-')), 'legacy.db');
  const legacy = new DatabaseSync(legacyPath);
  legacy.exec(`CREATE TABLE firmwares (id TEXT PRIMARY KEY, name TEXT NOT NULL, version TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', image TEXT,
    files TEXT NOT NULL, chip TEXT NOT NULL DEFAULT 'ESP32-S3', downloads INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    INSERT INTO firmwares VALUES ('old','old','1','',NULL,'[]','ESP32-S3',0,1,1)`); legacy.close();
  const migrated = store.initDb(legacyPath); assert.equal(store.getFirmware(migrated, 'old').releaseStatus, 'published'); migrated.close();
  fs.rmSync(path.dirname(legacyPath), { recursive: true, force: true });
  const { db, dbPath, api, seed } = await fixture(t); seed('fw', 'beta');
  await api('/api/admin/firmwares/fw/test-result', { admin: true, method: 'PUT', body: { result: 'pass', notes: '保留备注' } });
  const link = await (await api('/api/admin/firmwares/fw/test-links', { admin: true, method: 'POST' })).json();
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); const bytes = fs.readFileSync(dbPath);
  const dest = store.initDb(':memory:'); t.after(() => dest.close());
  const restored = await restoreContentFromBackup(dest, { listBackups: async () => [{ key: 'test' }], fetchBackup: async () => bytes });
  assert.equal(restored.restored.firmwares, 1);
  assert.equal(store.getFirmware(dest, 'fw').releaseStatus, 'beta'); assert.equal(store.getFirmware(dest, 'fw').testNotes, '保留备注');
  assert.equal(dest.prepare('SELECT token_hash FROM firmware_test_links WHERE id=?').get(link.id).token_hash,
    crypto.createHash('sha256').update(link.token).digest('hex'));
});

test('发布备份等待期间阻止并行管理写入，也不暴露临时公开状态', async t => {
  let started, finish;
  const saving = new Promise(resolve => { started = resolve; });
  const held = new Promise(resolve => { finish = resolve; });
  const { api, seed } = await fixture(t, { scheduleBackup() {}, backupNow: async () => { started(); await held; } });
  seed('fw', 'draft');
  const publish = api('/api/admin/firmwares/fw/state', { admin: true, method: 'PUT', body: { releaseStatus: 'published' } });
  await saving;
  try {
    assert.equal((await api('/api/firmwares')).status, 503);
    assert.equal((await api('/api/admin/firmwares/fw/test-result', { admin: true, method: 'PUT', body: { result: 'fail' } })).status, 409);
    assert.equal((await api('/api/admin/firmwares/fw', { admin: true, method: 'DELETE' })).status, 409);
    assert.equal((await api('/api/admin/firmwares/fw/test-links', { admin: true, method: 'POST' })).status, 409);
  } finally { finish(); }
  assert.equal((await publish).status, 200);
  assert.equal((await api('/api/firmwares')).status, 200);
});

test('发布开始前已进入对象上传的请求，最终落库前仍受锁保护并清理孤儿文件', async t => {
  let enteredUpload, finishUpload, enteredBackup, finishBackup, cleaned = 0;
  const uploading = new Promise(resolve => { enteredUpload = resolve; });
  const uploadHeld = new Promise(resolve => { finishUpload = resolve; });
  const saving = new Promise(resolve => { enteredBackup = resolve; });
  const backupHeld = new Promise(resolve => { finishBackup = resolve; });
  const { db, api, seed } = await fixture(t, {
    scheduleBackup() {}, backupNow: async () => { enteredBackup(); await backupHeld; },
    uploadFirmwareBin: async () => { enteredUpload(); await uploadHeld; return 'test/new'; },
    deleteFirmwareFiles: async keys => { cleaned += keys.length; },
  });
  seed('fw', 'draft');
  const form = new FormData();
  for (const [k, v] of Object.entries({ gameId: 'g', deviceId: 'd', name: 'New', version: '2' })) form.set(k, v);
  form.set('firmware', new Blob([new Uint8Array([1, 2, 3])]), 'firmware.bin');
  const upload = api('/api/admin/firmwares', { admin: true, method: 'POST', body: form, raw: true });
  await uploading;
  const publish = api('/api/admin/firmwares/fw/state', { admin: true, method: 'PUT', body: { releaseStatus: 'published' } });
  await saving;
  finishUpload();
  try {
    assert.equal((await upload).status, 409);
    assert.equal(cleaned, 1); assert.equal(store.listFirmwares(db).length, 1);
  } finally { finishBackup(); }
  assert.equal((await publish).status, 200);
});
