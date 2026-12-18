'use strict';
/** 玩家账号接口、凭据隔离、并发重置和后台内容导出。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const express = require('express');
const { initDb } = require('../src/db');
const { registerRoutes } = require('../src/routes');

const pass = (req, res, next) => next();
const credentials = { username: 'Leaf_01', password: 'test-cabin-password' };
const signup = { ...credentials, confirmPassword: credentials.password };
async function fixture(t) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'player-test-'));
  mkdirSync(path.join(dataDir, 'tmp'));
  const dbPath = path.join(dataDir, 'flasher.db');
  const db = initDb(dbPath);
  const app = express();
  app.use(express.json());
  let backups = 0;
  const storage = { scheduleBackup: () => backups++ };
  registerRoutes(app, { db, dbPath, dataDir, storage },
    { apiLimiter: pass, heavyGuard: pass, requireAdmin: pass, downloadLimiter: pass });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + server.address().port + '/api/';
  async function call(action, body, cookie = '', header = 'fetch') {
    const response = await fetch(base + 'account/' + action, {
      headers: { cookie, 'X-Requested-With': header, 'Content-Type': 'application/json' },
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    });
    const raw = response.headers.get('set-cookie') || '';
    return { status: response.status, data: await response.json(), raw, cookie: raw.split(';')[0] };
  }
  const me = async cookie => (await call('me', undefined, cookie)).data;
  return { db, dataDir, base, call, me, backups: () => backups };
}

test('注册需两次输入相同密码，登录名不区分大小写，令牌与恢复码不以明文入库', async t => {
  const { call, db, backups, me } = await fixture(t);
  assert.equal((await call('register', signup, '', '')).status, 403);
  for (const data of [credentials, { ...signup, confirmPassword: 'mismatch' }, { ...signup, username: 'a!' },
    { ...signup, password: '123', confirmPassword: '123' }]) {
    assert.equal((await call('register', data)).status, 400);
  }
  assert.equal(backups(), 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM player_accounts').get().n, 0);
  const first = await call('register', signup);
  assert.equal(first.status, 201);
  assert.match(first.raw, /HttpOnly/);
  assert.match(first.raw, /SameSite=Strict/);
  assert.match(first.raw, /Path=\/api\/account/);
  assert.equal(backups(), 1);
  assert.equal((await call('register', { ...signup, username: 'LEAF_01' })).status, 409);
  const account = db.prepare('SELECT * FROM player_accounts').get();
  assert.match(account.password_hash, /^scrypt-v1:/);
  assert.ok(!JSON.stringify(account).includes(credentials.password));
  assert.notEqual(account.recovery_hash, first.data.recoveryCode);
  assert.notEqual(db.prepare('SELECT token_hash FROM player_sessions').get().token_hash, first.cookie.split('=')[1]);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM sessions').get().n, 0);
  assert.equal((await me('stickmon_admin=' + first.cookie.split('=')[1])).user, null);
  assert.equal((await call('login', { ...credentials, password: 'invalid password' })).status, 401);
  assert.deepEqual((await call('entry', undefined, first.cookie)).data, { user: { avatar: 0 } });
  assert.deepEqual((await me(first.cookie)).user, { username: 'Leaf_01', nickname: 'Leaf_01', avatar: 0 });
});

test('注册、登录和找回密码统一限制用户名为 6–20 位', async t => {
  const { call } = await fixture(t);
  for (const length of [5, 21]) {
    const data = { ...signup, username: 'a'.repeat(length) };
    for (const action of ['register', 'login', 'reset']) {
      const result = await call(action, { ...data, recoveryCode: 'test' });
      assert.equal(result.status, 400);
      assert.match(result.data.error, /用户名为 6–20 位/);
    }
  }
  for (const length of [6, 20]) {
    const data = { ...signup, username: 'a'.repeat(length) };
    const result = await call('register', data);
    assert.equal(result.status, 201);
    assert.equal((await call('login', data)).status, 200);
    assert.equal((await call('reset', { ...data, recoveryCode: result.data.recoveryCode })).status, 200);
  }
});

test('资料校验与多设备退出只影响本人，密码修改后其他会话失效', async t => {
  const { call, db, me } = await fixture(t);
  const first = (await call('register', signup)).cookie;
  const other = (await call('register', { ...signup, username: 'OtherUser' })).cookie;
  const second = (await call('login', credentials)).cookie;
  const edit = { avatar: 4, nickname: '阿叶' };
  assert.equal((await call('profile', edit)).status, 401);
  assert.equal((await call('profile', { ...edit, avatar: 5 }, first)).status, 400);
  assert.equal((await call('profile', edit, first)).status, 200);
  const info = await me(second);
  assert.equal(info.user.nickname, '阿叶');
  assert.equal(info.sessions.length, 2);
  const id = info.sessions.find(s => s.current).id;
  await call('revoke', { id }, other);
  assert.ok((await me(second)).user);
  await call('revoke', { id }, first);
  assert.equal((await me(second)).user, null);
  const third = (await call('login', credentials)).cookie;
  const next = { currentPassword: credentials.password, password: 'next-password', confirmPassword: 'next-password' };
  assert.equal((await call('password', { ...next, currentPassword: 'incorrect' }, first)).status, 400);
  assert.equal((await call('password', next, first)).status, 200);
  assert.equal((await me(third)).user, null);
  assert.ok((await me(first)).user);
  assert.equal((await call('login', credentials)).status, 401);
  await call('logout', {}, first);
  assert.equal((await me(first)).user, null);
  db.exec('UPDATE player_sessions SET expires_at=1');
  assert.equal((await me(other)).user, null);
});

test('重新生成需验证口令，恢复码并发使用只有一次成功，重置退出所有设备', async t => {
  const { call, me } = await fixture(t);
  const first = await call('register', signup);
  const second = await call('login', credentials);
  assert.equal((await call('recovery', {}, first.cookie)).status, 400);
  const reset = { ...credentials, password: 'new-password', confirmPassword: 'new-password' };
  const fresh = await call('recovery', { currentPassword: credentials.password }, first.cookie);
  assert.equal((await call('reset', { ...reset, recoveryCode: first.data.recoveryCode })).status, 400);
  const data = { ...reset, recoveryCode: fresh.data.recoveryCode.toLowerCase() };
  const results = await Promise.all([call('reset', data), call('reset', data)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 400]);
  assert.notEqual(results.find(r => r.status === 200).data.recoveryCode, fresh.data.recoveryCode);
  assert.equal((await me(first.cookie)).user, null);
  assert.equal((await me(second.cookie)).user, null);
  assert.equal((await call('login', reset)).status, 200);
});

test('后台内容快照不携带玩家和登录信息，不改变在线数据库', async t => {
  const { call, db, dataDir, base, me } = await fixture(t);
  const first = await call('register', signup);
  db.exec("INSERT INTO settings VALUES ('admin_hash','private-hash'), ('keep','preserved')");
  const response = await fetch(base + 'admin/db-export');
  assert.equal(response.status, 200);
  const file = path.join(dataDir, 'download.db');
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.ok(!bytes.includes(Buffer.from(credentials.username)));
  writeFileSync(file, bytes);
  const snapshot = new DatabaseSync(file);
  try {
    assert.equal(snapshot.prepare('SELECT COUNT(*) n FROM player_accounts').get().n, 0);
    assert.equal(snapshot.prepare('SELECT COUNT(*) n FROM player_sessions').get().n, 0);
    assert.equal(snapshot.prepare("SELECT value FROM settings WHERE key='admin_hash'").get(), undefined);
    assert.equal(snapshot.prepare("SELECT value FROM settings WHERE key='keep'").get().value, 'preserved');
  } finally { snapshot.close(); }
  assert.ok((await me(first.cookie)).user);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='admin_hash'").get().value, 'private-hash');
});

test('重复错误注册会触发账号独立限流', async t => {
  const { call } = await fixture(t);
  for (let i = 0; i < 15; i++) assert.equal((await call('register', {})).status, 400);
  assert.equal((await call('register', {})).status, 429);
});

function handheld(base, key) {
  return async (action, body = {}) => {
    const response = await fetch(base + 'device/' + action, {
      method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
}

test('游戏设备扫码和配对码均需掌机确认，凭据隔离，双方可解绑', async t => {
  const { db, base, call } = await fixture(t);
  const { cookie } = await call('register', signup);
  const other = (await call('register', { ...signup, username: 'Another' })).cookie;
  const web = (action, data, who = cookie) => call('devices' + action, data, who);
  const devices = [];
  for (const [model, key, scan] of [['sdgoods', 'a'.repeat(64), false], ['waveshare-v2', 'b'.repeat(64), true]]) {
    const device = handheld(base, key);
    const { id, code, ttl } = (await device('start', { model })).data;
    assert.match(id, /^[a-f0-9]{16}$/);
    assert.match(code, /^\d{6}$/);
    assert.equal(ttl, 180);
    assert.equal((await web('/lookup', { code }, '')).status, 401);
    assert.equal((await web('/lookup', { code, id: 'invalid' })).status, 400);
    const item = (await web('/lookup', scan ? { id, code } : { code })).data;
    assert.equal(item.model, model);
    assert.equal(item.id, id);
    const request = { id, username: credentials.username };
    assert.equal((await device('confirm', request)).status, 409);
    assert.equal((await web('/claim', { ...request, code })).status, 200);
    assert.equal((await web('/claim', { ...request, username: 'Another', code }, other)).status, 400);
    assert.equal((await web('/result', { id })).data.state, 'claimed');
    assert.deepEqual((await device('poll', { id })).data, { state: 'claimed', username: request.username });
    assert.equal((await handheld(base, 'c'.repeat(64))('confirm', request)).data.state, 'expired');
    assert.equal((await device('confirm', { ...request, username: 'Another' })).status, 409);
    assert.equal((await web('')).data.devices.length, devices.length);
    assert.equal((await device('confirm', request)).data.state, 'bound');
    assert.equal((await device('confirm', request)).data.state, 'bound');
    assert.equal((await device('start', { model })).status, 409);
    assert.equal((await device('status')).data.username, request.username);
    assert.equal((await web('/result', { id })).data.state, 'bound');
    assert.equal((await web('/lookup', { id, code })).status, 400);
    assert.equal((await web('/unlink', { id }, other)).status, 404);
    assert.equal((await web('/rename', { id, name: '我的' + model })).status, 200);
    assert.notEqual(db.prepare('SELECT token_hash FROM player_devices WHERE id=?').get(id).token_hash, key);
    devices.push({ id, device });
  }
  const list = (await web('')).data.devices;
  assert.equal(list.length, 2);
  assert.ok(list.every(d => d.name === '我的' + d.model && !('token_hash' in d)));
  assert.equal((await web('', undefined, other)).data.devices.length, 0);
  assert.equal((await web('/unlink', { id: devices[0].id })).status, 200);
  assert.equal((await devices[0].device('status')).data.state, 'unbound');
  assert.equal((await devices[1].device('unlink')).data.state, 'unbound');
  assert.equal((await web('')).data.devices.length, 0);
});

test('游戏设备配对在取消、超时后不能再确认', async t => {
  const { base, call } = await fixture(t);
  const { cookie } = await call('register', signup);
  const device = handheld(base, 'd'.repeat(64));
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  assert.equal((await handheld(base, 'invalid')('status')).status, 401);
  assert.equal((await device('start', { model: 'unknown' })).status, 400);
  for (const mode of ['website', 'device', 'timeout']) {
    const { id, code } = (await device('start', { model: 'sdgoods' })).data;
    const request = { id, username: credentials.username };
    assert.equal((await call('devices/claim', { ...request, code }, cookie)).status, 200);
    if (mode === 'website') await call('devices/cancel', { id }, cookie);
    if (mode === 'device') await device('cancel', { id });
    if (mode === 'timeout') t.mock.timers.tick(180001);
    assert.equal((await device('confirm', request)).data.state, 'expired');
    assert.equal((await call('devices/result', { id }, cookie)).data.state, 'expired');
    assert.equal((await device('status')).data.state, 'unbound');
  }
});

test('对战登记要求绑定和四种合法精灵，跨设备更新需核对版本，支持改名撤下', async t => {
  const { base, db, call } = await fixture(t);
  const { cookie } = await call('register', signup);
  const other = (await call('register', { ...signup, username: 'Another' })).cookie;
  const account = (action = '', data) => call('team' + action, data, cookie);
  const devices = [];
  for (const [model, key] of [['waveshare-v2', 'e'], ['sdgoods', 'f']]) {
    const device = handheld(base, key.repeat(64));
    assert.equal((await device('team/preview')).data.state, 'unbound');
    const { id, code } = (await device('start', { model })).data;
    const username = signup.username;
    await call('devices/claim', { id, code, username }, cookie);
    assert.equal((await device('confirm', { id, username })).data.state, 'bound');
    const preview = (await device('team/preview')).data;
    assert.deepEqual(preview, { state:'ready', username, binding:id, revision:'' });
    devices.push(device);
  }
  const [a,b] = devices;
  // 由固件 Payload::prepare 生成，选自随行队伍和伙伴各两只。
  const stats = [[294,197,135,166,166,126],[279,201,121,154,134,164],
    [286,191,163,133,160,119],[266,202,113,132,132,209]];
  const members = [[1,33,45,402],[4,10,45,517],[7,33,39,56],[25,84,39,87]].map(([species,...moves], i) => ({
    species, level:100-i, moves, iv:0x3fffffff, ev:[252,252,6,0,0,0],
    nature:24, affection:255, proficiency:[100,100,100], gender:2, stats:stats[i],
  }));
  const preview = async device => {
    const { revision, binding } = (await device('team/preview')).data;
    return { revision, binding, level:50, members };
  };
  const first = await preview(a);
  const second = await preview(b);
  const upload = async (device, body) => (await device('team', body)).data.state;
  for (const invalid of [null, ...[151,380,381,9999].map(species => ({ ...members[0], species })),
    members[1], { ...members[0], stats:[999,197,135,166,166,126] },
    { ...members[0], stats:[] }, { ...members[0], nature:3 }, { ...members[0], level:101 }, { ...members[0], ev:[252,252,7,0,0,0] },
    { ...members[0], moves:[33,65535,0] }, { ...members[0], proficiency:[101,0,0] }]) {
    assert.equal(await upload(a, { ...first, members:[invalid,...members.slice(1)] }), 'invalid');
  }
  assert.equal(await upload(a, { ...first, level:30 }), 'invalid');
  assert.equal(await upload(a, { ...first, members:members.slice(1) }), 'invalid');
  assert.equal(await upload(a, second), 'changed');
  assert.equal((await account()).data.team, null);
  assert.equal(await upload(a, first), 'registered');
  assert.equal(await upload(b, second), 'changed');
  const team = (await account()).data.team;
  assert.equal(team.level, 50);
  assert.equal(team.members[0].level, 100);
  assert.equal(team.members[0].name, '妙蛙种子');
  assert.equal(team.members[0].moves.length, 3);
  assert.equal(team.members[0].natureName, '浮躁');
  assert.deepEqual(team.members[0].proficiency, [100,100,100]);
  assert.deepEqual(team.members[0].stats, stats[0]);
  assert.deepEqual(team.members[0].battleStats, [152,101,70,85,85,65]);
  assert.deepEqual(JSON.parse(db.prepare('SELECT members FROM player_teams').get().members), members);
  assert.equal((await call('team')).status, 401);
  assert.equal((await call('team', undefined, other)).data.team, null);
  assert.equal((await call('team/withdraw', { revision:team.revision }, other)).status, 409);
  const stale = await preview(b);
  assert.equal((await account('/rename', { revision:team.revision, name:' ' })).status, 400);
  assert.equal((await account('/rename', { revision:team.revision, name:'松果队' })).status, 200);
  assert.equal(await upload(b, stale), 'changed');
  const replacement = await preview(b);
  // 旧设备不发送 stats，仍须兼容并正确推导。
  replacement.members = members.map(({stats, ...m}) => ({ ...m, ignored:'不应存储' }));
  assert.equal(await upload(b, replacement), 'registered');
  assert.deepEqual(JSON.parse(db.prepare('SELECT members FROM player_teams').get().members), members);
  const updated = (await account()).data.team;
  assert.equal(updated.name, '松果队');
  assert.equal(updated.deviceName, '谷仓');
  const snapshot = await fetch(base + 'admin/db-export');
  assert.equal(snapshot.status, 200);
  assert.ok(!Buffer.from(await snapshot.arrayBuffer()).includes(Buffer.from('松果队')));
  const pending = await preview(b);
  await b('unlink');
  assert.equal(await upload(b, pending), 'unbound');
  assert.deepEqual((await account()).data.team, updated);
  assert.equal((await account('/withdraw', { revision:team.revision })).status, 409);
  assert.equal((await account('/withdraw', { revision:updated.revision })).status, 200);
  assert.equal((await account()).data.team, null);
});


test('登记能力值兼容旧队伍并按技能位置显示熟练度', async t => {
  const { call, db } = await fixture(t);
  const { cookie } = await call('register', signup);
  const { id } = db.prepare('SELECT id FROM player_accounts').get();
  const old = { species:1, level:100, moves:[33,0,402], iv:0x3fffffff, ev:[252,252,6,0,0,0],
    nature:3, affection:40, proficiency:[75,0,18], gender:1 };
  db.prepare(`INSERT INTO player_teams(account_id,revision,device_id,device_name,members,updated_at)
    VALUES(?,?,?,?,?,?)`).run(id, '1234567890abcdef', 'old', '谷仓', JSON.stringify([old]), Date.now());
  const member = (await call('team', undefined, cookie)).data.team.members[0];
  assert.equal(member.natureName, '固执');
  assert.deepEqual(member.stats, [294,216,135,149,166,126]);
  assert.deepEqual(member.battleStats, [152,111,70,76,85,65]);
  assert.deepEqual(member.proficiency, [75,18]);
  assert.equal(member.moves.length, 2);
  assert.equal(member.iv, undefined);
  assert.equal(member.ev, undefined);
});
