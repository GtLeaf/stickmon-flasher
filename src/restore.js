'use strict';
/**
 * 内容级数据库恢复（启动自愈）：补 restoreDb 覆盖不到的场景。
 *
 * 背景：restoreDb 只在「本地库文件缺失/为空」时从对象存储恢复，本地已有库一律以本地为准。
 * 首启早于第一个远端备份的环境（如线上发布机），本地库从播种那一刻起就永远跳过恢复——
 * 之后任何环境上传的固件/广告都不会出现在它的列表里，且它自己播种的轮播可能因启动中断
 * 留下断链引用（DB 有行、对象存储无文件）。
 *
 * 策略：启动时若本地库没有任何固件与广告、且未做过内容恢复（settings 幂等标记），则从
 * 最新 DB 备份把 firmwares / ads / slides 三表内容补进本地库：
 *   - 保留本地 settings（admin_hash 等）与 sessions，不改口令、不掉会话；
 *   - slides 整表替换（触发条件保证本地只剩播种数据/断链残缺，不丢用户内容）；
 *   - firmwares / ads 按主键 INSERT OR REPLACE；
 *   - 成功后调度一次备份，让补齐后的本地库成为最新远端快照（后续数据卷清空可整体恢复）。
 * 依赖（fetchLatest / backup）由调用方注入，便于测试与解耦；本模块不读环境变量。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { getSetting, setSetting } = require('./db');

/** settings 表幂等标记：内容级恢复每个库只自动执行一次（值为完成时间戳） */
const MARKER_KEY = 'content_restore_done';

/** 读取备份库三表内容（备份是 checkpoint 过的自包含单文件快照，落到临时文件只读打开） */
function readBackupRows(buf) {
  const tmpPath = path.join(os.tmpdir(), `flasher-restore-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
  fs.writeFileSync(tmpPath, buf);
  let src = null;
  try {
    src = new DatabaseSync(tmpPath, { readOnly: true });
    const firmwares = src.prepare(
      'SELECT id, name, version, notes, image, files, chip, downloads, created_at, updated_at FROM firmwares ORDER BY created_at'
    ).all();
    const ads = src.prepare(
      'SELECT id, file, title, note, link, side, sort, enabled, created_at FROM ads ORDER BY sort, created_at'
    ).all();
    const slides = src.prepare(
      'SELECT id, file, sort, created_at FROM slides ORDER BY sort, created_at'
    ).all();
    return { firmwares, ads, slides };
  } finally {
    try { if (src) src.close(); } catch { /* 忽略 */ }
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.rmSync(tmpPath + suffix, { force: true }); } catch { /* 忽略 */ }
    }
  }
}

/**
 * 内容级恢复入口。opts：
 *   - fetchLatest: async () => ({ key, buf } | null)  拉最新备份内容
 *   - backup:      (dbPath) => void                   恢复成功后调度一次本地库备份
 *   - dbPath:      string                             本地库路径（传给 backup）
 * 返回 { skipped } 或 { restored: { firmwares, ads, slides }, from }；任何失败都不抛出，不影响启动。
 */
async function restoreContentFromBackup(db, opts) {
  try {
    if (getSetting(db, MARKER_KEY)) return { skipped: 'marker' };

    // 本地已有固件/广告内容 → 正常运行环境，绝不动
    const fwCount = db.prepare('SELECT COUNT(*) AS n FROM firmwares').get().n;
    const adCount = db.prepare('SELECT COUNT(*) AS n FROM ads').get().n;
    if (fwCount > 0 || adCount > 0) return { skipped: 'has-content' };

    const latest = await opts.fetchLatest();
    if (!latest || !latest.buf) return { skipped: 'no-backup' };

    const rows = readBackupRows(latest.buf);
    if (!rows.firmwares.length && !rows.ads.length && !rows.slides.length) {
      return { skipped: 'backup-empty' };
    }

    db.exec('BEGIN');
    try {
      db.exec('DELETE FROM slides');
      const insSlide = db.prepare('INSERT INTO slides (id, file, sort, created_at) VALUES (?, ?, ?, ?)');
      for (const r of rows.slides) insSlide.run(r.id, r.file, r.sort, r.created_at);

      const insFw = db.prepare(
        'INSERT OR REPLACE INTO firmwares (id, name, version, notes, image, files, chip, downloads, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      );
      for (const r of rows.firmwares) {
        insFw.run(r.id, r.name, r.version, r.notes, r.image, r.files, r.chip, r.downloads, r.created_at, r.updated_at);
      }

      const insAd = db.prepare(
        'INSERT OR REPLACE INTO ads (id, file, title, note, link, side, sort, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      );
      for (const r of rows.ads) {
        insAd.run(r.id, r.file, r.title, r.note, r.link, r.side, r.sort, r.enabled, r.created_at);
      }

      setSetting(db, MARKER_KEY, String(Date.now()));
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* 忽略 */ }
      throw e;
    }

    console.log(
      `[restore] 内容级恢复完成：固件 ${rows.firmwares.length} / 广告 ${rows.ads.length} / 轮播 ${rows.slides.length}（来自备份 ${latest.key}）`
    );
    if (opts.backup && opts.dbPath) {
      try { opts.backup(opts.dbPath); } catch (e) { console.warn('[restore] 恢复后调度备份失败:', e.message); }
    }
    return {
      restored: { firmwares: rows.firmwares.length, ads: rows.ads.length, slides: rows.slides.length },
      from: latest.key,
    };
  } catch (e) {
    console.warn('[restore] 内容级恢复失败（不影响启动）:', e.message);
    return { skipped: 'error', error: e.message };
  }
}

module.exports = { restoreContentFromBackup, MARKER_KEY };
