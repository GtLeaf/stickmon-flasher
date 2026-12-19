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
  // 会话有效期与生产一致（12h），避免慢环境下用例执行超过会话寿命导致鉴权偶发失败
  db.prepare('INSERT INTO sessions VALUES (?,?,?)').run('session', 1, Date.now() + 12*3600*1000);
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
  const migrated = store.initDb(legacyPath);
  assert.equal(store.getFirmware(migrated, 'old').releaseStatus, 'published');
  migrated.exec('UPDATE firmwares SET downloads=42');
  const initial = store.migrateToV2(migrated,{defaultOffsets:{firmware:0x10000},simulatorDir:null});
  require('../src/installs').backfill(migrated);
  assert.equal(store.getGame(migrated,initial.gameId).legacyDownloads,42);
  migrated.close();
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

test('按作品跨设备累计，历史请求只迁移一次，成功上报幂等，撤回、删除与恢复保留累计值', async t => {
  const {db,dbPath,api,seed} = await fixture(t);
  const installs = require('../src/installs');
  store.insertDevice(db,{id:'d2',slug:'second',name:'另一设备',offsets:{firmware:0x10000}});
  store.upsertCombo(db,{gameId:'g',deviceId:'d2'});
  seed('one','published'); seed('two','published'); seed('private','beta');
  db.exec(`UPDATE firmwares SET downloads=10;
    UPDATE firmwares SET device_id='d2', downloads=3 WHERE id='two';
    UPDATE games SET legacy_downloads=NULL`);
  installs.backfill(db);
  const game = async () => (await (await api('/api/games')).json()).games[0];
  const request = async id => (await api('/api/firmwares/'+id+'/manifest.json')).headers.get('X-Install-Receipt');
  const report = (id,receipt) => api('/api/firmwares/'+id+'/installed',{method:'POST',body:{receipt}});
  const one = await request('one'), two = await request('two');
  assert.ok(one && two);
  assert.equal((await api('/api/firmwares/private/manifest.json',{admin:true})).headers.has('X-Install-Receipt'),false);
  assert.equal(installs.backfill(db),0);
  assert.equal((await game()).totalInstalls,13);
  assert.equal((await report('one',two)).status,400);
  assert.equal((await report('one',one.replace(/\.\d/,'.0'))).status,400);
  assert.equal((await report('one',installs.ticket(db,'one',crypto.randomUUID(),Date.now()-7200001))).status,400);
  assert.deepEqual(await (await report('one',one)).json(),{added:true,total:14});
  assert.deepEqual(await (await report('one',one)).json(),{added:false,total:14});
  assert.deepEqual(await (await report('two',two)).json(),{added:true,total:15});
  assert.equal(store.getFirmware(db,'one').installCount,1);
  const pending = await request('one');
  store.updateFirmwareStatus(db,'one','withdrawn');
  assert.equal((await report('one',pending)).status,400);
  store.deleteFirmware(db,'one');
  assert.equal((await game()).installCount,2);
  assert.equal((await game()).totalInstalls,15);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const dest = store.initDb(':memory:'); t.after(()=>dest.close());
  await restoreContentFromBackup(dest,{listBackups:async()=>[{key:'test'}],fetchBackup:async()=>fs.readFileSync(dbPath)});
  assert.equal(installs.backfill(dest),0);
  assert.equal(store.getGame(dest,'g').legacyDownloads,13);
  assert.equal(dest.prepare('SELECT count(*) AS n FROM firmware_installs').get().n,2);
  // 内容恢复时不导入原站点密钥。完整库重新打开则能继续使用原回执。
  assert.equal(installs.record(dest,'two',two),null);
  const reopened = store.initDb(dbPath); t.after(()=>reopened.close());
  assert.deepEqual(installs.record(reopened,'two',two),{added:false,total:15});
});

