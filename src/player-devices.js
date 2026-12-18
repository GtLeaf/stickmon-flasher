'use strict';
const crypto = require('node:crypto');
const { slidingWindow } = require('./ratelimit');

const TTL = 180000;
const MODELS = new Map([['waveshare-v2', '微雪 V2 Lite'], ['sdgoods', '谷仓']]);

// 与现有单进程限流器同生命周期。短期配对请求不写入数据库或备份。
function registerDevices(app, router, db, { current, write, handle, reject, digest, apiLimiter }) {
  const pending = new Map();
  const byCode = new Map();
  const attempts = new Map();
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const byId = id => one('SELECT * FROM player_devices WHERE id=?', id);
  const byKey = key => one(`SELECT d.id, d.account_id, d.name, a.username FROM player_devices d
    JOIN player_accounts a ON a.id=d.account_id WHERE d.token_hash=?`, key);
  const limited = slidingWindow({ windowMs: TTL, max: 12, message: '尝试过于频繁，请稍后重试' });
  const starts = slidingWindow({ windowMs: TTL, max: 15, message: '请稍后重新配对' });
  const info = d => ({ id: d.id, model: d.model, title: MODELS.get(d.model), suffix: d.id.slice(-4).toUpperCase() });

  function drop(item) {
    pending.delete(item.id);
    byCode.delete(item.code);
  }
  function clean() {
    const now = Date.now();
    for (const item of pending.values()) if (item.expires <= now) drop(item);
    for (const [id, limit] of attempts) if (limit.expires <= now) attempts.delete(id);
  }
  function lookup(req) {
    const user = current(req);
    clean();
    const { code, id } = req.body;
    const item = typeof code === 'string' && byCode.get(code);
    const count = attempts.get(user.id) || { count: 0, expires: Date.now() + TTL };
    if (count.count >= 6) reject(429, '配对码错误次数过多，请稍后重试');
    if (!item || (id !== undefined && item.id !== id) || (item.owner && item.owner !== user.id)) {
      count.count++;
      attempts.set(user.id, count);
      reject(400, '配对码无效或已过期，请核对掌机上的配对码');
    }
    return { item, user };
  }

  router.get('/devices', handle((req, res) => {
    const user = current(req);
    const devices = db.prepare('SELECT id, model, name, created_at FROM player_devices WHERE account_id=? ORDER BY created_at DESC')
      .all(user.id).map(d => ({ ...info(d), name: d.name, createdAt: d.created_at }));
    res.json({ devices });
  }));
  router.post('/devices/lookup', limited, handle((req, res) => {
    const { item, user } = lookup(req);
    res.json({ ...info(item), username: user.username, expires: item.expires });
  }));
  router.post('/devices/claim', limited, handle((req, res) => {
    const { item, user } = lookup(req);
    if (item.id !== req.body.id || req.body.username !== user.username) reject(409, '请重新核对设备和账号');
    item.owner = user.id;
    item.username = user.username;
    res.json({ state: 'claimed' });
  }));
  router.post('/devices/result', handle((req, res) => {
    const user = current(req);
    clean();
    const id = req.body.id;
    if (typeof id !== 'string') reject(400, '无效请求');
    const waiting = pending.get(id)?.owner === user.id;
    res.json({ state: waiting ? 'claimed' : byId(id)?.account_id === user.id ? 'bound' : 'expired' });
  }));
  router.post('/devices/cancel', handle((req, res) => {
    const user = current(req);
    const item = pending.get(req.body.id);
    if (item?.owner === user.id) drop(item);
    res.json({ ok: true });
  }));
  for (const action of ['rename', 'unlink']) {
    router.post('/devices/' + action, handle((req, res) => {
      const user = current(req);
      const { id, name } = req.body;
      if (typeof id !== 'string' || byId(id)?.account_id !== user.id) reject(404, '游戏设备不存在');
      if (action === 'rename' && (typeof name !== 'string' || !name.trim() || name.trim().length > 20 ||
          /[\p{Cc}\p{Cf}]/u.test(name))) reject(400, '设备名需要 1–20 个可见字符');
      write(() => {
        if (action === 'rename') db.prepare('UPDATE player_devices SET name=? WHERE id=?').run(name.trim(), id);
        else db.prepare('DELETE FROM player_devices WHERE id=?').run(id);
      });
      res.json({ ok: true });
    }));
  }

  // 掌机使用独立的 256 位随机凭据。二维码、短码和网页会话均没有掌机确认权限。
  const device = require('express').Router({ caseSensitive: true, strict: true });
  device.use(apiLimiter, (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const bearer = /^Bearer ([0-9a-f]{64})$/.exec(req.get('Authorization') || '');
    if (!bearer) return res.status(401).json({ error: '无效设备凭据' });
    if (!req.is('application/json') || !req.body || Array.isArray(req.body)) return res.sendStatus(400);
    res.locals.key = digest(bearer[1]);
    clean();
    next();
  });
  device.post('/start', starts, handle((req, res) => {
    const { model } = req.body;
    const key = res.locals.key;
    if (!MODELS.has(model)) reject(400, '未知设备');
    if (byKey(key)) reject(409, '设备已绑定');
    let item = [...pending.values()].find(p => p.key === key);
    if (item && item.model !== model) reject(409, '设备型号不一致');
    if (!item) {
      if (pending.size >= 2048) reject(503, '请稍后再试');
      let code;
      do { code = String(crypto.randomInt(1000000)).padStart(6, '0'); } while (byCode.has(code));
      item = { id: crypto.randomBytes(8).toString('hex'), model, key, code, expires: Date.now() + TTL };
      pending.set(item.id, item);
      byCode.set(code, item);
    }
    res.json({ state: 'waiting', id: item.id, code: item.code, ttl: Math.ceil((item.expires - Date.now()) / 1000) });
  }));
  device.post(['/poll', '/confirm', '/cancel'], handle((req, res) => {
    const key = res.locals.key;
    const item = pending.get(req.body.id);
    if (!item || item.key !== key) {
      const bound = byKey(key);
      if (bound && bound.id === req.body.id) return res.json({ state: 'bound', username: bound.username });
      return res.json({ state: 'expired' });
    }
    if (req.path === '/cancel') {
      drop(item);
      return res.json({ state: 'expired' });
    }
    if (req.path === '/poll') return res.json(item.owner ?
      { state: 'claimed', username: item.username } : { state: 'waiting' });
    if (!item.owner || req.body.username !== item.username) reject(409, '请核对绑定账号');
    write(() => {
      db.prepare(`INSERT INTO player_devices(id,account_id,model,name,token_hash,created_at)
        VALUES(?,?,?,?,?,?)`).run(item.id, item.owner, item.model, MODELS.get(item.model), key, Date.now());
    });
    drop(item);
    res.json({ state: 'bound', username: item.username });
  }));
  device.post('/status', handle((req, res) => {
    const bound = byKey(res.locals.key);
    res.json(bound ? { state: 'bound', username: bound.username } : { state: 'unbound' });
  }));
  device.post('/unlink', handle((req, res) => {
    const key = res.locals.key;
    if (byKey(key)) write(() => db.prepare('DELETE FROM player_devices WHERE token_hash=?').run(key));
    res.json({ state: 'unbound' });
  }));
  require('./player-teams').registerTeams(router, device, db, { current, write, handle, reject, byKey });
  app.use('/api/device', device);
}

module.exports = { registerDevices };
