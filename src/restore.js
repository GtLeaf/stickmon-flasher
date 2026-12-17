'use strict';
/**
 * 内容级数据库恢复（启动自愈）：补 restoreDb 覆盖不到的场景。v2：内容感知选备份。
 *
 * 背景（两个坑，v1 只解决了第一个）：
 * 1) restoreDb 只在「本地库文件缺失/为空」时从对象存储恢复，本地已有库一律以本地为准。
 *    首启早于第一个远端备份的环境（如线上发布机），本地库从播种那一刻起就永远跳过恢复——
 *    之后任何环境上传的固件/广告都不会出现在它的列表里。
 * 2) v1 与 restoreDb 都只取「最新」一份备份。线上 2026-09-03 事故：发布机 /tmp 随每次部署清空，
 *    某次拉到一份内容为空（0 固件 0 广告）的最新备份后，v1 把空内容恢复进库、**还调度了一次
 *    空备份上传**——空备份每部署一次多一份，把含固件的旧备份挤出 MAX_DB_BACKUPS 保留窗口，
 *    形成灾难正反馈。
 *
 * v2 策略：启动时若本地库没有任何固件与广告、且未做过内容恢复（settings 幂等标记），则把
 * 备份按时间戳**从新到旧逐份扫描**（上限 MAX_SCAN 份），第一份「有固件或广告」的胜出：
 *   - 保留本地 settings（admin_hash 等）与 sessions，不改口令、不掉会话；
 *   - slides 整表替换（触发条件保证本地只剩播种数据/断链残缺，不丢用户内容）；
 *   - firmwares / ads 按主键 INSERT OR REPLACE；
 *   - 只有真的补进了内容才调度备份（恢复 0 内容绝不再产备份，掐断空备份积压）；
 *   - 所有备份均无内容时也设标记：避免每次部署全量重扫；后续在本地或本环境上传新固件
 *     会直接进入本地库/最新备份，不再依赖内容恢复。
 * 标记键带 v2 后缀：v1 的 content_restore_done 在线上已被空备份误置，必须失效。
 * 依赖（listBackups / fetchBackup / backup）由调用方注入，便于测试与解耦；本模块不读环境变量。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { getSetting, setSetting } = require('./db');

/** settings 表幂等标记：内容级恢复每个库只自动执行一次（值为完成时间戳）。v2 后缀使 v1 误置标记失效 */
const MARKER_KEY = 'content_restore_done_v2';

/** 备份扫描上限：每份备份约 50KB，10 份以内逐份读的启动开销可忽略，又能覆盖「最新空、次新有」的常见断层 */
const MAX_SCAN = 10;

