// 空板安装已经写完固件、尚未提交分区表时，清空浏览器后仍可只提交分区表。
'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {md5,table,liteEntries} = require('./helpers/device-backup-fixtures');

test('谷仓空板仅在全部固件匹配、玩家区为空时提交分区表', async () => {
  const {prepareFlash} = await import('../public/debug-builds/migration.mjs');
  const {inspectMigrationState} = await import('../public/debug-builds/migration-state.mjs');
  const entries = liteEntries('new').map(entry => {
    if (entry.label === 'resources') return {...entry,size:entry.size+0x1000000};
    if (entry.label === 'coredump') return {...entry,offset:entry.offset+0x1000000};
    return entry;
  });
  const tableImage = {address:0x8000,data:table(entries).subarray(0,0xc00)};
  const firmware = [0,0xf000,0x20000,0x320000,0x710000].map(address => ({
    address, data:Buffer.alloc(address === 0x710000 ? 0x18e0000 : 32,65),
  }));
  const images = [tableImage,...firmware];
  const flash = Buffer.alloc(32*1048576,255);
  for (const {address,data} of firmware) flash.set(data,address);
  const journal = {get:async()=>undefined,phase:async()=>undefined};
  const io = {
    identity:async()=>({family:'ESP32-S3',flashSize:flash.length,mac:'12:34:56:78:9a:bc'}),
    read:async(at,size)=>flash.slice(at,at+size),
    digest:async(at,size)=>md5(flash.subarray(at,at+size)),
  };
  const prepare = () => prepareFlash({device:'sdgoods',io,md5,images,journal,finishBlankInstall:true});
  for (const length of [0,41]) {
    flash.fill(255,0x8000,0x9000);
    flash.set(tableImage.data.subarray(0,length),0x8000);
    assert.equal((await inspectMigrationState(io,md5,journal)).state,'uncertain');
    for (const address of [0x9000,0x620000,0x640000,0xf20000,0x1e20000,0x20000,0x320000]) {
      flash[address] ^= 1;
      await assert.rejects(prepare);
      flash[address] ^= 1;
    }
    const plan = await prepare();
    assert.deepEqual(plan.images,[tableImage]);
    await assert.rejects(() => plan.finish());
    flash.set(tableImage.data,tableImage.address);
    await plan.finish();
    await assert.rejects(prepare);
  }
  flash.fill(255,0x8000,0x9000);
  flash[0x8000] = 0;
  await assert.rejects(prepare);
});
