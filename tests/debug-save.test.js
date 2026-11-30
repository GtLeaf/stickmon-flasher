const test = require('node:test');
const assert = require('node:assert/strict');
const { table, md5, nvs } = require('./helpers/device-backup-fixtures');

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
