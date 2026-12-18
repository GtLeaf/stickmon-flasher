'use strict';
const crypto = require('node:crypto');
const { deflateRawSync, inflateRawSync } = require('node:zlib');
const access = require('./battle-access');
const { simulate, playback } = require('./battle-engine');
const catalog = require('./team-catalog.json');

const DAY = 86400000,
  DAILY = 10;
const midnight = (now) => Math.floor((now + 8 * 3600000) / DAY) * DAY - 8 * 3600000;
const pinned = 'SELECT id FROM battle_matches WHERE crown>0 ORDER BY id DESC LIMIT 20';

// 保留双方各自最近 100 条的并集。仍在录像有效期内的摘要也不能先删。
function cleanup(db, now = Date.now()) {
  const before = db.prepare('SELECT total_changes() AS n').get().n;
  db.prepare(`DELETE FROM battle_replays WHERE expires<=? AND match_id NOT IN (${pinned})`).run(now);
  db.exec(`WITH recent AS (
    SELECT id,row_number() OVER(PARTITION BY player ORDER BY id DESC) n FROM (
      SELECT id,attacker player FROM battle_matches UNION ALL SELECT id,defender FROM battle_matches
    )
  )
  DELETE FROM battle_matches WHERE id NOT IN (SELECT match_id FROM battle_replays)
    AND id NOT IN (SELECT id FROM recent WHERE n<=100)`);
  return db.prepare('SELECT total_changes() AS n').get().n - before;
}

const board = `SELECT r.*,a.nickname,a.avatar,
  row_number() OVER(ORDER BY points DESC,account_id) place
  FROM battle_ratings r JOIN player_accounts a ON a.id=r.account_id`;
const summary = `SELECT m.*,a.nickname aname,a.avatar aicon,d.nickname dname,d.avatar dicon,
  r.expires,l.nickname leader_name FROM battle_matches m LEFT JOIN player_accounts l ON l.id=m.leader
  JOIN player_accounts a ON a.id=m.attacker JOIN player_accounts d ON d.id=m.defender
  LEFT JOIN battle_replays r ON r.match_id=m.id`;
const available = `(r.expires>? OR (r.expires IS NOT NULL AND m.id IN (${pinned})))`;

