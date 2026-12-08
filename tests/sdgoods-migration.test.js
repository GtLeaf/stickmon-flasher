// 用真实 LittleFS 相册、固件预检和模拟闪存走完谷仓两种旧布局的升级。
'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const {gunzipSync,crc32} = require('node:zlib');
const {table,md5,liteEntries} = require('./helpers/device-backup-fixtures');
const core = require('../public/device-backup-core');

function partition(label,type,subtype,offset,size) { return {label,type,subtype,offset,size}; }
function load(name) { return fs.readFileSync(path.join(__dirname,name)); }
function legacyNvs(key, value) {
  // 构造 sg_stickmon 命名空间下的一条旧版 NVS blob。
  const span = 1 + Math.ceil(value.length / 32);
  const nvs = Buffer.alloc(0x6000,255);
  nvs.writeUInt32LE(0xfffffffe,0); nvs[8]=0xfe;
  nvs.writeUInt32LE(crc32(nvs.subarray(4,28),0xffffffff),28);
  for (const [slot,ns,type,entrySpan,name] of [[0,0,1,1,'sg_stickmon'],[1,3,0x41,span,key]]) {
    const offset=64+slot*32, entry=nvs.subarray(offset,offset+32);
    entry.set([ns,type,entrySpan]); entry.fill(0,8,24); entry.write(name,8);
    if (slot===0) entry[24]=3;
    else {
      nvs.set(value,offset+32);
      entry.writeUInt16LE(value.length,24); entry.writeUInt32LE(crc32(value,0xffffffff),28);
    }
    entry.writeUInt32LE(crc32(Buffer.concat([entry.subarray(0,4),entry.subarray(8)]),0xffffffff),4);
  }
  for (let i=0; i<1+span; i++) nvs[32+(i>>2)] &= ~(1<<(2*(i%4)));
  return nvs;
}
for (const [blocks,scenario] of [[192,'archive'],[448,'archive'],[192,'nvs'],[448,'unknown'],[448,'oversize'],[192,'corrupt']]) {
  test('谷仓旧用户区 '+blocks+' 块 '+scenario,async t=>{
    const oldNvs = scenario === 'archive' ? legacyNvs('save_archive',Buffer.from('SRA1')) :
      legacyNvs('state',load('fixtures/preflight/computer-expansion-raw12-wallpaper.bin'));
    const {prepareFlash}=await import('../public/debug-builds/migration.mjs');
    const {recognizeLayout,capture,decodeBackup,restore}=await import('../public/debug-builds/save-core.mjs');
    const {inspectMigrationState}=await import('../public/debug-builds/migration-state.mjs');
    const {validatePlayerSource}=await import('../public/debug-builds/preflight.mjs');
    const loadModule = () => WebAssembly.compile(load('../public/debug-builds/preflight.wasm'));
    const {fatArchives}=await import('../public/debug-builds/preflight-extract.mjs');
    t.mock.method(globalThis,'fetch', async url => new Response(load('../public/debug-builds/'+path.basename(url.pathname))));
    const common=liteEntries('new').slice(0,5);
    const start=blocks===192 ? 0xf20000 : 0x1e20000;
    const invalid = ['oversize','unknown','corrupt'].includes(scenario);
    const fixture = ['oversize','unknown'].includes(scenario) ? scenario : blocks;
    const user=gunzipSync(load('fixtures/sdgoods/userdata-'+fixture+'.gz'));
    if (scenario === 'corrupt') user.fill(0,0,8192);
    if (scenario === 'nvs') user.fill(255);
    const oldTable=table([...common,partition('resources',1,0x83,0x620000,start-0x620000),
      partition('userdata',1,0x83,start,user.length),partition('resmeta',1,2,start+user.length,0x10000),
      partition('coredump',1,3,start+user.length+0x10000,0x10000)]);
    const newTable=table([...common,partition('gamesave',1,2,0x620000,0x20000),
      partition('photos',1,0x81,0x640000,0xd0000),partition('resources',1,0x82,0x710000,0x18e0000),
      partition('coredump',1,3,0x1ff0000,0x10000)]);
    const flash=Buffer.alloc(32*1048576,255);
    flash.set(oldTable,0x8000);
    flash.set(oldNvs,0x9000);flash.fill(23,0x620000,0x710000);flash.set(user,start);
    const writes=[];
    const io={
      identity:async()=>({family:'ESP32-S3',mac:'02:11:22:33:44:55',flashSize:flash.length}),
      read:async(at,size)=>Uint8Array.from(flash.subarray(at,at+size)),
      digest:async(at,size)=>md5(flash.subarray(at,at+size)),
      write:async(at,data)=>{writes.push(at);flash.set(data,at);},
    };
    const journal={
      get:async()=>journal.file,phase:async()=>journal.step,
      target:async()=>journal.packageId,
      create:async(mac,file,phase,packageId)=>{assert.equal(journal.file,undefined);journal.file=file;journal.step=phase;journal.packageId=packageId;},
      mark:async(mac,sha,phase)=>{assert.equal(sha,journal.file.sha256);journal.step=phase;},
      finish:async()=>{delete journal.file;delete journal.step;delete journal.packageId;},
    };
    const images=[0,0x8000,0xf000,0x20000,0x320000,0x710000].map(address=>({address,
      data:address===0x8000 ? newTable.subarray(0,0xc00) :
        address===0x710000 ? Buffer.alloc(0x18e0000,65) : Uint8Array.of(33)}));
    let downloaded;
    const prepare=(packageId='test-release',schema=12,version=13)=>prepareFlash({device:'sdgoods',io,md5,journal,images,packageId,
      onBackup:async blob=>{downloaded=JSON.parse(await blob.text());},
      validateSource:(nvs,photos)=>validatePlayerSource(nvs,photos,schema,version,'sg_stickmon',loadModule)});
    assert.equal((await inspectMigrationState(io,md5,journal)).state,'normal');
    if (invalid) {
      await assert.rejects(prepare(),/无法完整转换/);
      assert.deepEqual(writes,[]);
      assert.deepEqual(Buffer.from(core.fromBase64(downloaded.partitions.userdata,user.length)),user);
      return;
    }
    await assert.rejects(prepare('wrong-validator',13,14),/版本不一致/);
    assert.deepEqual(writes,[]);
    let plan=await prepare();
    const rawBackup=journal.file;
    assert.deepEqual(Buffer.from(core.fromBase64(rawBackup.partitions.userdata,user.length)),user);
    assert.deepEqual(writes,[0x640000,0x620000]);
    const photos=flash.subarray(0x640000,0x710000);
    if (scenario === 'archive') {
      const archive=load('fixtures/preflight/computer-expansion-schema11-feature.bin');
      for (const name of ['save-a.bin','save-b.bin']) assert.deepEqual(Buffer.from(fatArchives(photos).get(name)),archive);
      for (let slot=0;slot<5;slot++) assert.ok(photos.includes(Buffer.alloc(192*192*2,slot+20)));
    } else assert.ok(photos.every(byte=>byte===255));
    for (const image of plan.images) {
      await plan.beforeImage(image);
      if (image.address===0x710000) {
        flash.set(image.data.subarray(0,start-0x710000+4096),0x710000);
        break;
      }
      await io.write(image.address,image.data);await plan.afterImage(image);
    }
    assert.equal((await inspectMigrationState(io,md5,journal)).state,'pending');
    const beforeResume = writes.length;
    await assert.rejects(prepare('other-release'),/同一个固件包/);
    assert.equal(writes.length,beforeResume);
    // 第二种旧布局模拟清空浏览器后，通过用户下载的同一份备份恢复。
    if (blocks===448) { delete journal.file; delete journal.step; delete journal.packageId;
      assert.equal((await inspectMigrationState(io,md5,journal)).state,'uncertain');
      plan=await prepareFlash({device:'sdgoods',io,md5,journal,images,packageId:'test-release',recoveryFile:rawBackup,
        validateSource:(nvs,photos)=>validatePlayerSource(nvs,photos,12,13,'sg_stickmon',loadModule)});
    } else plan=await prepare();
    for (const image of plan.images) {
      await plan.beforeImage(image);await io.write(image.address,image.data);await plan.afterImage(image);
    }
    await plan.finish();
    assert.equal((await inspectMigrationState(io,md5,journal)).state,'pending');
    // 重连时新表已经生效；不能再次导入旧文件覆盖玩家区。
    await assert.rejects(prepare('other-release'),/同一个固件包/);
    const retry = await prepare();
    assert.ok(retry.images.every(image=>![0x8000,0x620000,0x640000].includes(image.address)));
    await retry.confirmBoot();
    assert.equal((await inspectMigrationState(io,md5,journal)).state,'normal');
    assert.equal(writes.at(-1),0x8000);
    assert.equal(recognizeLayout(flash.subarray(0x8000,0x9000),md5),'sdAligned');
    assert.deepEqual(flash.subarray(0x9000,0xf000),oldNvs);
    const saved=await capture(io,'sdgoods',md5);
    const decoded=await decodeBackup(new Blob([JSON.stringify(saved)]),'sdgoods',md5);
    assert.deepEqual(decoded.areas.map(p=>p.label),['photos','nvs','gamesave']);
    for (const area of decoded.areas) flash.fill(0,area.offset,area.offset+area.size);
    await restore(io,decoded,md5);
    assert.deepEqual(writes.slice(-3),decoded.areas.map(area=>area.offset));
    for (const [i,area] of decoded.areas.entries()) {
      assert.deepEqual(flash.subarray(area.offset,area.offset+area.size),Buffer.from(decoded.data[i]));
    }
  });
}
