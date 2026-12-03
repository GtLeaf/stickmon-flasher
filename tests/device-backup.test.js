'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const C = require('../public/device-backup-core');
const F = require('./helpers/device-backup-fixtures');

test('新旧 V2 slug 共用备份入口，自定义设备使用服务端能力，其他设备隐藏', () => {
  const combo = slug => ({ game: { slug: 'stickmon' }, device: { slug } });
  for (const slug of [C.DEVICE, 'waves-amoled-1.8']) assert.equal(C.supportsCombo(combo(slug)), true);
  for (const slug of ['sticks3', 'waveshare-amoled-1-8-v1', 'unknown']) assert.equal(C.supportsCombo(combo(slug)), false);
  assert.equal(C.supportsCombo({ ...combo('custom-v2'), capabilities: { deviceBackup: true } }), true);
  assert.equal(C.supportsCombo({ ...combo(C.DEVICE), capabilities: { deviceBackup: false } }), false);
  assert.equal(C.supportsCombo({ ...combo(C.DEVICE), game: { slug: 'another-game' } }), false);
  assert.equal(C.supportsCombo(null), false);
});

test('实体备份完整往返，包含设备、实际分区表与完整 NVS',async()=>{
  const device=F.device(), file=await C.capture(device,F.md5);
  const result=await C.decode(JSON.stringify(file),F.md5);
  assert.deepEqual(result.data,device.data);assert.deepEqual(result.table,device.table);
  assert.equal(file.chip.mac,device.chip.mac);assert.equal(file.device,C.DEVICE);
  assert.deepEqual(device.writes,[]);
  assert.equal(device.reads.filter(r=>r.offset===0x9000).length,2);
});
test('拒绝截断、损坏、超限、模拟器和高版本备份',async()=>{
  const file=await C.capture(F.device(),F.md5);
  for(const bad of ['{',JSON.stringify({...file,version:2}),JSON.stringify({...file,device:'sticks3'}),JSON.stringify({...file,sha256:'0'.repeat(64)}),' '.repeat(C.MAX_FILE_SIZE+1)])
    await assert.rejects(C.decode(bad,F.md5));
  const bad=await F.rehash({...file,nvs:{...file.nvs,base64:file.nvs.base64.slice(4)}});
  await assert.rejects(C.decode(JSON.stringify(bad),F.md5),/长度|编码/);
});
test('拒绝伪造地址、未知字段和元数据篡改，即使外层重新计算校验',async()=>{
  const file=await C.capture(F.device(),F.md5);
  for(const bad of [{...file,nvs:{...file.nvs,offset:0}},{...file,table:{...file.table,offset:0}},{...file,extra:{unexpected:true}},{...file,chip:{...file.chip,flashSize:8*1024*1024}}])
    await assert.rejects(C.decode(JSON.stringify(await F.rehash(bad)),F.md5));
});
test('读取失败或两次读取不一致不生成备份，不执行写入',async()=>{
  const device=F.device(), read=device.read.bind(device);let count=0;
  device.read=async(offset,size)=>{const bytes=await read(offset,size);if(offset===0x9000&&++count===2)bytes[129]^=1;return bytes;};
  await assert.rejects(C.capture(device,F.md5),/不一致/);assert.deepEqual(device.writes,[]);
});
test('分区表校验、重叠、边界、加密与 NVS 格式必须通过',()=>{
  const table=F.table();table[31]^=1;assert.throws(()=>C.parseTable(table,F.md5),/校验/);
  for(const entries of [
    [{label:'nvs',type:1,subtype:2,offset:0x8000,size:0x6000}],
    [{label:'nvs',type:1,subtype:2,offset:0x9000,size:0x6000,flags:1}],
    [{label:'nvs',type:1,subtype:2,offset:0x9000,size:0x6000},{label:'nvs_keys',type:1,subtype:4,offset:0xf000,size:0x1000}],
    [{label:'nvs',type:1,subtype:2,offset:0x9000,size:0x6000},{label:'other',type:1,subtype:1,offset:0xa000,size:0x1000}],
  ]) assert.throws(()=>C.parseTable(F.table(entries),F.md5));
  const data=F.nvs();data[0]=0;assert.throws(()=>C.checkNvs(data),/无法识别/);
  data[0]=0xfe;data[8]=0x01;assert.throws(()=>C.checkNvs(data),/版本/);
});
test('不同设备或容量错误不得恢复，任何写入都不能发生',async()=>{
  const file=await C.capture(F.device(),F.md5),backup=await C.decode(JSON.stringify(file),F.md5);
  const device=F.device();device.chip.mac='22:34:56:78:9a:bc';
  await assert.rejects(C.prepareRestore(device,backup,F.md5),/另一台设备/);
  device.chip.flashSize=8*1024*1024;await assert.rejects(C.prepareRestore(device,backup,F.md5),/16 MB/);
  assert.deepEqual(device.writes,[]);
});
test('恢复前内容变化会取消覆盖，已备份内容仍可恢复',async()=>{
  const device=F.device(),file=await C.capture(device,F.md5),backup=await C.decode(JSON.stringify(file),F.md5);
  device.data[128]=88;const rollback=await C.prepareRestore(device,backup,F.md5);
  device.data[128]=89;
  await assert.rejects(C.restore(device,backup,rollback,F.md5),/内容已变化/);
  assert.deepEqual(device.writes,[]);
});
test('恢复只写 NVS，回读一致；恢复前备份保留原内容',async()=>{
  const device=F.device(),file=await C.capture(device,F.md5),backup=await C.decode(JSON.stringify(file),F.md5);
  device.data[128]=88;const rollback=await C.prepareRestore(device,backup,F.md5);
  assert.equal((await C.decode(JSON.stringify(rollback),F.md5)).data[128],88);
  await C.restore(device,backup,rollback,F.md5);
  assert.equal(device.data[128],42);assert.deepEqual(device.writes,[{offset:0x9000,size:0x6000}]);
});
test('写入中断及回读错误不能报告恢复成功',async()=>{
  const device=F.device(),backup=await C.decode(JSON.stringify(await C.capture(device,F.md5)),F.md5);
  const rollback=await C.prepareRestore(device,backup,F.md5);
  device.write=async()=>{throw Error('USB 断开');};
  await assert.rejects(C.restore(device,backup,rollback,F.md5),/USB/);
  device.write=async()=>{device.data[128]^=1;};
  await assert.rejects(C.restore(device,backup,rollback,F.md5),/校验失败/);
});

test('NVS 单分区备份在独立 gamesave 布局上禁止导出和恢复',async()=>{
  const device=F.device();
  const legacy=await C.capture(device,F.md5);
  const backup=await C.decode(JSON.stringify(legacy),F.md5);
  device.table=F.table(F.liteEntries('new'));
  await assert.rejects(C.capture(device,F.md5),/布局/);
  await assert.rejects(C.restore(device,backup,legacy,F.md5),/布局/);
  assert.deepEqual(device.writes,[]);
  const partial=await F.rehash({...legacy,table:{...legacy.table,base64:C.toBase64(device.table)}});
  await assert.rejects(C.decode(JSON.stringify(partial),F.md5),/布局/);
});
