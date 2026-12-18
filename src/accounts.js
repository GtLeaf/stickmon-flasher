'use strict';
/** 小屋玩家账号。生产环境只通过 HTTPS 发送会话，数据库不保存明文令牌或恢复码。 */
const crypto = require('node:crypto');
const scrypt = require('node:util').promisify(crypto.scrypt);
const { slidingWindow } = require('./ratelimit');

const COOKIE = 'cabin_player';
const TTL = 30 * 86400000;
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const newCode = () => crypto.randomBytes(16).toString('hex').toUpperCase().match(/.{4}/g).join('-');
const codeHash = code => digest(code.replace(/[\s-]/g, '').toUpperCase());
const passwordOK = value => typeof value === 'string' && value.length >= 8 && value.length <= 128;
const cookieOptions = () => ({
  httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict', path: '/api/account',
});

function reject(status, error) {
  throw Object.assign(new Error(error), { publicStatus: status });
}

function checkUsername(name) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9_]{6,20}$/.test(name)) {
    reject(400, '用户名为 6–20 位字母、数字或下划线');
  }
}

function checkNewPassword({ password, confirmPassword }) {
  if (!passwordOK(password)) reject(400, '密码需要 8–128 位');
  if (password !== confirmPassword) reject(400, '两次输入的密码不一致');
}

// 异步派生，限制并发以免耗尽服务器内存。未注册的用户名也执行同样的口令计算。
let active = 0;
async function derive(password, salt = crypto.randomBytes(16).toString('hex')) {
  if (active >= 3) reject(503, '系统繁忙，请稍后再试');
  active++;
  try {
    const hash = await scrypt(password, Buffer.from(salt, 'hex'), 32,
      { N: 32768, r: 8, p: 3, maxmem: 48 * 1024 * 1024 });
    return 'scrypt-v1:' + salt + ':' + hash.toString('hex');
  } finally {
    active--;
  }
}

async function matches(password, stored) {
  if (!passwordOK(password)) return false;
  const actual = await derive(password, stored?.split(':')[1]);
  return !!stored && actual.length === stored.length &&
    crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(stored));
}

function deviceName(ua = '') {
  const system = /iPhone|iPad|Android|Windows|Macintosh|Linux/.exec(ua)?.[0] || '未知系统';
  const browser = /Edg/.test(ua) ? 'Edge' : /Firefox|FxiOS/.test(ua) ? 'Firefox' :
    /Chrome|CriOS/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : '浏览器';
  return system + ' · ' + browser;
}

