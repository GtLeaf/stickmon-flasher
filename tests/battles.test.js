'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID, createHash } = require('node:crypto');
const express = require('express');
const { initDb } = require('../src/db');
const { cleanup } = require('../src/battles');
const { simulate, playback } = require('../src/battle-engine');
const catalog = require('../src/team-catalog.json');
const DAY = 86400000;
const party = [6, 3, 9, 94].map((species) => ({
  species,
  level: 60,
  iv: 12,
  ev: [0, 2, 0, 4, 0, 0],
  nature: 3,
  gender: 1,
  affection: 50,
  proficiency: [40, 45, 0],
  moves: [catalog.species[species].basic, catalog.species[species].special[1], 0],
}));
const match = (extra = {}) => ({
  mode: 'ranked',
  revision: 'original',
  key: randomUUID(),
  picks: [3, 0],
  ...extra,
});
async function setup(t) {
  const db = initDb(':memory:');
  const names = ['player01', 'player02', 'player03'];
  const tokens = {};
  for (const name of names) {
    db.prepare('INSERT INTO player_accounts VALUES(?,?,?,0,?,?,1)').run(name, name, name, 'hash', name);
    db.prepare("INSERT INTO player_teams VALUES(?,'original','device','test','队伍',?,0)").run(
      name,
      JSON.stringify(party),
    );
    tokens[name] = createHash('sha256').update(name).digest('hex');
    db.prepare("INSERT INTO player_sessions VALUES(?,?,?,'',1,?)").run(
      name,
      name,
      createHash('sha256').update(tokens[name]).digest('hex'),
      Date.now() + DAY,
    );
  }
  const app = express();
  app.use(express.json());
  require('../src/accounts').register(app, db, {
    apiLimiter: (req, res, next) => next(),
    backup: () => {},
    requireAdmin: (req, res, next) => (req.headers.admin === 'ok' ? next() : res.status(401).json({})),
  });
  app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    db.close();
  });
  async function call(path, body, user = names[0]) {
    const admin = path.startsWith('/admin');
    const resp = await fetch(
      'http://127.0.0.1:' + server.address().port + '/api/' + (admin ? path.slice(1) : 'account/battle' + path),
      {
        method: !body ? 'GET' : admin && !path.endsWith('/season') ? 'PUT' : 'POST',
        body: body ? JSON.stringify(body) : undefined,
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'fetch',
          cookie: 'cabin_player=' + tokens[user],
          admin: user === 'admin' ? 'ok' : 'no',
        },
      },
    );
    return { status: resp.status, ...(await resp.json()) };
  }
  const open = async () => {
    for (const f of ['hall', 'ranked', 'friend'])
      assert.equal(
        (await call('/admin/battle/' + f, { mode: 'all', members: [], version: 0 }, 'admin')).status,
        200,
      );
  };
  return { db, call, names, open };
}
test('掌机引擎固定种子可复现，按 50 级计算并完整记录替补与体力', () => {
  const first = simulate(party, 1234);
  assert.deepEqual(simulate(party, 1234), first);
  assert.deepEqual(
    simulate(
      party.map((p) => ({ ...p, level: 1 })),
      1234,
    ),
    first,
  );
  assert.ok(first.events.some((e) => e[1] === 3));
  assert.ok(first.events.every((e) => e[7] >= 0 && e[9] <= 7));
  const view = playback({ ...first, events: [] });
  assert.equal(view.team[1], null);
  assert.equal(view.team[3], null);
  assert.ok(!JSON.stringify(view).includes('proficiency'));
});
test('总开关和分模式名单、批量保存回滚、未授权账号不参与匹配、赛季默认关闭', async (t) => {
  const { call, names } = await setup(t);
  assert.equal((await call('')).status, 403);
  assert.equal((await call('/admin/battle')).status, 401);
  const enable = (feature) =>
    call('/admin/battle/' + feature, { mode: 'gray', members: names.slice(0, 2), version: 0 }, 'admin');
  assert.equal((await enable('hall')).season, null);
  assert.equal((await enable('hall')).status, 409);
  assert.equal((await call('/match', match())).status, 403);
  assert.equal(
    (await call('/admin/battle/ranked', { mode: 'gray', members: ['player01', 'nobody'], version: 0 }, 'admin'))
      .status,
    400,
  );
  assert.equal((await call('')).ranked, false);
  await enable('ranked');
  assert.equal((await call('', null, names[2])).status, 403);
  const game = await call('/match', match());
  assert.equal(game.match.sides[1].nickname, names[1]);
  assert.equal((await call('/replay/' + game.match.id, null, names[2])).status, 403);
  assert.equal((await call('')).season, null);
  const now = Date.now();
  await call(
    '/admin/battle/season',
    { name: '春日', enabled: true, starts: now - 1000, ends: now + DAY },
    'admin',
  );
  assert.equal((await call('')).season.name, '春日');
});
test('排位幂等、阵容锁定、次数、积分与录像一致', async (t) => {
  const { db, call, open } = await setup(t);
  await open();
  for (const params of [{ picks: [0, 0] }, { picks: [0, 4] }, { revision: 'old' }])
    assert.ok([400, 409].includes((await call('/match', match(params))).status));
  const req = match({ username: 'player01', outcome: 1 });
  const data = await call('/match', req);
  assert.deepEqual(await call('/match', req), data);
  assert.equal(data.replay.team[0].species, 94);
  assert.notEqual(data.match.sides[1].nickname, 'player01');
  const home = await call('');
  assert.equal(home.remaining, 9);
  assert.equal(
    home.board.reduce((s, p) => s + p.points, 0),
    2000,
  );
  assert.equal(home.self.points, 1000 + data.match.delta);
  assert.equal(home.feed.length, 1);
  assert.equal((await call('/history')).matches.length, 1);
  assert.deepEqual((await call('/replay/' + data.match.id)).replay, data.replay);
  for (let i = 0; i < 9; i++) assert.equal((await call('/match', match())).status, 200);
  assert.equal((await call('/match', match())).status, 429);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM battle_matches').get().n, 10);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM battle_matches WHERE season_id IS NOT NULL').get().n, 0);
});
test('切磋仅双方可见、录像过期不改积分、撤队不影响历史、账号删除清除相关数据', async (t) => {
  const { db, call, open, names } = await setup(t);
  await open();
  assert.equal((await call('/friend?username=player01')).status, 400);
  const f = await call('/match', match({ mode: 'friend', username: names[1] }));
  const ranked = await call('/match', match());
  const url = '/replay/' + f.match.id;
  assert.equal((await call(url, null, names[2])).status, 404);
  assert.equal((await call(url, null, names[1])).status, 200);
  assert.equal((await call('')).feed.length, 1);
  assert.equal((await call('')).remaining, 9);
  db.exec('DELETE FROM player_teams');
  cleanup(db, Date.now() + 4 * DAY);
  assert.equal((await call(url)).status, 410);
  assert.equal((await call('/replay/' + ranked.match.id)).status, 200);
  cleanup(db, Date.now() + 8 * DAY);
  assert.equal((await call('/history')).matches.length, 2);
  assert.equal((await call('')).feed.length, 0);
  assert.equal((await call('')).self.points, ranked.match.points);
  db.exec('DELETE FROM player_accounts');
  for (const table of ['battle_ratings', 'battle_allowlist', 'battle_matches', 'battle_replays'])
    assert.equal(db.prepare('SELECT count(*) n FROM ' + table).get().n, 0);
});
test('只固定最近 20 场榜首录像，过期摘要按双方各 100 场清理', async (t) => {
  const { db } = await setup(t);
  for (let i = 1; i <= 140; i++) {
    db.prepare(
      `INSERT INTO battle_matches(id,created,mode,request_key,attacker,defender,outcome,turns,delta,points,crown)
      VALUES(?,1,'ranked',?,'player01',?,1,3,16,1016,?)`,
    ).run(i, String(i), i === 1 ? 'player03' : 'player02', i <= 25 ? 1 : 0);
    db.prepare("INSERT INTO battle_replays VALUES(?,1,x'01')").run(i);
  }
  cleanup(db);
  assert.equal(db.prepare('SELECT count(*) n FROM battle_matches').get().n, 121);
  assert.equal(db.prepare('SELECT min(match_id) n FROM battle_replays').get().n, 6);
  assert.equal(db.prepare('SELECT count(*) n FROM battle_replays').get().n, 20);
});

test('录像落库失败则整场回滚，未改动时大厅只返回标记，名单撤销立即生效', async (t) => {
  const { db, call, open } = await setup(t);
  await open();
  const before = await call('');
  db.exec(
    "CREATE TRIGGER fail_replay BEFORE INSERT ON battle_replays BEGIN SELECT RAISE(ABORT,'录像未保存'); END",
  );
  const req = match();
  assert.equal((await call('/match', req)).status, 500);
  assert.equal(db.prepare('SELECT count(*) n FROM battle_ratings').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM battle_matches').get().n, 0);
  db.exec('DROP TRIGGER fail_replay');
  const game = await call('/match', req);
  const after = await call('?since=' + before.version);
  assert.equal(after.remaining, 9);
  const repeat = await call('?since=' + after.version);
  assert.ok(repeat.unchanged || repeat.version !== after.version);
  await call('/admin/battle/ranked', { version: 1, mode: 'off', members: [] }, 'admin');
  assert.equal((await call('/replay/' + game.match.id)).status, 403);
  assert.equal((await call('/match', req)).status, 403);
  assert.equal((await call('?since=' + after.version)).ranked, false);
});
