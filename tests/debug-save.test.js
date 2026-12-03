const test = require('node:test');
const assert = require('node:assert/strict');
const { table, md5, nvs, liteEntries, rehash } = require('./helpers/device-backup-fixtures');

function fake(id, mb, label, subtype, offset, size, resourceSize) {
  const entry = (label, type, subtype, offset, size) => ({label,type,subtype,offset,size});
  const areas = new Map([[0x9000,nvs()], [offset,new Uint8Array(size).fill(37)]]);
  const board = {
    id, mac:'12:34:56:78:9a:bc', writes:[],
    table:table([entry('nvs',1,2,0x9000,0x6000),entry('ota_0',0,16,0x20000,0x300000),
      entry('resources',1,id==='sdgoods'?0x83:0x82,0x620000,resourceSize),entry(label,1,subtype,offset,size)]),
    async identity(){return {family:'ESP32-S3',mac:this.mac,flashSize:mb*1048576};},
    async read(at){return (at === 0x8000 ? this.table : areas.get(at)).slice();},
    async write(at,data){assert.equal(data.length,areas.get(at).length);this.writes.push(at);areas.set(at,data.slice());}
  };
  return board;
}
const profiles=[
  ['sdgoods',32,'userdata',0x83,0xf20000,0xc0000,0x900000],
  ['sdgoods',32,'userdata',0x83,0x1e20000,0x1c0000,0x1800000],
  ['waveshare-v2',16,'photos',0x81,0xf20000,0xd0000,0x900000],
  ['waveshare-v2',16,'brainfs',0x81,0xa30000,0x5d0000,0x400000]
];
for(const args of profiles) test('备份与恢复 '+args[0]+' '+args[4],async()=>{
  const S=await import('../public/debug-builds/save-core.mjs');
  const board=fake(...args);
  const file=await S.capture(board,board.id,md5);
  const decoded=await S.decodeBackup(new Blob([JSON.stringify(file)]),board.id,md5);
  const archived = await board.read(args[4]);
  await board.write(args[4], new Uint8Array(args[5]));
  await board.write(0x9000,nvs(99));
  board.writes.length = 0;
  await S.restore(board,decoded,md5);
  assert.deepEqual(await board.read(args[4]),archived);
  assert.deepEqual(await board.read(0x9000),nvs());
  assert.deepEqual(board.writes,[args[4],0x9000]);
});
test('布局变更、换机、数据损坏和回读失败',async()=>{
  const S=await import('../public/debug-builds/save-core.mjs');
  const board=fake(...profiles[0]);
  const file=await S.capture(board,board.id,md5);
  const parse=()=>S.decodeBackup(new Blob([JSON.stringify(file)]),board.id,md5);
  const backup=await parse();
  const other=fake(...profiles[1]);
  await assert.rejects(S.restore(other,backup,md5),/布局/);
  board.mac='12:34:56:78:9a:bd';
  await assert.rejects(S.restore(board,backup,md5),/设备/);
  assert.deepEqual([...other.writes,...board.writes],[]);
  board.mac=file.chip.mac;
  const read=board.read.bind(board);
  board.read=async at=>{const data=await read(at);if(board.writes.length && at!==0x8000)data[100]^=1;return data;};
  await assert.rejects(S.restore(board,backup,md5),/校验/);
  file.sha256='0'.repeat(64);
  await assert.rejects(parse(),/校验/);
});
test('正站旧微雪备份只恢复 NVS，损坏的导出读取被拒绝',async()=>{
  const S=await import('../public/debug-builds/save-core.mjs');
  const core=require('../public/device-backup-core');
  const board=fake(...profiles[2]);
  const file=await core.encode(await board.identity(),board.table,nvs(11),md5);
  const backup=await S.decodeBackup(new Blob([JSON.stringify(file)]),'waveshare-v2',md5);
  await S.restore(board,backup,md5);
  assert.deepEqual(board.writes,[0x9000]);
  const read=board.read.bind(board);
  let count=0;
  board.read=async at=>{
    const data=await read(at);
    if(at===profiles[2][4]) data[0]=++count;
    return data;
  };
  await assert.rejects(S.capture(board,'waveshare-v2',md5),/两次读取校验/);
});

test('仅识别两个完整、校验通过的 Lite 分区布局',async()=>{
  const S = await import('../public/debug-builds/save-core.mjs');
  assert.equal(typeof S.recognizeLite,'function');
  for (const layout of ['old','new']) {
    const entries = liteEntries(layout);
    const bytes = table(entries);
    assert.equal(S.recognizeLite(bytes,md5),layout);
    assert.equal(S.recognizeLite(bytes.slice(0,0xc00),md5),layout);
    assert.equal(S.recognizeLite(table(entries.slice(1)),md5),null);
    assert.equal(S.recognizeLite(table(entries.map(e=>({...e, flags:e.label === 'photos' ? 1 : 0}))),md5),null);
    assert.equal(S.recognizeLite(table(entries.map(e=>({...e, subtype:e.label === 'ota_1' ? 0x13 : e.subtype}))),md5),null);
    bytes[12] ^= 1;
    assert.equal(S.recognizeLite(bytes,md5),null);
  }
});