function register(app, db, { apiLimiter, requireAdmin, backup }) {
  const router = require('express').Router();
  const limit = slidingWindow({ max: 15, windowMs: 600000, message: '尝试次数过多，请 10 分钟后再试' });
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);

  function write(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    backup();
  }

  function session(req) {
    const token = /(?:^|;\s*)cabin_player=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
    return token && one(`SELECT a.*, s.id AS session_id FROM player_sessions s
      JOIN player_accounts a ON a.id=s.account_id WHERE s.token_hash=? AND s.expires_at>?`, digest(token), Date.now());
  }

  function current(req, previous) {
    const user = session(req);
    if (!user || (previous && (previous.id !== user.id || previous.password_hash !== user.password_hash))) {
      reject(401, '登录已失效，请重新登录');
    }
    return user;
  }

  function signIn(req, res, id, create) {
    const token = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    write(() => {
      create();
      const old = session(req);
      if (old) run('DELETE FROM player_sessions WHERE id=?', old.session_id);
      run('DELETE FROM player_sessions WHERE expires_at<=?', now);
      run('INSERT INTO player_sessions (id,account_id,token_hash,device,created_at,expires_at) VALUES (?,?,?,?,?,?)',
        crypto.randomUUID(), id, digest(token), deviceName(req.get('user-agent')), now, now + TTL);
    });
    res.cookie(COOKIE, token, { ...cookieOptions(), maxAge: TTL });
  }

  router.use(apiLimiter, (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.method !== 'GET' && (!req.is('application/json') || req.get('X-Requested-With') !== 'fetch' ||
        (req.get('Sec-Fetch-Site') && req.get('Sec-Fetch-Site') !== 'same-origin'))) {
      return res.status(403).json({ error: '请从小屋页面提交' });
    }
    next();
  });
  function handle(fn) {
    return (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(err => {
      if (err.publicStatus) return res.status(err.publicStatus).json({ error: err.message });
      next(err);
    });
  }

  // 公开作品页只需要头像，设备列表和个人资料仅在个人中心获取。
  router.get('/entry', handle((req, res) => {
    const user = session(req);
    res.json({ user: user ? { avatar: user.avatar, ...entry(user) } : null });
  }));

  router.get('/me', handle((req, res) => {
    const user = session(req);
    if (!user) return res.json({ user: null });
    const { username, nickname, avatar } = user;
    const sessions = db.prepare(`SELECT id, device, created_at AS createdAt FROM player_sessions
      WHERE account_id=? AND expires_at>? ORDER BY created_at DESC`).all(user.id, Date.now())
      .map(item => ({ ...item, current: item.id === user.session_id }));
    res.json({ user: { username, nickname, avatar }, sessions, ...entry(user) });
  }));

  router.post('/register', limit, handle(async (req, res) => {
    const { username, password } = req.body;
    checkUsername(username);
    checkNewPassword(req.body);
    const hash = await derive(password);
    const id = crypto.randomUUID();
    const recoveryCode = newCode();
    signIn(req, res, id, () => {
      const result = run(`INSERT INTO player_accounts (id,username,nickname,password_hash,recovery_hash,created_at)
        VALUES (?,?,?,?,?,?) ON CONFLICT(username) DO NOTHING`, id, username, username, hash, codeHash(recoveryCode), Date.now());
      if (!result.changes) reject(409, '用户名已被使用');
    });
    res.status(201).json({ recoveryCode });
  }));

  router.post('/login', limit, handle(async (req, res) => {
    const { username, password } = req.body;
    checkUsername(username);
    const user = one('SELECT id,password_hash FROM player_accounts WHERE username=?', username);
    if (!await matches(password, user?.password_hash)) reject(401, '用户名或密码不正确');
    signIn(req, res, user.id, () => {
      // 计算口令期间可能发生了重置，旧密码不能换到新会话。
      if (!one('SELECT 1 FROM player_accounts WHERE id=? AND password_hash=?', user.id, user.password_hash)) {
        reject(401, '密码已更新，请重新登录');
      }
    });
    res.json({ ok: true });
  }));

  router.post('/reset', limit, handle(async (req, res) => {
    const { username, recoveryCode, password } = req.body;
    checkNewPassword(req.body);
    checkUsername(username);
    if (typeof recoveryCode !== 'string') reject(400, '请填写恢复码');
    const old = codeHash(recoveryCode);
    const user = one('SELECT id FROM player_accounts WHERE username=? AND recovery_hash=?', username, old);
    if (!user) reject(400, '用户名或恢复码不正确');
    const hash = await derive(password);
    const fresh = newCode();
    write(() => {
      if (!run('UPDATE player_accounts SET password_hash=?, recovery_hash=? WHERE id=? AND recovery_hash=?',
        hash, codeHash(fresh), user.id, old).changes) reject(400, '恢复码已失效');
      run('DELETE FROM player_sessions WHERE account_id=?', user.id);
    });
    res.json({ recoveryCode: fresh });
  }));

  router.post('/profile', handle((req, res) => {
    const { avatar, nickname } = req.body;
    const user = current(req);
    if (typeof nickname !== 'string' || !nickname.trim() || nickname.trim().length > 20 || /[\p{Cc}\p{Cf}]/u.test(nickname)) {
      reject(400, '昵称需要 1–20 个可见字符');
    }
    if (!Number.isInteger(avatar) || avatar < 0 || avatar > 4) reject(400, '请选择头像');
    write(() => run('UPDATE player_accounts SET nickname=?, avatar=? WHERE id=?', nickname.trim(), avatar, user.id));
    res.json({ ok: true });
  }));

  router.post(['/password', '/recovery'], limit, handle(async (req, res) => {
    const user = current(req);
    const change = /^\/password\/?$/i.test(req.path);
    if (change) checkNewPassword(req.body);
    if (!await matches(req.body.currentPassword, user.password_hash)) reject(400, '当前密码不正确');
    const hash = change && await derive(req.body.password);
    const fresh = change ? null : newCode();
    write(() => {
      current(req, user);
      if (change) {
        run('UPDATE player_accounts SET password_hash=? WHERE id=?', hash, user.id);
        run('DELETE FROM player_sessions WHERE account_id=? AND id<>?', user.id, user.session_id);
      } else {
        run('UPDATE player_accounts SET recovery_hash=? WHERE id=?', codeHash(fresh), user.id);
      }
    });
    res.json(change ? { ok: true } : { recoveryCode: fresh });
  }));

  router.post('/revoke', handle((req, res) => {
    const user = current(req);
    const { id } = req.body;
    if (typeof id !== 'string' || id === user.session_id) reject(400, '请选择其他登录设备');
    write(() => run('DELETE FROM player_sessions WHERE account_id=? AND id=?', user.id, id));
    res.json({ ok: true });
  }));

  router.post('/logout', handle((req, res) => {
    const user = session(req);
    if (user) write(() => run('DELETE FROM player_sessions WHERE id=?', user.session_id));
    res.clearCookie(COOKIE, cookieOptions());
    res.json({ ok: true });
  }));
  require('./player-devices').registerDevices(app, router, db, { current, write, handle, reject, digest, apiLimiter });
  function entry(user) { return require('./battle-access').allowed(db,user.id) ? { arena:true } : {}; }
  require('./battles').register(app, router, db, { current, write, handle, reject, requireAdmin });
  app.use('/api/account', router);
}

module.exports = { register };
