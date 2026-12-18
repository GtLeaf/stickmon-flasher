'use strict';
const features = ['hall', 'ranked', 'friend'];
const modes = ['off', 'gray', 'all'];

function init(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS battle_features (
      name TEXT PRIMARY KEY, mode TEXT NOT NULL DEFAULT 'gray', version INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS battle_allowlist (
      feature TEXT NOT NULL REFERENCES battle_features(name),
      account_id TEXT NOT NULL REFERENCES player_accounts(id) ON DELETE CASCADE,
      PRIMARY KEY(feature,account_id)
    );
    CREATE TABLE IF NOT EXISTS battle_seasons (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, starts INTEGER NOT NULL, ends INTEGER NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS battle_ratings (
      account_id TEXT PRIMARY KEY REFERENCES player_accounts(id) ON DELETE CASCADE,
      points INTEGER NOT NULL DEFAULT 1000, wins INTEGER NOT NULL DEFAULT 0,
      losses INTEGER NOT NULL DEFAULT 0, draws INTEGER NOT NULL DEFAULT 0,
      best INTEGER, change INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS rating_order ON battle_ratings(points DESC,account_id);
    CREATE TABLE IF NOT EXISTS battle_matches (
      id INTEGER PRIMARY KEY AUTOINCREMENT, created INTEGER NOT NULL, mode TEXT NOT NULL,
      season_id INTEGER REFERENCES battle_seasons(id), request_key TEXT NOT NULL,
      attacker TEXT NOT NULL REFERENCES player_accounts(id) ON DELETE CASCADE,
      defender TEXT NOT NULL REFERENCES player_accounts(id) ON DELETE CASCADE,
      outcome INTEGER NOT NULL, turns INTEGER NOT NULL, delta INTEGER NOT NULL,
      points INTEGER NOT NULL, rank INTEGER, movement INTEGER, crown INTEGER NOT NULL, leader TEXT REFERENCES player_accounts(id) ON DELETE SET NULL,
      UNIQUE(attacker,request_key)
    );
    CREATE INDEX IF NOT EXISTS attack_history ON battle_matches(attacker,id DESC);
    CREATE INDEX IF NOT EXISTS battle_usage ON battle_matches(attacker,mode,created);
    CREATE INDEX IF NOT EXISTS defense_history ON battle_matches(defender,id DESC);
    CREATE INDEX IF NOT EXISTS battle_feed ON battle_matches(mode,id DESC);
    CREATE INDEX IF NOT EXISTS battle_crowns ON battle_matches(id DESC) WHERE crown>0;
    CREATE TABLE IF NOT EXISTS battle_replays (
      match_id INTEGER PRIMARY KEY REFERENCES battle_matches(id) ON DELETE CASCADE,
      expires INTEGER NOT NULL, payload BLOB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS battle_expiry ON battle_replays(expires);
  `);
  for (const name of features) db.prepare('INSERT OR IGNORE INTO battle_features(name) VALUES(?)').run(name);
}

function allowed(db, id, feature = 'hall') {
  return !!db
    .prepare(
      `SELECT 1 FROM battle_features f WHERE name=? AND
    (mode='all' OR (mode='gray' AND EXISTS (SELECT 1 FROM battle_allowlist WHERE feature=f.name AND account_id=?)))`,
    )
    .get(feature, id);
}

function admin(app, db, { requireAdmin, handle, write, reject }) {
  const url = '/api/admin/battle';
  function settings() {
    return {
      features: features.map((name) => ({
        ...db.prepare('SELECT * FROM battle_features WHERE name=?').get(name),
        members: db
          .prepare(
            `SELECT username,nickname,avatar FROM player_accounts JOIN battle_allowlist ON account_id=id
        WHERE feature=? ORDER BY username`,
          )
          .all(name),
      })),
      season: db.prepare('SELECT * FROM battle_seasons WHERE enabled=1').get() || null,
    };
  }
  app.get(
    url,
    requireAdmin,
    handle((req, res) => res.set('Cache-Control', 'no-store').json(settings())),
  );
  app.put(
    url + '/:name',
    requireAdmin,
    handle((req, res) => {
      const { name } = req.params;
      const { mode, members, version } = req.body || {};
      if (
        !features.includes(name) ||
        !modes.includes(mode) ||
        !Array.isArray(members) ||
        members.length > 2000 ||
        members.some((v) => typeof v !== 'string' || v.length > 40) ||
        !Number.isSafeInteger(version)
      )
        reject(400, '请检查开放范围和名单');
      write(() => {
        if (
          !db
            .prepare('UPDATE battle_features SET mode=?,version=version+1 WHERE name=? AND version=?')
            .run(mode, name, version).changes
        )
          reject(409, '配置已变更，请刷新后重试');
        db.prepare('DELETE FROM battle_allowlist WHERE feature=?').run(name);
        const find = db.prepare('SELECT id FROM player_accounts WHERE username=?');
        const insert = db.prepare('INSERT OR IGNORE INTO battle_allowlist VALUES (?,?)');
        for (const username of members) {
          const player = find.get(username);
          if (!player) reject(400, '找不到账号 ' + username);
          insert.run(name, player.id);
        }
      });
      res.json(settings());
    }),
  );
  app.post(
    url + '/season',
    requireAdmin,
    handle((req, res) => {
      const { enabled, name, starts, ends } = req.body || {};
      if (
        typeof enabled !== 'boolean' ||
        (enabled &&
          (typeof name !== 'string' ||
            !name.trim() ||
            name.length > 24 ||
            !Number.isSafeInteger(starts) ||
            !Number.isSafeInteger(ends) ||
            ends <= starts ||
            ends <= Date.now()))
      )
        reject(400, '请填写赛季名称、开始和结束时间');
      write(() => {
        db.exec('UPDATE battle_seasons SET enabled=0 WHERE enabled=1');
        if (enabled)
          db.prepare('INSERT INTO battle_seasons(name,starts,ends,enabled) VALUES(?,?,?,1)').run(
            name.trim(),
            starts,
            ends,
          );
      });
      res.json(settings());
    }),
  );
}
module.exports = { init, allowed, admin };