function newLiteBoard() {
  const board = fake(...profiles[2]);
  board.table = table(liteEntries('new'));
  const partitions = new Map([
    [0x9000,nvs(97)],
    [0x620000,new Uint8Array(0x20000).fill(255)],
    [0x640000,new Uint8Array(0xd0000).fill(52)],
  ]);
  partitions.get(0x620000).set(nvs(65));
  board.read = async (at,size) => {
    const bytes = at === 0x8000 ? board.table : partitions.get(at);
    assert.equal(bytes.length,size);
    return bytes.slice();
  };
  board.write = async (at,data) => {
    assert.equal(partitions.get(at).length,data.length);
    board.writes.push(at);
    partitions.set(at,data.slice());
  };
  return board;
}

test('新 Lite 备份完整恢复系统 NVS、照片和独立游戏存档',async()=>{
  const S = await import('../public/debug-builds/save-core.mjs');
  const board = newLiteBoard();
  const archive = await S.capture(board,board.id,md5);
  assert.deepEqual(Object.keys(archive.partitions).sort(),['gamesave','nvs','photos']);
  const decoded = await S.decodeBackup(new Blob([JSON.stringify(archive)]),board.id,md5);
  const incomplete = {...decoded,areas:decoded.areas.slice(0,2),data:decoded.data.slice(0,2)};
  await assert.rejects(S.checkRestore(board,incomplete,md5),/布局/);
  assert.deepEqual(board.writes,[]);
  for (const entry of decoded.areas) await board.write(entry.offset,new Uint8Array(entry.size));
  board.writes = [];
  await S.restore(board,decoded,md5);
  assert.deepEqual(board.writes,[0x640000,0x9000,0x620000]);
  assert.deepEqual(await board.read(0x9000,0x6000),nvs(97));
  assert.deepEqual((await board.read(0x620000,0x20000)).slice(0,0x6000),nvs(65));
  assert.ok((await board.read(0x640000,0xd0000)).every(b=>b === 52));
});

test('拒绝新旧 Lite 备份互相覆盖，旧版 NVS 备份也不写入新设备布局',async()=>{
  const S = await import('../public/debug-builds/save-core.mjs');
  const core = require('../public/device-backup-core');
  const old = fake(...profiles[2]);
  old.table = table(liteEntries('old'));
  const current = newLiteBoard();
  const decode = archive => S.decodeBackup(new Blob([JSON.stringify(archive)]),old.id,md5);
  const legacy = await decode(await core.encode(await old.identity(),old.table,nvs(),md5));
  await assert.rejects(S.restore(current,legacy,md5),/布局/);
  for (const [source,target] of [[old,current],[current,old]]) {
    const backup = await decode(await S.capture(source,source.id,md5));
    await assert.rejects(S.restore(target,backup,md5),/布局/);
  }
  assert.deepEqual([...old.writes,...current.writes],[]);
});

test('新布局 gamesave 的每个 NVS 页都校验，损坏的分区不能导出或解码',async()=>{
  const S = await import('../public/debug-builds/save-core.mjs');
  const core = require('../public/device-backup-core');
  const board = newLiteBoard();
  const good = await S.capture(board,board.id,md5);
  const corrupt = await board.read(0x620000,0x20000);
  corrupt[0x1f000] = 0;
  await board.write(0x620000,corrupt);
  await assert.rejects(S.capture(board,board.id,md5),/存档分区/);
  const bad = await rehash({...good,partitions:{...good.partitions,gamesave:core.toBase64(corrupt)}});
  await assert.rejects(S.decodeBackup(new Blob([JSON.stringify(bad)]),board.id,md5),/存档分区/);
});

test('识别完整 Claw 和两种 SDGOODS 布局，缺失任一分区都拒绝',async()=>{
  const S = await import('../public/debug-builds/save-core.mjs');
  assert.equal(typeof S.recognizeLayout,'function');
  const entry = (label,subtype,offset,size) => ({label,type:1,subtype,offset,size});
  const common = liteEntries('old').slice(0,5);
  const layouts = {
    claw:[entry('resources',0x82,0x620000,0x400000),entry('coredump',3,0xa20000,0x10000),
      entry('brainfs',0x81,0xa30000,0x5d0000)],
    sd16:[entry('resources',0x83,0x620000,0x900000),entry('userdata',0x83,0xf20000,0xc0000),
      entry('resmeta',2,0xfe0000,0x10000),entry('coredump',3,0xff0000,0x10000)],
    sd32:[entry('resources',0x83,0x620000,0x1800000),entry('userdata',0x83,0x1e20000,0x1c0000),
      entry('resmeta',2,0x1fe0000,0x10000),entry('coredump',3,0x1ff0000,0x10000)],
  };
  for (const [name,storage] of Object.entries(layouts)) {
    assert.equal(S.recognizeLayout(table([...common,...storage]),md5),name);
    assert.equal(S.recognizeLite(table([...common,...storage]),md5),null);
    assert.equal(S.recognizeLayout(table([...common,...storage.slice(1)]),md5),null);
  }
});
