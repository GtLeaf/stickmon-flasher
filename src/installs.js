'use strict';
const crypto = require('node:crypto');

function init(db) {
  const add = (table, name, type) => {
    if (!db.prepare('PRAGMA table_info(' + table + ')').all().some(c => c.name === name)) {
      db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + name + ' ' + type);
    }
  };
  add('games', 'legacy_downloads', 'INTEGER');
  add('games', 'install_count', 'INTEGER NOT NULL DEFAULT 0');
  add('firmwares', 'install_count', 'INTEGER NOT NULL DEFAULT 0');
  add('firmwares', 'published_at', 'INTEGER');
  // 服务重启不应使刷到一半的回执失效。密钥与站点配置保存在同一个库。
  db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES('install_receipt_key',?)")
    .run(crypto.randomBytes(32).toString('hex'));
  // 保留当时的归属，删除版本或设备不应抹掉作品的刷入历史。不保存设备标识。
  db.exec(`
    CREATE TABLE IF NOT EXISTS firmware_installs (
      attempt_id TEXT PRIMARY KEY, game_id TEXT NOT NULL, device_id TEXT NOT NULL,
      firmware_id TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_install_game ON firmware_installs(game_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_firmware_publish ON firmwares(game_id, device_id, release_status, published_at DESC);
    CREATE TRIGGER IF NOT EXISTS firmware_publish_time AFTER UPDATE OF release_status ON firmwares
      WHEN NEW.release_status='published' AND OLD.release_status!='published'
      BEGIN UPDATE firmwares SET published_at=NEW.updated_at WHERE id=NEW.id; END;
  `);
}

// 必须在内容恢复和旧固件归属补齐之后执行。NULL 是未迁移标志，0 也是有效快照。
function backfill(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const releases = db.prepare("UPDATE firmwares SET published_at=created_at WHERE release_status='published' AND published_at IS NULL").run();
    const games = db.prepare(`UPDATE games SET legacy_downloads=(
      SELECT COALESCE(SUM(downloads),0) FROM firmwares
      WHERE game_id=games.id AND release_status='published'
    ) WHERE legacy_downloads IS NULL`).run();
    db.exec('COMMIT');
    return releases.changes + games.changes;
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

// 清单响应签发一次性回执，只接受本站近期发出的对应版本。回执不代表硬件证明。
function ticket(db, firmwareId, id, time = Date.now()) {
  const key = db.prepare("SELECT value FROM settings WHERE key='install_receipt_key'").get().value;
  const signature = crypto.createHmac('sha256',key).update(JSON.stringify([firmwareId,id,time])).digest('hex');
  return [id,time,signature].join('.');
}

function record(db, firmwareId, receipt) {
  if (typeof receipt !== 'string' || !/^[a-f0-9-]{36}\.[1-9]\d{12}\.[a-f0-9]{64}$/.test(receipt)) return null;
  const [id, date] = receipt.split('.');
  if (Date.now() - Number(date) > 2*3600*1000 ||
      !crypto.timingSafeEqual(Buffer.from(receipt),Buffer.from(ticket(db,firmwareId,id,Number(date))))) return null;
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare(`SELECT f.game_id, f.device_id FROM firmwares f
      JOIN games g ON g.id=f.game_id AND g.enabled=1
      JOIN devices d ON d.id=f.device_id AND d.enabled=1
      JOIN combos c ON c.game_id=g.id AND c.device_id=d.id AND c.enabled=1
      WHERE f.id=? AND f.release_status='published'`).get(firmwareId);
    if (!row) { db.exec('ROLLBACK'); return null; }
    const added = db.prepare(`INSERT INTO firmware_installs(attempt_id,game_id,device_id,firmware_id,created_at)
      VALUES (?,?,?,?,?) ON CONFLICT(attempt_id) DO NOTHING`).run(id,row.game_id,row.device_id,firmwareId,Date.now()).changes;
    if (added) {
      db.prepare('UPDATE games SET install_count=install_count+1 WHERE id=?').run(row.game_id);
      db.prepare('UPDATE firmwares SET install_count=install_count+1 WHERE id=?').run(firmwareId);
    }
    const {total} = db.prepare('SELECT COALESCE(legacy_downloads,0)+install_count AS total FROM games WHERE id=?').get(row.game_id);
    db.exec('COMMIT');
    return {added: Boolean(added), total};
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

module.exports = {init,backfill,ticket,record};