/** 读取备份库三表内容（备份是 checkpoint 过的自包含单文件快照，落到临时文件只读打开） */
function readBackupRows(buf) {
  const tmpPath = path.join(os.tmpdir(), `flasher-restore-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
  fs.writeFileSync(tmpPath, buf);
  let src = null;
  try {
    src = new DatabaseSync(tmpPath, { readOnly: true });
    const rows = {};
    for (const table of ['games', 'devices', 'combos', 'simulators', 'firmwares', 'firmware_installs', 'firmware_test_links', 'ads', 'slides', 'ota_releases', 'ota_channels']) {
      const exists = src.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
      rows[table] = exists ? src.prepare(`SELECT * FROM ${table}`).all() : [];
    }
    rows.ota_settings = src.prepare("SELECT key,value FROM settings WHERE key LIKE 'ota_high_%'").all();
    return rows;
  } finally {
    try { if (src) src.close(); } catch { /* 忽略 */ }
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.rmSync(tmpPath + suffix, { force: true }); } catch { /* 忽略 */ }
    }
  }
}

/**
 * 内容级恢复入口。opts：
 *   - listBackups: async () => [{ key }]        备份列表（按时间戳新→旧排序）
 *   - fetchBackup: async (key) => Buffer        读取指定备份内容
 *   - backup:      (dbPath) => void             恢复成功后调度一次本地库备份
 *   - dbPath:      string                       本地库路径（传给 backup）
 * 返回 { skipped } 或 { restored: { firmwares, ads, slides }, from }；任何失败都不抛出，不影响启动。
 */
async function restoreContentFromBackup(db, opts) {
  try {
    // 本地已有固件/广告内容 → 正常运行环境，绝不动（本地内容永远优先于任何远端备份）
    const fwCount = db.prepare('SELECT COUNT(*) AS n FROM firmwares').get().n;
    const adCount = db.prepare('SELECT COUNT(*) AS n FROM ads').get().n;
    if (fwCount > 0 || adCount > 0) return { skipped: 'has-content' };

    if (getSetting(db, MARKER_KEY)) return { skipped: 'marker' };

    const backups = await opts.listBackups();
    if (!backups || !backups.length) return { skipped: 'no-backup' };

    // 从新到旧扫描，第一份有固件或广告的备份胜出（防「最新备份恰好是空的」断层）
    const scanList = backups.slice(0, MAX_SCAN);
    let chosen = null;
    for (const b of scanList) {
      try {
        const buf = await opts.fetchBackup(b.key);
        const rows = readBackupRows(buf);
        console.log(
          `[restore] 扫描备份 ${b.key}：固件 ${rows.firmwares.length} / 广告 ${rows.ads.length} / 轮播 ${rows.slides.length}`
        );
        if (rows.firmwares.length > 0 || rows.ads.length > 0) {
          chosen = { key: b.key, rows };
          break;
        }
      } catch (e) {
        console.warn(`[restore] 读取备份 ${b.key} 失败，跳过:`, e.message);
      }
    }

    // 一份有内容的备份都没有：设标记终止后续扫描，且不产生任何新备份（掐断空备份积压）
    if (!chosen) {
      setSetting(db, MARKER_KEY, String(Date.now()));
      console.log(
        `[restore] 已扫描 ${scanList.length} 份备份均无固件/广告，标记完成；请在本环境 /admin 上传固件`
      );
      return { skipped: 'no-content-backup' };
    }

    const rows = chosen.rows;
    db.exec('BEGIN');
    try {
      db.exec('DELETE FROM slides');
      // 新备份连同游戏/设备关系及 OTA 通道恢复；老备份没有这些表仍可读取。
      if (rows.games.length) {
        db.exec('DELETE FROM firmware_installs; DELETE FROM ota_channels; DELETE FROM ota_releases; DELETE FROM firmware_test_links; DELETE FROM simulators; DELETE FROM combos; DELETE FROM devices; DELETE FROM games;');
      }
      for (const table of ['games', 'devices', 'combos', 'simulators', 'firmwares', 'firmware_installs', 'firmware_test_links', 'ads', 'slides', 'ota_releases', 'ota_channels']) {
        const local = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
        for (const row of rows[table]) {
          const columns = local.filter(c => Object.hasOwn(row, c));
          const insert = db.prepare(`INSERT OR REPLACE INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`);
          insert.run(...columns.map(c => row[c]));
        }
      }
      require('./firmware-artifact').backfillArtifacts(db);
      for (const row of rows.ota_settings) setSetting(db, row.key, row.value);
      if (rows.games.length) setSetting(db, 'schema_version', '2');

      setSetting(db, MARKER_KEY, String(Date.now()));
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* 忽略 */ }
      throw e;
    }

    console.log(
      `[restore] 内容级恢复完成：固件 ${rows.firmwares.length} / 广告 ${rows.ads.length} / 轮播 ${rows.slides.length}（来自备份 ${chosen.key}）`
    );
    // 只有真的补了内容才调度备份：让补齐后的库成为最新远端快照（后续数据卷清空可整体恢复）。
    // 恢复 0 内容的分支在上面已提前返回，绝不再产空备份。
    if (opts.backup && opts.dbPath) {
      try { opts.backup(opts.dbPath); } catch (e) { console.warn('[restore] 恢复后调度备份失败:', e.message); }
    }
    return {
      restored: { firmwares: rows.firmwares.length, ads: rows.ads.length, slides: rows.slides.length },
      from: chosen.key,
    };
  } catch (e) {
    console.warn('[restore] 内容级恢复失败（不影响启动）:', e.message);
    return { skipped: 'error', error: e.message };
  }
}

module.exports = { restoreContentFromBackup, MARKER_KEY };
