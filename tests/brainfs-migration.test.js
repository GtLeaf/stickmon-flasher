// 微雪主站 0.1.0–0.1.5 的真实分区布局。所有玩家数据均为合成样本。
'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {readFileSync}=require('node:fs');
const {gunzipSync,crc32}=require('node:zlib');
const path=require('node:path');
const {table,liteEntries,md5,legacyNvs,clawTable}=require('./helpers/device-backup-fixtures');
const read=name=>readFileSync(path.join(__dirname,name));
const sector=4096, brain=0xa30000, photos=0x640000, game=0x620000, resource=0x710000;
const chip={family:'ESP32-S3',flashSize:0x1000000,mac:'02:11:22:33:44:50'};
const newTable=table(liteEntries('new'));
const oldTable=clawTable();
const oldNvs=()=>legacyNvs('state',read('fixtures/preflight/computer-expansion-raw12-wallpaper.bin'));

// 复用真实 FatFs 生成的五张长文件名照片和两份存档，将卷扩大到 1474 个扇区，
// 另放一个助手私有文件。两份 WL 状态区各占六个扇区。
async function brainImage(module) {
  const {convertSdgoodsPhotos}=await import('../public/flash-core/sdgoods-volume.mjs');
  const album=await convertSdgoodsPhotos(gunzipSync(read('fixtures/sdgoods/userdata-192.gz')),module);
  const raw=Buffer.alloc(0x5d0000,255);
  raw.set(album.subarray(sector,-3*sector),sector);
  const volume=raw.subarray(sector,-13*sector);
  volume.writeUInt16LE(volume.length/sector,19);
  assert.equal(volume.readUInt16LE(22),1);
  assert.equal(volume[16],2);
  const root=volume.subarray(3*sector,4*sector);
  assert.equal(root[32],0);
  const ai=root.subarray(32,64);
  ai.write('HISTORY TXT');ai[11]=32;ai.writeUInt16LE(300,26);ai.writeUInt32LE(12,28);
  for(const n of [1,2]) volume.writeUInt16LE(0xfff,n*sector+450);
  volume.write('private-chat',(4+300-2)*sector);
  const state=raw.subarray(-13*sector,-7*sector);
  state.set(album.subarray(-3*sector,-2*sector));
  state.writeUInt32LE(volume.length/sector+1,4);
  state.writeUInt32LE(crc32(state.subarray(0,60),0xffffffff),60);
  raw.set(state,raw.length-7*sector);
  const config=raw.subarray(-sector);
  config.set(album.subarray(-sector));
  config.writeUInt32LE(raw.length,4);
  config.writeUInt32LE(crc32(config.subarray(0,32),0xffffffff),32);
  return raw;
}

async function fixture(t,archive=false) {
  const {prepareFlash}=await import('../public/flash-core/migration.mjs');
  const {inspectMigrationState}=await import('../public/flash-core/migration-state.mjs');
  const {validatePlayerSource}=await import('../public/flash-core/preflight.mjs');
  const preflight=await WebAssembly.compile(read('../public/debug-builds/preflight.wasm'));
  const wasm=read('../public/flash-core/sdgoods-volume.wasm');
  t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(path.basename(url.pathname),'sdgoods-volume.wasm');
    return new Response(wasm);
  });
  const mem=Buffer.alloc(chip.flashSize,255);
  mem.set(oldTable,0x8000);
  mem.set(archive ? legacyNvs('save_archive',Buffer.from('SRA1')) : oldNvs(),0x9000);
  for (let i=0;i<1024;i++) mem.writeUInt16LE(0x429^(1024-i),game+i*sector+252);
  if(archive) mem.set(await brainImage(await WebAssembly.compile(wasm)),brain);
  const writes=[];
  const io={
    identity:async()=>chip,
    read:async(at,n)=>Uint8Array.from(mem.subarray(at,at+n)),
    digest:async(at,n)=>md5(mem.subarray(at,at+n)),
    write:async(at,data)=>{writes.push(at);mem.set(data,at);},
  };
  const journal={
    async get(){return this.file;},async phase(){return this.step;},async target(){return this.id;},
    async create(mac,file,step,id){this.file=file;this.step=step;this.id=id;},
    async mark(mac,hash,step){assert.equal(this.file.sha256,hash);this.step=step;},
    async finish(){delete this.file;delete this.step;delete this.id;},
  };
  const images=[0,0x8000,0xf000,0x20000,resource].map(address=>({address,
    data:address===0x8000 ? newTable.slice(0,3072) : address===resource ? Buffer.alloc(0x8e0000,77) : Uint8Array.of(99)}));
  const args={device:'waveshare-v2',packageId:'test',io,md5,journal,images,
    onBackup(blob){args.backup=blob;},
    validateSource:(nvs,album)=>validatePlayerSource(nvs,album,12,13,'stickmon',()=>preflight)};
  async function install(plan) {
    for(const image of plan.images){
      await plan.beforeImage?.(image);
      await io.write(image.address,image.data);
      await plan.afterImage?.(image);
    }
    await plan.finish();
  }
  return {args,mem,writes,io,journal,install,prepare:()=>prepareFlash(args),
    state:async()=>(await inspectMigrationState(io,md5,journal)).state};
}