function register(app, router, db, helpers) {
  const { current, write, handle, reject } = helpers;
  if (helpers.requireAdmin) access.admin(app, db, helpers);
  const one = (sql, ...params) => db.prepare(sql).get(...params);
  const all = (sql, ...params) => db.prepare(sql).all(...params);
  const run = (sql, ...params) => db.prepare(sql).run(...params);
  const team = (id) => one('SELECT revision,members FROM player_teams WHERE account_id=?', id);
  const has = (id, mode) => access.allowed(db, id) && access.allowed(db, id, mode);
  function check(id, mode) {
    if (!has(id, mode)) reject(403, '此功能暂未向你的账号开放');
  }
  const season = (now) =>
    one('SELECT id,name,ends FROM battle_seasons WHERE enabled=1 AND starts<=? AND ends>?', now, now);
  const used = (id, now) =>
    one(
      `SELECT COUNT(*) n FROM battle_matches WHERE mode='ranked'
    AND attacker=? AND created>=?`,
      id,
      midnight(now),
    ).n;
  const rated = (id) => one(`SELECT * FROM (${board}) WHERE account_id=?`, id);
  const player = (row) => ({
    nickname: row.nickname,
    avatar: row.avatar,
    points: row.points,
    rank: row.place,
    change: row.change,
  });
  function describe(m, me, now) {
    const side = m.attacker === me ? 0 : m.defender === me ? 1 : -1;
    const replay = m.expires > now || !!(m.expires && m.crown && one(`SELECT 1 WHERE ? IN (${pinned})`, m.id));
    return {
      id: m.id,
      created: m.created,
      mode: m.mode,
      outcome: m.outcome,
      turns: m.turns,
      sides: [
        { nickname: m.aname, avatar: m.aicon },
        { nickname: m.dname, avatar: m.dicon },
      ],
      side,
      delta: m.delta,
      crown: m.crown,
      leader: m.leader_name,
      replay,
      ...(side === 0 && m.mode === 'ranked' ? { points: m.points, rank: m.rank, movement: m.movement } : {}),
    };
  }
  function record(id, me) {
    const m = one(summary + ' WHERE m.id=?', id);
    if (!m || (m.mode === 'friend' && me !== m.attacker && me !== m.defender)) reject(404, '找不到录像');
    check(me, m.mode);
    const match = describe(m, me, Date.now());
    if (!match.replay) reject(410, '录像已过期');
    const { payload } = one('SELECT payload FROM battle_replays WHERE match_id=?', id);
    return { match, replay: playback(JSON.parse(inflateRawSync(payload)), match.side) };
  }
  function opponent(username, id) {
    if (typeof username !== 'string' || !/^[a-zA-Z0-9_]{6,20}$/.test(username)) reject(400, '请输入好友用户名');
    const other = one(
      `SELECT a.id,a.nickname,a.avatar FROM player_accounts a JOIN player_teams t ON a.id=t.account_id
      WHERE a.username=?`,
      username,
    );
    if (!other || !has(other.id, 'friend')) reject(404, '该账号暂时无法切磋');
    if (other.id === id) reject(400, '请挑选其他玩家');
    return other;
  }
  function randomOpponent(id) {
    // 只在有权限、已登记的其他玩家中抽取。优先匹配分差 200 内的对手。
    const candidates = all(
      `SELECT t.account_id id,COALESCE(r.points,1000) points
      FROM player_teams t LEFT JOIN battle_ratings r USING(account_id)
      WHERE t.account_id<>? AND NOT EXISTS (
        SELECT 1 FROM battle_features f WHERE name IN ('hall','ranked') AND
        (mode='off' OR (mode='gray' AND NOT EXISTS (
          SELECT 1 FROM battle_allowlist WHERE feature=f.name AND account_id=t.account_id))))`,
      id,
    );
    if (!candidates.length) reject(409, '还没有可匹配的对手，请稍后再试');
    const score = rated(id)?.points ?? 1000;
    const close = candidates.filter((p) => Math.abs(score - p.points) <= 200);
    const pool = close.length ? close : candidates;
    return pool[crypto.randomInt(pool.length)].id;
  }
  router.get(
    '/battle',
    handle((req, res) => {
      const me = current(req),
        now = Date.now();
      check(me.id, 'hall');
      const ranked = has(me.id, 'ranked'),
        friend = has(me.id, 'friend');
      const t = team(me.id),
        activeSeason = season(now) || null;
      // 没有新比赛时，轮询只返回变更标记。每分钟强制同步一次昵称、相对时间与过期录像。
      const latest = ranked ? one("SELECT max(id) id FROM battle_matches WHERE mode='ranked'").id : null;
      const version = crypto
        .createHash('sha256')
        .update(
          JSON.stringify([
            me.id,
            me.nickname,
            me.avatar,
            t?.revision,
            latest,
            ranked,
            friend,
            activeSeason?.id,
            Math.floor(now / 60000),
          ]),
        )
        .digest('hex')
        .slice(0, 24);
      if (req.query.since === version) return res.json({ unchanged: true });
      const my = ranked && rated(me.id);
      const feed = ranked
        ? all(summary + ` WHERE m.mode='ranked' AND ${available} ORDER BY m.id DESC LIMIT 20`, now)
        : [];
      const top = ranked ? all(`${board} ORDER BY place LIMIT 10`) : [];
      res.json({
        version,
        ranked,
        friend,
        season: activeSeason,
        daily: DAILY,
        remaining: ranked ? DAILY - used(me.id, now) : 0,
        self: {
          nickname: me.nickname,
          username: me.username,
          avatar: me.avatar,
          points: my?.points ?? 1000,
          rank: my?.place,
          best: my?.best,
          wins: my?.wins ?? 0,
          losses: my?.losses ?? 0,
          draws: my?.draws ?? 0,
        },
        team: t
          ? {
              revision: t.revision,
              members: JSON.parse(t.members).map(({ species }) => ({
                species,
                name: catalog.species[species]?.name,
                types: catalog.species[species]?.types,
              })),
            }
          : null,
        board: top.map(player),
        feed: feed.map((m) => describe(m, me.id, now)),
        highlights: ranked
          ? all(summary + ` WHERE m.crown>0 AND r.expires IS NOT NULL ORDER BY m.id DESC LIMIT 20`).map((m) =>
              describe(m, me.id, now),
            )
          : [],
      });
    }),
  );
  router.get(
    '/battle/history',
    handle((req, res) => {
      const { id } = current(req);
      check(id, 'hall');
      const modes = ['ranked', 'friend'].filter((m) => has(id, m));
      const now = Date.now();
      res.json({
        matches: all(summary + ' WHERE m.attacker=? OR m.defender=? ORDER BY m.id DESC LIMIT 100', id, id)
          .filter((m) => modes.includes(m.mode))
          .map((m) => describe(m, id, now)),
      });
    }),
  );
  router.get(
    '/battle/friend',
    handle((req, res) => {
      const { id } = current(req);
      check(id, 'friend');
      const { nickname, avatar } = opponent(req.query.username, id);
      res.json({ nickname, avatar });
    }),
  );
  router.get(
    '/battle/replay/:id',
    handle((req, res) => {
      const { id } = current(req);
      if (!/^[1-9]\d{0,14}$/.test(req.params.id)) reject(404, '找不到录像');
      res.json(record(Number(req.params.id), id));
    }),
  );

  function score(a, b, outcome) {
    const prev = all(board);
    const former = new Map(prev.map((row) => [row.account_id, row]));
    const diff = (former.get(b)?.points ?? 1000) - (former.get(a)?.points ?? 1000);
    const result = outcome === 1 ? 1 : outcome === 2 ? 0 : 0.5;
    const delta = Math.round(32 * (result - 1 / (1 + 10 ** (diff / 400))));
    for (const [id, amount, win] of [
      [a, delta, 1],
      [b, -delta, 2],
    ]) {
      run('INSERT OR IGNORE INTO battle_ratings(account_id) VALUES(?)', id);
      run(
        'UPDATE battle_ratings SET points=points+?,wins=wins+?,losses=losses+?,draws=draws+? WHERE account_id=?',
        amount,
        +(outcome === win),
        +(outcome !== 3 && outcome !== win),
        +(outcome === 3),
        id,
      );
    }
    const next = all(board + ' ORDER BY place');
    const update = db.prepare('UPDATE battle_ratings SET best=?,change=? WHERE account_id=?');
    for (const r of next) {
      r.change = (former.get(r.account_id)?.place ?? r.place) - r.place;
      const best = Math.min(r.best ?? r.place, r.place);
      if (r.best !== best || r.change !== former.get(r.account_id)?.change)
        update.run(best, r.change, r.account_id);
    }
    const first = next[0].account_id;
    const crown = former.get(first)?.place === 1 || !prev.length ? 0 : first === a ? 1 : first === b ? 2 : 3;
    const mine = next.find((r) => r.account_id === a);
    return [delta, mine.points, mine.place, mine.change, crown, crown ? first : null];
  }

  router.post(
    '/battle/match',
    handle((req, res) => {
      const { id } = current(req);
      const { mode, picks, revision, key, username } = req.body || {};
      if (
        !['ranked', 'friend'].includes(mode) ||
        typeof key !== 'string' ||
        !/^[a-f0-9-]{32,40}$/.test(key) ||
        !Array.isArray(picks) ||
        picks.length !== 2 ||
        new Set(picks).size !== 2 ||
        picks.some((i) => !Number.isInteger(i) || i < 0 || i > 3)
      )
        reject(400, '请按顺序选择两只不同的精灵');
      check(id, mode);
      const prior = one('SELECT id FROM battle_matches WHERE attacker=? AND request_key=?', id, key);
      if (prior) return res.json(record(prior.id, id));
      let result;
      write(() => {
        const now = Date.now(),
          ranked = mode === 'ranked';
        const own = team(id);
        if (!own || own.revision !== revision) reject(409, '队伍已变更，请回大厅重新选人');
        if (ranked && used(id, now) >= DAILY) reject(429, '今天的排位次数已用完');
        if (
          !ranked &&
          one(
            `SELECT COUNT(*) n FROM battle_matches WHERE attacker=? AND mode='friend' AND created>?`,
            id,
            now - 60000,
          ).n >= 10
        )
          reject(429, '切磋太频繁，请稍后再试');
        const other = ranked ? randomOpponent(id) : opponent(username, id).id;
        const attack = JSON.parse(own.members),
          defense = JSON.parse(team(other).members);
        const first = defense.splice(crypto.randomInt(4), 1)[0];
        const battle = simulate([attack[picks[0]], attack[picks[1]], first, defense[crypto.randomInt(3)]]);
        const stats = ranked ? score(id, other, battle.outcome) : [0, 0, null, null, 0, null];
        const match = run(
          `INSERT INTO battle_matches
        (created,mode,season_id,request_key,attacker,defender,outcome,turns,delta,points,rank,movement,crown,leader)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          now,
          mode,
          ranked ? (season(now)?.id ?? null) : null,
          key,
          id,
          other,
          battle.outcome,
          battle.turns,
          ...stats,
        ).lastInsertRowid;
        run(
          'INSERT INTO battle_replays VALUES(?,?,?)',
          match,
          now + (ranked ? 7 : 3) * DAY,
          deflateRawSync(JSON.stringify(battle)),
        );
        result = record(match, id);
      });
      res.json(result);
    }),
  );
}
module.exports = { register, cleanup };
