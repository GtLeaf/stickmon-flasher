'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {liteEntries,table,md5} = require('./helpers/device-backup-fixtures');

test('无浏览器记录时区分旧资源、搬了一部分的原始相册和已擦除的游戏区', async () => {
  const {inspectMigrationState} = await import('../public/debug-builds/migration-state.mjs');
  const {openMigrationJournal} = await import('../public/debug-builds/migration-journal.mjs');
  const journal = openMigrationJournal(null);
  const memory = Buffer.alloc(16*1024*1024,0xff);
  const chip = {mac:'02:11:22:33:44:55',flashSize:memory.length,family:'ESP32-S3'};
  const io = {identity:async()=>chip, read:async(at,size)=>memory.subarray(at,at+size)};
  const state = async () => (await inspectMigrationState(io,md5,journal)).state;
  assert.equal(await state(),'normal'); // 出厂空板
  memory.set(table(liteEntries('old')),0x8000);
  for (let block=0;block<0x900;block++) {
    memory.writeUInt16LE(0x429 ^ (0x900-block),0x620000+block*4096+252);
  }
  assert.equal(await state(),'normal');
  memory.fill(1,0x640000,0x641000); // 仅写了一页，还没有可识别的 WL 尾部。
  assert.equal(await state(),'uncertain');
  memory.fill(0xff,0x620000,0x621000); // 初始化新存档区时只擦除了一页。
  assert.equal(await state(),'uncertain');
  memory.fill(0xff,0x620000,0x640000);
  assert.equal(await state(),'uncertain');
  memory.set(table(liteEntries('new')),0x8000);
  assert.equal(await state(),'normal');
  // 无持久存储仍可读出普通设备状态，但不能开始一次新的持久迁移。
  await assert.rejects(journal.create(chip.mac,{}),/IndexedDB/);
});