test('主站六个历史版本相同原表直接升级，保留 NVS，整块空白用户区可通过摘要备份',async t=>{
  assert.equal(createHash('sha256').update(oldTable.slice(0,3072)).digest('hex'),
    '2191a7267f221826cc7f20f7f1263f209d41806c2de80aae3bad97838bf87e53');
  const f=await fixture(t);
  const read=t.mock.method(f.io,'read');
  assert.equal(await f.state(),'normal');
  const plan=await f.prepare();
  assert.equal(read.mock.calls.some(call=>call.arguments[0]===brain),false);
  assert.equal(plan.images.at(-1).address,0x8000);
  assert.equal(plan.migrated,true);
  assert.equal(await f.state(),'pending');
  await f.install(plan);
  assert.equal(await f.state(),'normal');
  assert.deepEqual(f.writes,[photos,game,0,0xf000,0x20000,resource,0x8000]);
  assert.deepEqual(f.mem.subarray(0x9000,0xf000),oldNvs());
  assert.ok(f.mem.subarray(game,resource).every(v=>v===255));
  assert.equal(Buffer.from(JSON.parse(await f.args.backup.text()).partitions.brainfs,'base64').length,0x5d0000);
});

test('brainfs 五张照片和扩容存档完整转换，助手数据只进备份，资源写到一半可用原件续刷',async t=>{
  const f=await fixture(t,true);
  const {fatArchives}=await import('../public/flash-core/preflight-extract.mjs');
  const before=Buffer.from(f.mem.subarray(brain));
  const plan=await f.prepare();
  const original=JSON.parse(await f.args.backup.text());
  assert.deepEqual(Buffer.from(original.partitions.brainfs,'base64'),before);
  const album=f.mem.subarray(photos,resource);
  for(const name of ['save-a.bin','save-b.bin']) assert.deepEqual(Buffer.from(fatArchives(album).get(name)),
    read('fixtures/preflight/computer-expansion-schema11-feature.bin'));
  for(let i=0;i<5;i++) assert.ok(album.includes(Buffer.alloc(192*192*2,i+20)));
  assert.ok(!album.includes('private-chat'));
  for(const image of plan.images){
    await plan.beforeImage(image);
    if (image.address===resource){f.mem.set(image.data.subarray(0,brain-resource+sector),resource);break;}
    await f.io.write(image.address,image.data);
    await plan.afterImage(image);
  }
  await f.journal.finish();
  assert.equal(await f.state(),'uncertain');
  await assert.rejects(f.prepare(),/未完成/);
  f.args.recoveryFile=original;
  f.mem[0xffffff]^=1;
  await assert.rejects(f.prepare(),/尾部/);
  f.mem[0xffffff]^=1;
  await f.install(await f.prepare());
  assert.deepEqual(f.mem.subarray(0xff0000),before.subarray(-0x10000));
  assert.equal(f.writes.filter(at=>at===photos).length,1);
  assert.equal(f.writes.at(-1),0x8000);
});

test('旧用户区无法转换时仍可下载完整原件，拒绝动闪存',async t=>{
  const f=await fixture(t,true);
  f.mem[0xfff000]^=1;
  await assert.rejects(f.prepare(),/磨损均衡/);
  assert.deepEqual(f.writes,[]);
  assert.ok(f.args.backup.size>0x5d0000);
  assert.equal(f.journal.file,undefined);
});

test('仅有助手文件时创建空相册，同名文件、未知相册文件和超大存档均停止转换',async()=>{
  const {convertBrainPhotos}=await import('../public/flash-core/sdgoods-volume.mjs');
  const {fatArchives}=await import('../public/flash-core/preflight-extract.mjs');
  const module=await WebAssembly.compile(read('../public/flash-core/sdgoods-volume.wasm'));
  const raw=await brainImage(module);
  const root=4*sector, entry=raw.indexOf('SAVE-A  BIN');
  assert.ok(entry>root);
  for (const change of [
    image=>image[root+11]=32,
    image=>image[entry]=88,
    image=>image.writeUInt32LE(0xd0000,entry+28),
  ]) {
    const image=Buffer.from(raw);
    change(image);
    await assert.rejects(convertBrainPhotos(image,module),/无法完整转换/);
  }
  raw[root]=0xe5;
  const album=await convertBrainPhotos(raw,module);
  assert.equal(fatArchives(album).size,0);
  assert.ok(!Buffer.from(album).includes('private-chat'));
});

test('提交新表时断电，原浏览器核实固件后仅补写分区表',async t=>{
  const f=await fixture(t,true);
  const plan=await f.prepare();
  for (const image of plan.images) {
    await plan.beforeImage(image);
    if (image.address===0x8000) break;
    await f.io.write(image.address,image.data);
    await plan.afterImage(image);
  }
  f.mem.fill(255,0x8000,0x9000);
  f.mem.set(newTable.subarray(0,80),0x8000);
  f.args.packageId='different';
  await assert.rejects(f.prepare(),/同一个固件包/);
  f.args.packageId='test';
  const count=f.writes.length;
  await f.install(await f.prepare());
  assert.deepEqual(f.writes.slice(count),[0x8000]);
  assert.equal(await f.state(),'normal');
});