test('最新正式版按公开时间排序，提前上传的草稿后发布也排第一，编辑文案不置顶', async t => {
  const {db,api,seed} = await fixture(t);
  seed('new','draft'); seed('old','published');
  db.exec("UPDATE firmwares SET created_at=1 WHERE id='new'; UPDATE firmwares SET created_at=2,published_at=3 WHERE id='old'");
  store.updateFirmwareStatus(db,'new','published');
  store.updateFirmwareMeta(db,'old',{name:'更名',version:'99',notes:'新文案',releaseStatus:'published'});
  const combo = await (await api('/api/combos/stickmon/sticks3')).json();
  assert.deepEqual(combo.firmwares.map(f=>f.id),['new','old']);
  assert.equal(combo.firmwares[1].publishedAt,3);
  assert.ok(combo.firmwares[0].publishedAt>3);
  assert.equal((await (await api('/api/games')).json()).games[0].fallbackCover,'/api/firmwares/new/image');
});

test('作品与设备封面只选可见正式版，缺图时回退，停用组合后不再选用', async t => {
  const {db, api, seed} = await fixture(t);
  store.insertDevice(db, {id:'round', slug:'sdgoods', name:'谷仓', offsets:{firmware:0x20000}});
  store.upsertCombo(db, {gameId:'g', deviceId:'round'});
  for (const id of ['original','new','no-image']) seed(id,'published');
  for (const status of ['draft','beta','withdrawn']) seed(status,status);
  db.exec(`
    UPDATE games SET cover='game.webp' WHERE id='g';
    UPDATE firmwares SET published_at=1000;
    UPDATE firmwares SET published_at=NULL, created_at=1 WHERE id='original';
    UPDATE firmwares SET device_id='round', published_at=2 WHERE id='new';
    UPDATE firmwares SET image=NULL, published_at=3 WHERE id='no-image';
  `);
  const catalog = async () => (await (await api('/api/games')).json()).games[0];
  const game = await catalog();
  assert.equal(game.coverUrl, '/api/games/g/cover');
  assert.equal(game.fallbackCover, '/api/firmwares/new/image');
  const stick = game.combos.find(c=>c.device.slug==='sticks3');
  assert.equal(stick.firmwareCount, 2);
  assert.equal(stick.fallbackCover, '/api/firmwares/original/image');
  assert.equal(game.combos.find(c=>c.device.slug==='sdgoods').fallbackCover, game.fallbackCover);
  store.updateCombo(db,'g','round',{sort:0,enabled:false});
  assert.equal((await catalog()).fallbackCover, stick.fallbackCover);
  db.exec("UPDATE firmwares SET image='' WHERE id='original'");
  const noImage = await catalog();
  assert.equal(noImage.fallbackCover, null);
  assert.equal(noImage.combos[0].fallbackCover, null);
  assert.equal(noImage.coverUrl, game.coverUrl);
});

function uploadBuild(api, bytes, fields = {}) {
  const body = new FormData();
  for (const [key,value] of Object.entries({gameId:'g', deviceId:'d', version:'0.1.7', name:'build', ...fields})) {
    body.set(key, value);
  }
  body.set('firmware', new Blob([bytes]), 'app.bin');
  return api('/api/admin/firmwares', {admin:true, method:'POST', raw:true, body});
}

test('构建指纹忽略打包顺序和路径，区分镜像、地址、双槽及存档预检', () => {
  const {artifactSha256} = require('../src/firmware-artifact');
  const files = ['firmware','partitions','littlefs','preflight'].map((key,i) => ({
    key, file:key+'.bin', offset:i===3 ? null : 4096*i, size:100, sha256:String(i).repeat(64)
  }));
  files[1].usbManifest = {schema:2, saveVersion:42, saveSchema:1,
    files:files.slice(0,3).map(f=>({name:f.file,sha256:f.sha256,size:f.size,
      targets:f.key==='firmware'?['ota_0','ota_1']:[f.key]})),
    preflight:{name:files[3].file,sha256:files[3].sha256,size:100}};
  const digest = artifactSha256(files);
  assert.match(digest,/^[a-f0-9]{64}$/);
  const renamed = structuredClone(files);
  renamed[0].file = renamed[1].usbManifest.files[0].name = 'renamed.bin';
  renamed[0].storageKey = 'other';
  renamed[1].usbManifest.files.reverse();
  assert.equal(artifactSha256(renamed.reverse()),digest);
  for (const change of [
    f=>f[0].offset++, f=>f[1].usbManifest.files[0].targets.pop(), f=>f[1].usbManifest.saveVersion++,
    f=>f[3].sha256=f[1].usbManifest.preflight.sha256='f'.repeat(64),
    f=>f[2].sha256=f[1].usbManifest.files[2].sha256='e'.repeat(64),
  ]) {
    const copy=structuredClone(files); change(copy);
    assert.ok(artifactSha256(copy)); assert.notEqual(artifactSha256(copy),digest);
  }
  delete files[0].sha256;
  assert.equal(artifactSha256(files),null);
});

