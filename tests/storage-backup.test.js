'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');

test('发布暂停延迟备份，失败回滚后只备份最终状态，备份时间戳保持递增', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stickmon-backup-lock-'));
  const dbPath = path.join(dir, 'live.db'), db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE release (status TEXT); INSERT INTO release VALUES ('draft')");
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const timers = new Map(), uploads = [];
  let timerId = 0, fail = false;
  class FakeStorage {
    async uploadFile(value) { if (fail) throw Error('offline'); uploads.push(value); return value.fileName; }
    async listFiles() { return { keys: [] }; }
  }
  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/storage.js'), 'utf8'), {
    module: mod, exports: mod.exports, process: { env: {} }, Buffer, console: { log() {}, warn() {} },
    require: name => name === 'coze-coding-dev-sdk' ? { S3Storage: FakeStorage } : require(name),
    setTimeout: fn => { const id = ++timerId; timers.set(id, fn); return id; },
    clearTimeout: id => timers.delete(id),
  });
  const storage = mod.exports;
  storage.scheduleBackup(dbPath); assert.equal(timers.size, 1);
  const resume = storage.pauseScheduledBackups(); assert.equal(timers.size, 0);
  db.exec("UPDATE release SET status='published'");
  storage.scheduleBackup(dbPath); assert.equal(timers.size, 0);
  fail = true; await assert.rejects(storage.backupNow(dbPath), /offline/);
  assert.equal(uploads.length, 0);
  db.exec("UPDATE release SET status='draft'"); fail = false;
  resume(); resume(); assert.equal(timers.size, 1);
  const [id, run] = timers.entries().next().value; timers.delete(id); await run();
  assert.equal(uploads.length, 1);
  const snapshotPath = path.join(dir, 'snapshot.db'); fs.writeFileSync(snapshotPath, uploads[0].fileContent);
  const snapshot = new DatabaseSync(snapshotPath); assert.equal(snapshot.prepare('SELECT status FROM release').get().status, 'draft'); snapshot.close();
  await storage.backupNow(dbPath);
  const timestamp = upload => Number(/flasher_(\d+)\.db/.exec(upload.fileName)[1]);
  assert.ok(timestamp(uploads[1]) > timestamp(uploads[0]));
});
