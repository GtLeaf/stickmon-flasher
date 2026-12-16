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