test('构建指纹补齐旧库，历史重复记录保留，跨设备不合并', async t => {
  const {db,dbPath,api,seed}=await fixture(t);
  seed('a','withdrawn'); seed('b','beta');
  db.exec('DROP INDEX idx_firmware_artifact; ALTER TABLE firmwares DROP COLUMN artifact_sha256');
  const upgraded=store.initDb(dbPath);
  upgraded.close();
  const rows=store.listFirmwares(db);
  assert.equal(rows.length,2);
  assert.ok(rows[0].artifactSha256);
  assert.equal(rows[0].artifactSha256, rows[1].artifactSha256);
  assert.equal(store.findArtifact(db,'g','d',rows[0].artifactSha256).id,'b');
  store.insertDevice(db,{id:'other',slug:'other',name:'Other',offsets:{firmware:0x10000}});
  store.upsertCombo(db,{gameId:'g',deviceId:'other'});
  const copy=await (await uploadBuild(api, Buffer.from([1,2,3,4]),{deviceId:'other'})).json();
  assert.equal(copy.artifactSha256,rows[0].artifactSha256);
  assert.equal(copy.reused,false);
});

test('构建指纹相同沿用内测，不同才撤回旧包和邀请，公开后锁定版本号', async t => {
  const {db,api}=await fixture(t);
  const admin='/api/admin/firmwares/';
  const put=(path,body)=>api(admin+path,{admin:true,method:'PUT',body});
  const state=(id,releaseStatus)=>put(id+'/state',{releaseStatus});
  const first=await (await uploadBuild(api,'old')).json();
  assert.equal(first.releaseStatus,'draft');
  assert.equal((await state(first.id,'beta')).status,200);
  const link=await (await api(admin+first.id+'/test-links',{admin:true,method:'POST'})).json();
  const preview='/api/firmwares/'+first.id+'/preview?token='+link.token;
  assert.equal((await (await api(preview)).json()).firmware.artifactSha256,first.artifactSha256.slice(0,8));
  const same=await (await uploadBuild(api,'old',{version:'0.1.8',notes:'ignored'})).json();
  assert.equal(same.id,first.id); assert.equal(same.reused,true);
  assert.equal(store.getFirmware(db,first.id).notes,'');
  assert.equal((await api(preview)).status,200);
  assert.equal((await uploadBuild(api,'stale',{replaceBetaId:''})).status,409);
  assert.equal((await api(preview)).status,200);
  const next=await (await uploadBuild(api,'next',{replaceBetaId:first.id})).json();
  assert.equal(next.releaseStatus,'beta');
  assert.notEqual(next.artifactSha256,first.artifactSha256);
  assert.equal(store.getFirmware(db,first.id).releaseStatus,'withdrawn');
  assert.ok(store.listFirmwareTestLinks(db,first.id)[0].revokedAt);
  assert.equal((await api(preview)).status,404);
  assert.equal((await (await uploadBuild(api,'old')).json()).releaseStatus,'withdrawn');
  assert.equal(store.listFirmwares(db).length,2);
  assert.equal((await state(next.id,'published')).status,200);
  assert.equal((await (await api('/api/firmwares')).json()).firmwares[0].artifactSha256,undefined);
  assert.equal((await put(next.id,{notes:'edited'})).status,200);
  assert.equal((await put(next.id,{version:'0.1.8'})).status,409);
  assert.equal((await state(next.id,'withdrawn')).status,200);
  assert.equal((await uploadBuild(api,'new')).status,409);
  assert.equal((await state(first.id,'beta')).status,409);
  assert.equal((await api(admin+next.id,{admin:true,method:'DELETE'})).status,409);
  await uploadBuild(api,'future',{version:'9.9.9'});
  assert.equal(store.suggestNextVersion(db,'g','d'),'0.1.8');
});

