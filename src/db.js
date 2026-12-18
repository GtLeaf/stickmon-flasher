'use strict';
/** SQLite 存储层（node:sqlite 内置模块，Node >= 22.5） */

const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');
const { artifactSha256, backfillArtifacts } = require('./firmware-artifact');

function initDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS device_diagnostics (
      id INTEGER PRIMARY KEY,
      request_key TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      status TEXT NOT NULL,
      report TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token      TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    -- 玩家身份与后台管理员隔离，后续设备、队伍按稳定的玩家 ID 关联。
    CREATE TABLE IF NOT EXISTS player_accounts (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      nickname TEXT NOT NULL,
      avatar INTEGER NOT NULL DEFAULT 0 CHECK (avatar BETWEEN 0 AND 4),
      password_hash TEXT NOT NULL,
      recovery_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS player_devices (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES player_accounts(id) ON DELETE CASCADE,
      model TEXT NOT NULL,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_player_devices_owner ON player_devices(account_id);
    -- 一名玩家保留一支队伍，解绑掌机不删除账号里的队伍。
    CREATE TABLE IF NOT EXISTS player_teams (
      account_id TEXT PRIMARY KEY REFERENCES player_accounts(id) ON DELETE CASCADE,
      revision TEXT NOT NULL,
      device_id TEXT NOT NULL,
      device_name TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '我的对战队伍',
      members TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS player_sessions (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES player_accounts(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      device TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_player_sessions_account ON player_sessions(account_id);
    CREATE INDEX IF NOT EXISTS idx_player_sessions_expiry ON player_sessions(expires_at);
    CREATE TABLE IF NOT EXISTS firmwares (
      id         TEXT PRIMARY KEY,
      name       TEXT NOT NULL,
      version    TEXT NOT NULL,
      notes      TEXT NOT NULL DEFAULT '',
      image      TEXT,
      files      TEXT NOT NULL,          -- JSON: [{key, file, offset, size, sha256}]
      chip       TEXT NOT NULL DEFAULT 'ESP32-S3',
      downloads  INTEGER NOT NULL DEFAULT 0,
      release_status TEXT NOT NULL DEFAULT 'published', -- draft/beta/published/withdrawn
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_firmwares_created ON firmwares(created_at DESC);
    CREATE TABLE IF NOT EXISTS slides (
      id         TEXT PRIMARY KEY,
      file       TEXT NOT NULL,
      sort       INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ads (
      id         TEXT PRIMARY KEY,
      file       TEXT NOT NULL,
      title      TEXT NOT NULL DEFAULT '',
      note       TEXT NOT NULL DEFAULT '',
      link       TEXT NOT NULL DEFAULT '',
      side       TEXT NOT NULL DEFAULT 'right',
      sort       INTEGER NOT NULL,
      enabled    INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );
    -- 多游戏 × 多设备（schema v2）：固件与模拟器挂在「游戏 × 设备」组合上
    CREATE TABLE IF NOT EXISTS games (
      id          TEXT PRIMARY KEY,
      slug        TEXT NOT NULL UNIQUE,   -- URL/存储路径标识，创建后锁定
      name        TEXT NOT NULL,
      tagline     TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      cover       TEXT,                   -- 封面图对象 key（语义同 slides.file）
      sort        INTEGER NOT NULL DEFAULT 0,
      enabled     INTEGER NOT NULL DEFAULT 1,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS devices (
      id           TEXT PRIMARY KEY,
      slug         TEXT NOT NULL UNIQUE,  -- URL/存储路径标识，创建后锁定
      name         TEXT NOT NULL,
      vendor       TEXT NOT NULL DEFAULT '',
      chip_family  TEXT NOT NULL DEFAULT 'ESP32-S3',  -- esp-web-tools manifest chipFamily
      flash_mb     INTEGER NOT NULL DEFAULT 8,
      screen_desc  TEXT NOT NULL DEFAULT '',
      button_desc  TEXT NOT NULL DEFAULT '',
      image        TEXT,                  -- 设备图对象 key
      offsets_json TEXT NOT NULL,         -- 烧录偏移模板 {bootloader,partitions,boot_app0,firmware,littlefs}
      sort         INTEGER NOT NULL DEFAULT 0,
      enabled      INTEGER NOT NULL DEFAULT 1,
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS combos (
      game_id    TEXT NOT NULL REFERENCES games(id),
      device_id  TEXT NOT NULL REFERENCES devices(id),
      sort       INTEGER NOT NULL DEFAULT 0,
      enabled    INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (game_id, device_id)
    );
    CREATE TABLE IF NOT EXISTS simulators (
      game_id    TEXT NOT NULL,
      device_id  TEXT NOT NULL,
      dir        TEXT NOT NULL DEFAULT '',  -- 相对 public/sim/ 的子目录；空串 = 根目录（StickMon 现状）
      version    TEXT NOT NULL DEFAULT '',
      enabled    INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (game_id, device_id)
    );
  `);
  if (!db.prepare('PRAGMA table_info(device_diagnostics)').all().some(c => c.name === 'attempt')) {
    db.exec('ALTER TABLE device_diagnostics ADD COLUMN attempt INTEGER NOT NULL DEFAULT 0');
  }
  const trimDiagnostics = `DELETE FROM device_diagnostics WHERE id IN
    (SELECT id FROM device_diagnostics ORDER BY id DESC LIMIT -1 OFFSET 100)`;
  // 启动时清理旧库。此后的清理和每条新记录在同一 SQLite 写事务中完成。
  db.exec(`CREATE TRIGGER IF NOT EXISTS limit_device_diagnostics AFTER INSERT ON device_diagnostics
    BEGIN ${trimDiagnostics}; END;
    ${trimDiagnostics};`);
  // firmwares 是 CREATE IF NOT EXISTS 的老结构，game_id/device_id 两列靠 ALTER 补齐（幂等）：
  // 全新库与旧库统一走这条路径，避免维护两份建表语句
  const fwCols = db.prepare('PRAGMA table_info(firmwares)').all().map((c) => c.name);
  if (!fwCols.includes('game_id')) db.exec('ALTER TABLE firmwares ADD COLUMN game_id TEXT');
  if (!fwCols.includes('device_id')) db.exec('ALTER TABLE firmwares ADD COLUMN device_id TEXT');
  if (!fwCols.includes('release_status')) db.exec("ALTER TABLE firmwares ADD COLUMN release_status TEXT NOT NULL DEFAULT 'published'");
  if (!fwCols.includes('test_result')) db.exec("ALTER TABLE firmwares ADD COLUMN test_result TEXT NOT NULL DEFAULT 'none'");
  if (!fwCols.includes('test_notes')) db.exec("ALTER TABLE firmwares ADD COLUMN test_notes TEXT NOT NULL DEFAULT ''");
  db.exec(`
    CREATE TABLE IF NOT EXISTS firmware_test_links (
      id TEXT PRIMARY KEY,
      firmware_id TEXT NOT NULL REFERENCES firmwares(id),
      token_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_firmware_test_links_firmware ON firmware_test_links(firmware_id);
    CREATE INDEX IF NOT EXISTS idx_firmware_test_links_expiry ON firmware_test_links(expires_at);
  `);
  if (!fwCols.includes('artifact_sha256')) db.exec('ALTER TABLE firmwares ADD COLUMN artifact_sha256 TEXT');
  // 已有相同构建可能有独立的链接、统计和 OTA 记录，迁移只补指纹，保留所有 ID。
  db.exec('CREATE INDEX IF NOT EXISTS idx_firmware_artifact ON firmwares(game_id,device_id,artifact_sha256)');
  backfillArtifacts(db);
  require('./installs').init(db);
  require('./ota').initOtaSchema(db);
  // 定期清理过期 session
  setInterval(() => {
    try {
      db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
    } catch { /* 忽略清理失败 */ }
  }, 10 * 60 * 1000).unref();
  require('./battle-access').init(db);
  return db;
}

function rowToFirmware(row) {
  if (!row) return null;
  const files = JSON.parse(row.files);
  return {
    id: row.id,
    name: row.name,
    version: row.version,
    notes: row.notes,
    image: row.image,
    artifactSha256: row.artifact_sha256,
    chip: row.chip,
    gameId: row.game_id || null,
    deviceId: row.device_id || null,
    downloads: row.downloads, installCount: row.install_count, publishedAt: row.published_at,
    releaseStatus: row.release_status || 'published',
    testResult: row.test_result || 'none',
    testNotes: row.test_notes || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    totalSize: files.reduce((s, f) => s + f.size, 0),
    files,
  };
}

function listFirmwares(db) {
  const rows = db.prepare('SELECT * FROM firmwares ORDER BY created_at DESC, rowid DESC').all();
  return rows.map(rowToFirmware);
}

function listFirmwaresByCombo(db, gameId, deviceId) {
  const rows = db.prepare('SELECT * FROM firmwares WHERE game_id = ? AND device_id = ? ORDER BY COALESCE(published_at, created_at) DESC, created_at DESC, id DESC')
    .all(gameId, deviceId);
  return rows.map(rowToFirmware);
}

// 作品、设备封面和固件列表共用发布顺序。首页只取摘要，不反序列化每个固件的完整文件清单。
function listPublicReleaseImages(db, gameId) {
  return db.prepare(`SELECT f.id, f.device_id AS deviceId, f.image IS NOT NULL AND f.image != '' AS hasImage
    FROM firmwares f
    JOIN combos c ON c.game_id=f.game_id AND c.device_id=f.device_id AND c.enabled=1
    JOIN devices d ON d.id=f.device_id AND d.enabled=1
    WHERE f.game_id=? AND f.release_status='published'
    ORDER BY COALESCE(f.published_at, f.created_at) DESC, f.created_at DESC, f.id DESC`).all(gameId);
}

function getFirmware(db, id) {
  return rowToFirmware(db.prepare('SELECT * FROM firmwares WHERE id = ?').get(id));
}

function insertFirmware(db, fw) {
  db.prepare(`
    INSERT INTO firmwares (id, name, version, notes, image, files, chip, game_id, device_id, release_status, created_at, updated_at, published_at, artifact_sha256)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(fw.id, fw.name, fw.version, fw.notes, fw.image, JSON.stringify(fw.files),
    fw.chip || 'ESP32-S3', fw.gameId || null, fw.deviceId || null,
    fw.releaseStatus || 'published', fw.createdAt, fw.updatedAt,
    (fw.releaseStatus || 'published') === 'published' ? fw.publishedAt ?? fw.createdAt : null, artifactSha256(fw.files));
}

function updateFirmwareMeta(db, id, { name, version, notes, releaseStatus }) {
  if (releaseStatus === undefined) {
    db.prepare('UPDATE firmwares SET name = ?, version = ?, notes = ?, updated_at = ? WHERE id = ?')
      .run(name, version, notes, Date.now(), id);
  } else {
    db.prepare('UPDATE firmwares SET name = ?, version = ?, notes = ?, release_status = ?, updated_at = ? WHERE id = ?')
      .run(name, version, notes, releaseStatus, Date.now(), id);
  }
}

function updateFirmwareStatus(db, id, releaseStatus) {
  db.prepare('UPDATE firmwares SET release_status = ?, updated_at = ? WHERE id = ?')
    .run(releaseStatus, Date.now(), id);
}

function listFirmwareTestLinks(db, firmwareId) {
  return db.prepare(`SELECT id, firmware_id AS firmwareId, created_at AS createdAt,
      expires_at AS expiresAt, revoked_at AS revokedAt
    FROM firmware_test_links WHERE firmware_id = ? ORDER BY created_at DESC`).all(firmwareId);
}

function getFirmwareTestLinkByTokenHash(db, tokenHash) {
  return db.prepare(`SELECT id, firmware_id AS firmwareId, created_at AS createdAt,
      expires_at AS expiresAt, revoked_at AS revokedAt
    FROM firmware_test_links
    WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?`).get(tokenHash, Date.now());
}

function insertFirmwareTestLink(db, { id, firmwareId, tokenHash, createdAt, expiresAt }) {
  db.prepare(`INSERT INTO firmware_test_links
    (id, firmware_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`)
    .run(id, firmwareId, tokenHash, createdAt, expiresAt);
}

function revokeFirmwareTestLink(db, id, firmwareId) {
  return db.prepare('UPDATE firmware_test_links SET revoked_at = ? WHERE id = ? AND firmware_id = ? AND revoked_at IS NULL')
    .run(Date.now(), id, firmwareId).changes > 0;
}

function deleteFirmware(db, id) {
  db.prepare('DELETE FROM firmware_test_links WHERE firmware_id = ?').run(id);
  db.prepare('DELETE FROM firmwares WHERE id = ?').run(id);
}

function bumpDownloads(db, id, n) {
  db.prepare('UPDATE firmwares SET downloads = downloads + ? WHERE id = ?').run(n, id);
}

function findArtifact(db, gameId, deviceId, digest) {
  if (!digest) return null;
  return rowToFirmware(db.prepare(`SELECT * FROM firmwares
    WHERE game_id=? AND device_id=? AND artifact_sha256=?
    ORDER BY CASE release_status WHEN 'published' THEN 0 WHEN 'beta' THEN 1 WHEN 'draft' THEN 2 ELSE 3 END,
      created_at DESC, rowid DESC LIMIT 1`).get(gameId,deviceId,digest));
}

function versionLocked(db, gameId, deviceId, version, exceptId = '') {
  return !!db.prepare(`SELECT 1 FROM firmwares WHERE game_id=? AND device_id=? AND version=? AND id<>?
    AND (published_at IS NOT NULL OR release_status='published') LIMIT 1`).get(gameId,deviceId,version,exceptId);
}

function otherBetas(db, {gameId, deviceId, version, id = ''}) {
  return db.prepare(`SELECT * FROM firmwares WHERE game_id=? AND device_id=? AND version=?
    AND id<>? AND release_status='beta' ORDER BY created_at DESC, rowid DESC`)
    .all(gameId,deviceId,version,id).map(rowToFirmware);
}

/** 曾正式发布的版本即使撤回也不复用。内测与草稿不推动版本号。 */
function suggestNextVersion(db, gameId, deviceId) {
  const scoped = gameId && deviceId;
  const releases = db.prepare(`SELECT version FROM firmwares
    WHERE (published_at IS NOT NULL OR release_status='published')
    ${scoped ? 'AND game_id=? AND device_id=?' : ''}
    ORDER BY COALESCE(published_at,created_at) DESC, created_at DESC, rowid DESC`)
    .all(...(scoped ? [gameId,deviceId] : []));
  const taken = new Set(releases.map(row => row.version));
  if (!taken.size) return '0.1.0';
  // 恢复较早的正式版本后，跳过已经用过的版本号。
  for (const version of taken) {
    const match = /^(\d+\.\d+\.)(\d+)(.*)$/.exec(version.trim());
    if (!match) continue;
    let patch = BigInt(match[2]);
    let next;
    do { next = match[1] + (++patch) + match[3]; } while (taken.has(next));
    return next.length <= 32 ? next : '';
  }
  return '';
}

module.exports = {
  initDb, findArtifact, versionLocked, otherBetas, listFirmwares, listFirmwaresByCombo, listPublicReleaseImages, getFirmware, insertFirmware,
  updateFirmwareMeta, updateFirmwareStatus, listFirmwareTestLinks, getFirmwareTestLinkByTokenHash,
  insertFirmwareTestLink, revokeFirmwareTestLink, deleteFirmware, bumpDownloads, suggestNextVersion,
  listSlides, insertSlide, getSlide, deleteSlide, swapSlideOrder,
  listAds, listEnabledAds, insertAd, getAd, updateAdMeta, deleteAd,
  getSetting, setSetting,
  listGames, getGame, getGameBySlug, insertGame, updateGame, deleteGame,
  countGameRefs,
  listDevices, getDevice, getDeviceBySlug, insertDevice, updateDevice, deleteDevice,
  countDeviceRefs,
  listCombos, getCombo, getComboBySlugs, upsertCombo, updateCombo, deleteCombo,
  listCombosByGame, countFirmwaresByCombo, hasSimulator,
  listSimulators, getSimulator, upsertSimulator, setSimulatorEnabled, listSimulatorMatrix,
  migrateToV2,
};

// ---------- 首页轮播图 ----------

function listSlides(db) {
  return db.prepare('SELECT id, file, sort, created_at AS createdAt FROM slides ORDER BY sort ASC, created_at ASC').all();
}

function insertSlide(db, { id, file }) {
  const max = db.prepare('SELECT COALESCE(MAX(sort), 0) AS m FROM slides').get().m;
  db.prepare('INSERT INTO slides (id, file, sort, created_at) VALUES (?, ?, ?, ?)')
    .run(id, file, max + 1, Date.now());
}

function getSlide(db, id) {
  return db.prepare('SELECT id, file, sort FROM slides WHERE id = ?').get(id);
}

function deleteSlide(db, id) {
  db.prepare('DELETE FROM slides WHERE id = ?').run(id);
}

/** 与相邻项交换顺序；dir = -1 上移 / +1 下移。返回是否发生交换 */
function swapSlideOrder(db, id, dir) {
  const cur = getSlide(db, id);
  if (!cur) return false;
  const neighbor = db.prepare(
    `SELECT id, sort FROM slides WHERE sort ${dir < 0 ? '<' : '>'} ? ORDER BY sort ${dir < 0 ? 'DESC' : 'ASC'} LIMIT 1`
  ).get(cur.sort);
  if (!neighbor) return false;
  db.prepare('UPDATE slides SET sort = ? WHERE id = ?').run(neighbor.sort, cur.id);
  db.prepare('UPDATE slides SET sort = ? WHERE id = ?').run(cur.sort, neighbor.id);
  return true;
}

// ---------- 通用设置项（settings 表） ----------

function getSetting(db, key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}

function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, value);
}

// ---------- 侧边广告位（二维码） ----------

function rowToAd(row) {
  if (!row) return null;
  return {
    id: row.id, file: row.file, title: row.title, note: row.note,
    link: row.link, side: row.side, sort: row.sort,
    enabled: !!row.enabled, createdAt: row.created_at,
  };
}

function listAds(db) {
  return db.prepare('SELECT * FROM ads ORDER BY sort ASC, created_at ASC').all().map(rowToAd);
}

function listEnabledAds(db) {
  return db.prepare('SELECT * FROM ads WHERE enabled = 1 ORDER BY sort ASC, created_at ASC').all().map(rowToAd);
}

function insertAd(db, { id, file, title, note, link, side }) {
  const max = db.prepare('SELECT COALESCE(MAX(sort), 0) AS m FROM ads').get().m;
  db.prepare('INSERT INTO ads (id, file, title, note, link, side, sort, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)')
    .run(id, file, title, note, link, side, max + 1, Date.now());
}

function getAd(db, id) {
  return rowToAd(db.prepare('SELECT * FROM ads WHERE id = ?').get(id));
}

function updateAdMeta(db, id, { title, note, link, side, enabled }) {
  db.prepare('UPDATE ads SET title = ?, note = ?, link = ?, side = ?, enabled = ? WHERE id = ?')
    .run(title, note, link, side, enabled ? 1 : 0, id);
}

function deleteAd(db, id) {
  db.prepare('DELETE FROM ads WHERE id = ?').run(id);
}

// ---------- 游戏（games） ----------

function rowToGame(row) {
  if (!row) return null;
  return {
    id: row.id, slug: row.slug, name: row.name, tagline: row.tagline,
    description: row.description, cover: row.cover, sort: row.sort,
    legacyDownloads: row.legacy_downloads ?? 0, installCount: row.install_count,
    enabled: !!row.enabled, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function listGames(db) {
  return db.prepare('SELECT * FROM games ORDER BY sort ASC, created_at ASC').all().map(rowToGame);
}

function getGame(db, id) {
  return rowToGame(db.prepare('SELECT * FROM games WHERE id = ?').get(id));
}

function getGameBySlug(db, slug) {
  return rowToGame(db.prepare('SELECT * FROM games WHERE slug = ?').get(slug));
}

function insertGame(db, g) {
  const now = Date.now();
  db.prepare(`
    INSERT INTO games (id, slug, name, tagline, description, cover, sort, enabled, created_at, updated_at, legacy_downloads)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
  `).run(g.id, g.slug, g.name, g.tagline || '', g.description || '', g.cover || null,
    g.sort ?? 0, g.enabled === false ? 0 : 1, now, now);
}

function updateGame(db, id, g) {
  db.prepare(`
    UPDATE games SET name = ?, tagline = ?, description = ?, cover = ?, sort = ?, enabled = ?, updated_at = ?
    WHERE id = ?
  `).run(g.name, g.tagline || '', g.description || '', g.cover ?? null,
    g.sort ?? 0, g.enabled ? 1 : 0, Date.now(), id);
}

function deleteGame(db, id) {
  db.prepare('DELETE FROM games WHERE id = ?').run(id);
}

/** 删除保护：返回游戏被引用的数量（组合数 / 固件数） */
function countGameRefs(db, id) {
  const combos = db.prepare('SELECT COUNT(*) AS n FROM combos WHERE game_id = ?').get(id).n;
  const firmwares = db.prepare('SELECT COUNT(*) AS n FROM firmwares WHERE game_id = ?').get(id).n;
  return { combos, firmwares };
}

// ---------- 设备（devices） ----------

function rowToDevice(row) {
  if (!row) return null;
  let offsets = {};
  try { offsets = JSON.parse(row.offsets_json); } catch { /* 脏数据按空模板处理 */ }
  return {
    id: row.id, slug: row.slug, name: row.name, vendor: row.vendor,
    chipFamily: row.chip_family, flashMb: row.flash_mb,
    screenDesc: row.screen_desc, buttonDesc: row.button_desc,
    image: row.image, offsets, sort: row.sort,
    enabled: !!row.enabled, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function listDevices(db) {
  return db.prepare('SELECT * FROM devices ORDER BY sort ASC, created_at ASC').all().map(rowToDevice);
}

function getDevice(db, id) {
  return rowToDevice(db.prepare('SELECT * FROM devices WHERE id = ?').get(id));
}

function getDeviceBySlug(db, slug) {
  return rowToDevice(db.prepare('SELECT * FROM devices WHERE slug = ?').get(slug));
}

function insertDevice(db, d) {
  const now = Date.now();
  db.prepare(`
    INSERT INTO devices (id, slug, name, vendor, chip_family, flash_mb, screen_desc, button_desc,
      image, offsets_json, sort, enabled, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(d.id, d.slug, d.name, d.vendor || '', d.chipFamily || 'ESP32-S3', d.flashMb ?? 8,
    d.screenDesc || '', d.buttonDesc || '', d.image || null,
    JSON.stringify(d.offsets || {}), d.sort ?? 0, d.enabled === false ? 0 : 1, now, now);
}

function updateDevice(db, id, d) {
  db.prepare(`
    UPDATE devices SET name = ?, vendor = ?, chip_family = ?, flash_mb = ?, screen_desc = ?,
      button_desc = ?, image = ?, offsets_json = ?, sort = ?, enabled = ?, updated_at = ?
    WHERE id = ?
  `).run(d.name, d.vendor || '', d.chipFamily || 'ESP32-S3', d.flashMb ?? 8,
    d.screenDesc || '', d.buttonDesc || '', d.image ?? null,
    JSON.stringify(d.offsets || {}), d.sort ?? 0, d.enabled ? 1 : 0, Date.now(), id);
}

function deleteDevice(db, id) {
  db.prepare('DELETE FROM devices WHERE id = ?').run(id);
}

/** 删除保护：返回设备被引用的数量（组合数 / 固件数） */
function countDeviceRefs(db, id) {
  const combos = db.prepare('SELECT COUNT(*) AS n FROM combos WHERE device_id = ?').get(id).n;
  const firmwares = db.prepare('SELECT COUNT(*) AS n FROM firmwares WHERE device_id = ?').get(id).n;
  return { combos, firmwares };
}

// ---------- 组合（combos：游戏 × 设备 适配关系） ----------

function rowToCombo(row) {
  if (!row) return null;
  return {
    gameId: row.game_id, deviceId: row.device_id,
    sort: row.sort, enabled: !!row.enabled, createdAt: row.created_at,
  };
}

function listCombos(db) {
  return db.prepare('SELECT * FROM combos ORDER BY sort ASC, created_at ASC').all().map(rowToCombo);
}

function getCombo(db, gameId, deviceId) {
  return rowToCombo(db.prepare('SELECT * FROM combos WHERE game_id = ? AND device_id = ?').get(gameId, deviceId));
}

/** 按 slug 对查组合（公开接口用）：组合启用 + 游戏启用 + 设备启用三者同时满足才返回 */
function getComboBySlugs(db, gameSlug, deviceSlug) {
  const row = db.prepare(`
    SELECT c.*, g.id AS gid, d.id AS did FROM combos c
    JOIN games g ON g.id = c.game_id
    JOIN devices d ON d.id = c.device_id
    WHERE g.slug = ? AND d.slug = ? AND c.enabled = 1 AND g.enabled = 1 AND d.enabled = 1
  `).get(gameSlug, deviceSlug);
  return rowToCombo(row);
}

function upsertCombo(db, { gameId, deviceId, sort = 0, enabled = true }) {
  db.prepare(`
    INSERT INTO combos (game_id, device_id, sort, enabled, created_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(game_id, device_id) DO UPDATE SET sort = excluded.sort, enabled = excluded.enabled
  `).run(gameId, deviceId, sort, enabled ? 1 : 0, Date.now());
}

function updateCombo(db, gameId, deviceId, { sort, enabled }) {
  db.prepare('UPDATE combos SET sort = ?, enabled = ? WHERE game_id = ? AND device_id = ?')
    .run(sort, enabled ? 1 : 0, gameId, deviceId);
}

function deleteCombo(db, gameId, deviceId) {
  db.prepare('DELETE FROM combos WHERE game_id = ? AND device_id = ?').run(gameId, deviceId);
}

/** 某游戏的组合列表（join 设备详情，公开/管理接口组装用） */
function listCombosByGame(db, gameId) {
  const rows = db.prepare(`
    SELECT c.*, d.id AS d_id, d.slug AS d_slug, d.name AS d_name, d.vendor AS d_vendor,
      d.chip_family AS d_chip_family, d.flash_mb AS d_flash_mb, d.screen_desc AS d_screen_desc,
      d.button_desc AS d_button_desc, d.image AS d_image, d.offsets_json AS d_offsets_json,
      d.sort AS d_sort, d.enabled AS d_enabled, d.created_at AS d_created_at, d.updated_at AS d_updated_at
    FROM combos c JOIN devices d ON d.id = c.device_id
    WHERE c.game_id = ?
    ORDER BY c.sort ASC, c.created_at ASC
  `).all(gameId);
  return rows.map((r) => ({
    gameId: r.game_id, deviceId: r.device_id, sort: r.sort, enabled: !!r.enabled, createdAt: r.created_at,
    device: rowToDevice({
      id: r.d_id, slug: r.d_slug, name: r.d_name, vendor: r.d_vendor,
      chip_family: r.d_chip_family, flash_mb: r.d_flash_mb, screen_desc: r.d_screen_desc,
      button_desc: r.d_button_desc, image: r.d_image, offsets_json: r.d_offsets_json,
      sort: r.d_sort, enabled: r.d_enabled, created_at: r.d_created_at, updated_at: r.d_updated_at,
    }),
  }));
}

function countFirmwaresByCombo(db, gameId, deviceId) {
  return db.prepare('SELECT COUNT(*) AS n FROM firmwares WHERE game_id = ? AND device_id = ?').get(gameId, deviceId).n;
}

function hasSimulator(db, gameId, deviceId) {
  return !!db.prepare('SELECT 1 FROM simulators WHERE game_id = ? AND device_id = ? AND enabled = 1').get(gameId, deviceId);
}

// ---------- 模拟器（simulators：每组合最多一套） ----------

function rowToSimulator(row) {
  if (!row) return null;
  return {
    gameId: row.game_id, deviceId: row.device_id, dir: row.dir,
    version: row.version, enabled: !!row.enabled, updatedAt: row.updated_at,
  };
}

function listSimulators(db) {
  return db.prepare('SELECT * FROM simulators').all().map(rowToSimulator);
}

function getSimulator(db, gameId, deviceId) {
  return rowToSimulator(db.prepare('SELECT * FROM simulators WHERE game_id = ? AND device_id = ?').get(gameId, deviceId));
}

function upsertSimulator(db, { gameId, deviceId, dir = '', version = '', enabled = true }) {
  db.prepare(`
    INSERT INTO simulators (game_id, device_id, dir, version, enabled, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(game_id, device_id) DO UPDATE SET
      dir = excluded.dir, version = excluded.version, enabled = excluded.enabled, updated_at = excluded.updated_at
  `).run(gameId, deviceId, dir, version, enabled ? 1 : 0, Date.now());
}

function setSimulatorEnabled(db, gameId, deviceId, enabled) {
  db.prepare('UPDATE simulators SET enabled = ?, updated_at = ? WHERE game_id = ? AND device_id = ?')
    .run(enabled ? 1 : 0, Date.now(), gameId, deviceId);
}

/** 模拟器矩阵（管理端 Tab）：全部组合 × 模拟器状态 × 固件计数 */
function listSimulatorMatrix(db) {
  return db.prepare(`
    SELECT c.game_id, c.device_id, c.enabled AS combo_enabled,
      g.slug AS game_slug, g.name AS game_name,
      d.slug AS device_slug, d.name AS device_name,
      s.dir AS sim_dir, s.version AS sim_version, s.enabled AS sim_enabled, s.updated_at AS sim_updated_at,
      (SELECT COUNT(*) FROM firmwares f WHERE f.game_id = c.game_id AND f.device_id = c.device_id) AS firmware_count
    FROM combos c
    JOIN games g ON g.id = c.game_id
    JOIN devices d ON d.id = c.device_id
    LEFT JOIN simulators s ON s.game_id = c.game_id AND s.device_id = c.device_id
    ORDER BY g.sort ASC, c.sort ASC
  `).all().map((r) => ({
    gameId: r.game_id, deviceId: r.device_id, comboEnabled: !!r.combo_enabled,
    gameSlug: r.game_slug, gameName: r.game_name,
    deviceSlug: r.device_slug, deviceName: r.device_name,
    firmwareCount: r.firmware_count,
    simulator: (r.sim_dir !== null && r.sim_dir !== undefined)
      ? { dir: r.sim_dir, version: r.sim_version, enabled: !!r.sim_enabled, updatedAt: r.sim_updated_at }
      : null,
  }));
}

// ---------- schema v2 迁移：播种默认游戏/设备/组合，存量固件挂载 ----------

/**
 * 把存量单游戏单设备的库升级为多游戏多设备结构（幂等，由 schema_version 控制）：
 * 1. 播种默认游戏 stickmon + 默认设备 sticks3（偏移模板用启动时解析的 partitions.csv 结果）
 * 2. 建默认组合，全部未挂载固件挂到默认组合
 * 3. simulatorDir 非 null 时登记默认组合的模拟器（dir 为相对 public/sim/ 的子目录，'' = 根目录）
 * 返回 { gameId, deviceId } 或 null（已迁移过）。
 */
function migrateToV2(db, { defaultOffsets, simulatorDir }) {
  const version = Number(getSetting(db, 'schema_version') || '1');
  if (version >= 2) return null;
  let game = getGameBySlug(db, 'stickmon');
  if (!game) {
    game = { id: crypto.randomUUID() };
    insertGame(db, {
      id: game.id, slug: 'stickmon',
      name: 'StickMon 电子宠物机',
      tagline: '一只住在小屏幕里的像素宠物',
      description: '',
    });
  }
  let device = getDeviceBySlug(db, 'sticks3');
  if (!device) {
    device = { id: crypto.randomUUID() };
    insertDevice(db, {
      id: device.id, slug: 'sticks3',
      name: 'StickS3', vendor: '',
      chipFamily: 'ESP32-S3', flashMb: 8,
      screenDesc: '', buttonDesc: '',
      offsets: defaultOffsets,
    });
  }
  upsertCombo(db, { gameId: game.id, deviceId: device.id, sort: 0, enabled: true });
  const attached = db.prepare('UPDATE firmwares SET game_id = ?, device_id = ? WHERE game_id IS NULL OR device_id IS NULL')
    .run(game.id, device.id).changes;
  if (attached) db.prepare('UPDATE games SET legacy_downloads=NULL WHERE id=?').run(game.id);
  if (simulatorDir !== null && simulatorDir !== undefined) {
    upsertSimulator(db, { gameId: game.id, deviceId: device.id, dir: simulatorDir, enabled: true });
  }
  setSetting(db, 'schema_version', '2');
  console.log(`[db] schema v2 迁移完成：默认组合 stickmon × sticks3，挂载存量固件 ${attached} 条`);
  return { gameId: game.id, deviceId: device.id };
}