test('构建指纹切换备份失败时原内测、邀请和 OTA 均保留，新包仅为草稿', async t => {
  let fail=true;
  const {db,api,seed}=await fixture(t,{scheduleBackup(){},uploadFirmwareBin:async id=>id,
    backupNow:async()=>{ if (fail) throw Error('offline'); }});
  seed('original','beta');
  db.exec(`INSERT INTO ota_releases VALUES ('rel','original','target','lite',1,'{}',0);
    INSERT INTO ota_channels VALUES ('target','lite','beta','rel',0)`);
  store.insertFirmwareTestLink(db,{id:'link',firmwareId:'original',tokenHash:'token',createdAt:1,expiresAt:Date.now()+60000});
  const result=await (await uploadBuild(api,'new',{version:'1'})).json();
  assert.match(result.warning,/原内测/);
  assert.equal(store.getFirmware(db,result.id).releaseStatus,'draft');
  assert.equal(store.getFirmware(db,'original').releaseStatus,'beta');
  assert.equal(store.listFirmwareTestLinks(db,'original')[0].revokedAt,null);
  assert.equal(db.prepare('SELECT release_id FROM ota_channels').get().release_id,'rel');
  fail=false;
  const retry=await api('/api/admin/firmwares/'+result.id+'/state',{admin:true,method:'PUT',body:{releaseStatus:'beta'}});
  assert.equal(retry.status,200);
  assert.equal(store.getFirmware(db,'original').releaseStatus,'withdrawn');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM ota_channels').get().n,0);
  assert.ok(store.listFirmwareTestLinks(db,'original')[0].revokedAt);
});

test('构建指纹并发上传只保留先完成的内测，迟到的同包复用、不同包拒绝并清理', async t => {
  let arrivals=0;
  const waiting=Promise.withResolvers(), resume=Promise.withResolvers(), removed=[];
  const {api,seed,db}=await fixture(t,{
    scheduleBackup(){}, backupNow:async()=>{},
    async uploadFirmwareBin(id) {
      if (++arrivals <= 2) {
        if (arrivals === 2) waiting.resolve();
        await resume.promise;
      }
      return id;
    },
    async deleteFirmwareFiles(keys) { removed.push(...keys); },
  });
  seed('original','beta');
  const upload=bytes=>uploadBuild(api,bytes,{version:'1',replaceBetaId:'original'});
  const duplicate=upload('next'), stale=upload('stale');
  await waiting.promise;
  const next=await (await upload('next')).json();
  resume.resolve();
  const reused=await (await duplicate).json();
  assert.equal(reused.id,next.id);
  assert.equal(reused.reused,true);
  assert.equal((await stale).status,409);
  assert.equal(removed.length,2);
  assert.ok(!removed.includes(next.id));
  assert.equal(store.listFirmwares(db).length,2);
  assert.equal(store.getFirmware(db,next.id).releaseStatus,'beta');
  const status=await api('/api/admin/firmwares/original/state',{admin:true,method:'PUT',body:{releaseStatus:'beta',replaceBetaId:''}});
  assert.equal(status.status,409);
});

test('构建指纹内测可持续使用下一个版本号，正式版回退后跳过用过的版本', async t => {
  const {db,api}=await fixture(t);
  const activate=async (version,releaseStatus)=>{
    const {id}=await (await uploadBuild(api,version,{version})).json();
    const res=await api('/api/admin/firmwares/'+id+'/state',{admin:true,method:'PUT',body:{releaseStatus}});
    assert.equal(res.status,200);
    return id;
  };
  await activate('0.1.6','published');
  const beta=await activate('0.1.7','beta');
  assert.equal(store.suggestNextVersion(db,'g','d'),'0.1.7');
  store.updateFirmwareStatus(db,beta,'published');
  await activate('0.1.5','published');
  assert.equal(store.suggestNextVersion(db,'g','d'),'0.1.8');
});
