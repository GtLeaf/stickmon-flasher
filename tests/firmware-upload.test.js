'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const crypto = require('node:crypto');
const store = require('../src/db');
const {registerRoutes, offsetsFromPartitionBin, loadOffsetsFromCsv, parsePartitionTable} = require('../src/routes');
const {registerOtaRoutes} = require('../src/ota');
const {table,liteEntries,md5,clawTable} = require('./helpers/device-backup-fixtures');

test('上传分区表优先推导烧录位置，缺表时设备模板不被全局 CSV 覆盖', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stickmon-upload-test-'));
  const db = store.initDb(':memory:');
  for (const folder of ['tmp','firmware','images','slides','ads']) fs.mkdirSync(path.join(dir,folder));
  const partitionsCsv = path.join(dir,'partitions.csv');
  fs.writeFileSync(partitionsCsv,'factory,app,factory,0x10000,0x300000\nlittlefs,data,spiffs,0x450000,0x100000\n');
  store.insertGame(db,{id:'g',slug:'stickmon',name:'StickMon'});
  const offsets = {bootloader:0,partitions:0x8000,boot_app0:0xe000,firmware:0x30000,littlefs:0x700000};
  store.insertDevice(db,{id:'d',slug:'custom-device',name:'Custom',flashMb:16,offsets});
  store.upsertCombo(db,{gameId:'g',deviceId:'d'});
  const app = express(),pass = (_req,_res,next) => next();
  registerRoutes(app,{db,dataDir:dir,partitionsCsv},{apiLimiter:pass,downloadLimiter:pass,heavyGuard:pass,requireAdmin:pass});
  const server = await new Promise(resolve => {const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  t.after(async () => {
    await new Promise(resolve=>server.close(resolve));db.close();fs.rmSync(dir,{recursive:true,force:true});
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function upload(withTable) {
    const body=new FormData();
    for(const [key,value] of Object.entries({gameId:'g',deviceId:'d',name:'测试固件',version:'1.0.0'})) body.set(key,value);
    for(const key of ['firmware','littlefs','boot_app0']) body.set(key,new Blob([new Uint8Array([1,2,3,4])]),key+'.bin');
    if(withTable) body.set('partitions',new Blob([table()]),'partitions.bin');
    const response=await fetch(origin+'/api/admin/firmwares',{method:'POST',body});
    assert.equal(response.status,200);const {id}=await response.json();
    return Object.fromEntries(store.getFirmware(db,id).files.map(file=>[file.key,file.offset]));
  }
  assert.deepEqual(await upload(false),{firmware:0x30000,littlefs:0x700000,boot_app0:0xe000});
  assert.deepEqual(await upload(true),{firmware:0x20000,littlefs:0x620000,boot_app0:0xf000,partitions:0x8000});
});

const V2_OFFSETS = {bootloader:0,partitions:0x8000,boot_app0:0xf000,firmware:0x20000,littlefs:0x620000};
// 当前 OTA 协议使用包含 brainfs 的完整历史表；USB 不能靠残缺的示意表推断布局。
const claw = () => clawTable().slice(0,0xc00);
async function usbParts(response) {
  assert.equal(response.status,200);
  const {resolveParts}=await import('../public/flash-core/package-v2.mjs');
  const manifest=await response.json();
  assert.equal(manifest.saveMigration,'layout-check-1');
  return resolveParts(manifest,claw(),md5);
}
const APP = Buffer.from([0xe9,1,2,3]);
async function v2Fixture(t, slug = 'waves-amoled-1.8', storage, device = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'stickmon-v2-offset-test-'));
  for (const folder of ['tmp','firmware','images','slides','ads']) fs.mkdirSync(path.join(dir,folder));
  const db=store.initDb(':memory:');
  // 会话有效期与生产一致（12h）。曾用 60s，沙箱高负载下单用例超过 60s 后会话过期，
  // 后续读取 draft 固件被当作非管理员返回 404，表现为随机 ZIP 用例偶发失败。
  db.prepare('INSERT INTO sessions VALUES (?,?,?)').run('upload-test', 1, Date.now()+12*3600*1000);
  store.insertGame(db,{id:'g',slug:'stickmon',name:'StickMon'});
  store.insertDevice(db,{id:'d',slug,name:'V2',flashMb:16,offsets:{...V2_OFFSETS,boot_app0:0xe000},...device});
  store.upsertCombo(db,{gameId:'g',deviceId:'d'});
  const key=crypto.generateKeyPairSync('ec',{namedCurve:'prime256v1'});
  const app=express(),pass=(_req,_res,next)=>next();app.use(express.json());
  const ctx={db,dataDir:dir,storage,otaPublicKey:key.publicKey};
  const guards={requireAdmin:pass,apiLimiter:pass,downloadLimiter:pass,heavyGuard:pass};
  registerRoutes(app,ctx,guards);registerOtaRoutes(app,ctx,guards);
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));db.close();fs.rmSync(dir,{recursive:true,force:true});});
  const origin=`http://127.0.0.1:${server.address().port}`;
  const request=(url,options={})=>fetch(origin+url,{...options,headers:{Cookie:'stickmon_admin=upload-test',...options.headers}});
  async function upload(partitions=claw(), boot=APP, extra={}) {
    const body=new FormData();
    for (const [key,value] of Object.entries({gameId:'g',deviceId:'d',name:'V2',version:'1'})) body.set(key,value);
    for (const [name,bytes] of Object.entries({firmware:APP,littlefs:APP,boot_app0:boot,...extra})) body.set(name,new Blob([bytes]),name+'.bin');
    if (partitions!==null) body.set('partitions',new Blob([partitions]),'partitions.bin');
    return request('/api/admin/firmwares',{method:'POST',body});
  }
  function envelope() {
    const payload=Buffer.from(JSON.stringify({debug:false,schema:1,target:'waveshare-amoled-1.8-v2',flavor:'lite',
      layout:'waveshare-v2-16m-v1',saveSchema:3,saveVersion:5,minSaveSchema:1,minSaveVersion:1,
      build:2026102201,version:'1',size:APP.length,sha256:crypto.createHash('sha256').update(APP).digest('hex'),resourceSha256:'a'.repeat(64)}));
    return {payload:payload.toString('base64'),signature:crypto.sign('sha256',payload,key.privateKey).toString('base64')};
  }
  return {db,dir,ctx,request,upload,envelope};
}

test('微雪 V2 真实分区表覆盖错误模板，纠正设备模板后可导入 OTA',async t=>{
  const {db,request,upload,envelope}=await v2Fixture(t);
  const res=await upload(claw(),APP,{bootloader:APP});assert.equal(res.status,200);const {id}=await res.json();
  assert.equal(store.getFirmware(db,id).files.find(f=>f.key==='boot_app0').offset,0xf000);
  assert.deepEqual(store.getDevice(db,'d').offsets,V2_OFFSETS);
  assert.equal((await request(`/api/firmwares/${id}/manifest.json`)).status,409);
  const parts=await usbParts(await request(`/files/${id}/manifest.json`));
  assert.ok(parts.some(p=>p.address===0xf000));
  const release=await request('/api/admin/ota/releases',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({firmwareId:id,envelope:envelope()})});
  assert.equal(release.status,200);
  const fallback=await upload(null);assert.equal(fallback.status,200);
  assert.equal(store.getFirmware(db,(await fallback.json()).id).files.find(f=>f.key==='boot_app0').offset,0xf000);
});

test('微雪 V2 未上传分区表时按模板归档，两个 USB 入口都拒绝猜测布局',async t=>{
  const {db,dir,request,upload,envelope}=await v2Fixture(t,'waveshare-amoled-1-8-v2');
  const defaults=store.getDevice(db,'d').offsets;
  const response=await upload(null);assert.equal(response.status,200);
  const {id}=await response.json(),files=store.getFirmware(db,id).files;
  assert.deepEqual(Object.fromEntries(files.map(file=>[file.key,file.offset])),{
    boot_app0:defaults.boot_app0,firmware:defaults.firmware,littlefs:defaults.littlefs,
  });
  // 上传时的默认值固定在该版本中，修改设备模板不会追溯改动它。
  db.prepare('UPDATE devices SET offsets_json=? WHERE id=?').run(JSON.stringify(V2_OFFSETS),'d');
  assert.equal((await request(`/api/firmwares/${id}/manifest.json`)).status,409);
  const manifest=await request(`/files/${id}/manifest.json`);assert.equal(manifest.status,409);
  assert.match((await manifest.json()).error,/缺少原始分区表/);
  const ota=await request('/api/admin/ota/releases',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({firmwareId:id,envelope:envelope()})});
  assert.equal(ota.status,400);
  assert.deepEqual(fs.readdirSync(path.join(dir,'tmp')),[]);
});

test('微雪 V2 拒绝重叠地址、损坏校验、超大初始化镜像，写入对象存储前拦截',async t=>{
  let writes=0;
  const {db,upload}=await v2Fixture(t,'waves-amoled-1.8',{uploadFirmwareBin:async()=>{writes++;throw Error('不应上传');}});
  const entries=parsePartitionTable(Buffer.from(table()));
  const wrong=table(entries.map(e=>e.type===1&&e.subtype===0?{...e,offset:0xe000}:e));
  const damaged=table();damaged[128]^=1;
  for(const bytes of [wrong,damaged,Buffer.alloc(128)]) assert.equal((await upload(bytes)).status,400);
  assert.equal((await upload(table(),Buffer.alloc(0x2001))).status,400);
  assert.equal(writes,0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM firmwares').get().n,0);
});

test('历史错误记录依据原始分区表修正 USB 地址，未经修正仍不能导入 OTA',async t=>{
  const {db,upload,request,envelope}=await v2Fixture(t);
  const response=await upload(claw(),APP,{bootloader:APP});const {id}=await response.json();
  const fw=store.getFirmware(db,id),files=fw.files.map(f=>f.key==='boot_app0'?{...f,offset:0xe000}:f);
  db.prepare('UPDATE firmwares SET files=? WHERE id=?').run(JSON.stringify(files),id);
  const release=await request('/api/admin/ota/releases',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({firmwareId:id,envelope:envelope()})});
  assert.equal(release.status,400);
  assert.match((await release.json()).error,/不匹配/);
  assert.equal((await request(`/api/firmwares/${id}/manifest.json`)).status,409);
  const parts=await usbParts(await request(`/files/${id}/manifest.json`));
  assert.ok(parts.some(p=>p.address===0xf000));
  const repaired=store.getFirmware(db,id);
  assert.equal(repaired.files.find(f=>f.key==='boot_app0').offset,0xf000);
  assert.equal(repaired.downloads,1);
  assert.equal(repaired.releaseStatus,fw.releaseStatus);
  assert.equal(repaired.updatedAt,fw.updatedAt);
  assert.deepEqual(repaired.files,fw.files);
});

const legacyEntries = [
  {label:'nvs',type:1,subtype:2,offset:0x9000,size:0x5000},
  {label:'otadata',type:1,subtype:0,offset:0xe000,size:0x2000},
  {label:'ota_0',type:0,subtype:0x10,offset:0x10000,size:0x340000},
  {label:'ota_1',type:0,subtype:0x11,offset:0x350000,size:0x100000},
  {label:'resources',type:1,subtype:0x82,offset:0x450000,size:0x500000},
];
test('未知历史布局只按原表归档，拒绝旧标签页、通用驱动误刷及当前 OTA 签名',async t=>{
  const previous=process.env.OTA_DEVICE_SLUG;process.env.OTA_DEVICE_SLUG='custom-v2';
  t.after(()=>{if(previous===undefined)delete process.env.OTA_DEVICE_SLUG;else process.env.OTA_DEVICE_SLUG=previous;});
  for(const slug of ['waves-amoled-1.8','waveshare-amoled-1-8-v2','custom-v2']) {
    const {db,upload,request,envelope}=await v2Fixture(t,slug);
    db.prepare('UPDATE devices SET offsets_json=? WHERE id=?').run(JSON.stringify(V2_OFFSETS),'d');
    const response=await upload(table(legacyEntries));assert.equal(response.status,200);
    const {id}=await response.json();
    assert.deepEqual(store.getDevice(db,'d').offsets,V2_OFFSETS);
    const fw=store.getFirmware(db,id);
    assert.equal(fw.files.find(f=>f.key==='boot_app0').offset,0xe000);
    // 模拟旧网站用错最新模板，不改动任何构建产物。
    db.prepare('UPDATE firmwares SET files=? WHERE id=?').run(JSON.stringify(fw.files.map(f=>({...f,offset:V2_OFFSETS[f.key]}))),id);
    assert.equal((await request(`/api/firmwares/${id}/manifest.json`)).status,409);
    assert.equal((await request(`/files/${id}/manifest.json`)).status,409);
    const offsets=fw.files.map(p=>p.offset);
    assert.ok(offsets.includes(0xe000));assert.ok(offsets.includes(0x10000));assert.ok(offsets.includes(0x450000));
    const release=await request('/api/admin/ota/releases',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({firmwareId:id,envelope:envelope()})});
    assert.equal(release.status,400);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ota_releases').get().n,0);
  }
});

test('factory 旧包保留归档 boot_app0，但 USB 清单不向不存在的 OTA 数据区写入',async t=>{
  const {db,upload,request}=await v2Fixture(t,'sticks3');
  const entries=legacyEntries.filter(e=>e.label!=='otadata'&&e.label!=='ota_1').map(e=>e.label==='ota_0'?{...e,label:'factory',subtype:0}:e);
  const res=await upload(table(entries));assert.equal(res.status,200);const {id}=await res.json();
  const fw=store.getFirmware(db,id);assert.equal(fw.files.find(f=>f.key==='boot_app0').offset,null);
  const manifest=await (await request(`/api/firmwares/${id}/manifest.json`)).json();
  assert.equal(manifest.builds[0].parts.length,3);
  assert.ok(manifest.builds[0].parts.every(p=>!p.path.includes('boot_app0')&&p.offset>=0x8000));
});

test('坏分区表、缺失原文件和超大资源均不修正历史记录，错误定位到具体文件',async t=>{
  const {db,dir,upload,request}=await v2Fixture(t);
  const {id}=await (await upload()).json();
  const fw=store.getFirmware(db,id),file=path.join(dir,'firmware',id,'partitions.bin'),original=fs.readFileSync(file);
  const wrong=fw.files.map(f=>({...f,offset:f.key==='boot_app0'?0xe000:f.offset}));
  async function check(files,pattern,status=409) {
    db.prepare('UPDATE firmwares SET files=? WHERE id=?').run(JSON.stringify(files),id);
    const res=await request(`/api/firmwares/${id}/manifest.json`);assert.equal(res.status,status);
    assert.match((await res.json()).error,pattern);
    assert.deepEqual(store.getFirmware(db,id).files,files);assert.equal(store.getFirmware(db,id).downloads,0);
  }
  fs.writeFileSync(file,Buffer.alloc(original.length));await check(wrong,/SHA256/);
  const damaged=Buffer.from(original);damaged[140]^=1;fs.writeFileSync(file,damaged);
  await check(wrong.map(f=>f.key==='partitions'?{...f,sha256:crypto.createHash('sha256').update(damaged).digest('hex')}:f),/MD5/);
  fs.writeFileSync(file,original);
  await check(wrong.map(f=>f.key==='littlefs'?{...f,size:0x400001}:f),/littlefs.bin.*容量/);
  fs.rmSync(file);await check(wrong,/无法读取原始 partitions.bin/,503);
});

const stickEntries = [
  {label:'nvs',type:1,subtype:2,offset:0x9000,size:0x5000},
  {label:'otadata',type:1,subtype:0,offset:0xe000,size:0x2000},
  {label:'factory',type:0,subtype:0,offset:0x10000,size:0x300000},
  {label:'resources',type:1,subtype:0x82,offset:0x450000,size:0x200000},
];
test('Stick 和其他设备均以上传表为准，清单修正历史表内地址且保留芯片引导地址',async t=>{
  for(const chipFamily of ['ESP32-S3','ESP32']) {
    const bootloader=chipFamily==='ESP32'?0x1000:0;
    const defaults={bootloader,partitions:0x8000,boot_app0:0xf000,firmware:0x20000,littlefs:0x620000};
    const {db,upload,request}=await v2Fixture(t,'sticks3',undefined,{chipFamily,flashMb:8,offsets:defaults});
    const res=await upload(table(stickEntries),APP,{bootloader:APP});assert.equal(res.status,200);
    const {id}=await res.json(),fw=store.getFirmware(db,id);
    const expected={bootloader,partitions:0x8000,boot_app0:0xe000,firmware:0x10000,littlefs:0x450000};
    assert.deepEqual(Object.fromEntries(fw.files.map(file=>[file.key,file.offset])),expected);
    // 旧记录曾误用了默认应用/资源/otadata 地址，也必须按其原表纠正。
    db.prepare('UPDATE firmwares SET files=? WHERE id=?').run(JSON.stringify(fw.files.map(f=>({...f,offset:defaults[f.key]}))),id);
    const manifest=await request(`/api/firmwares/${id}/manifest.json`);assert.equal(manifest.status,200);
    assert.equal((await manifest.json()).builds[0].chipFamily,chipFamily);
    assert.deepEqual(store.getFirmware(db,id).files,fw.files);
    assert.deepEqual(store.getDevice(db,'d').offsets,defaults);
    const fallback=await upload(null);assert.equal(fallback.status,200);
    const fallbackId=(await fallback.json()).id;
    assert.deepEqual(Object.fromEntries(store.getFirmware(db,fallbackId).files.map(file=>[file.key,file.offset])),{
      boot_app0:defaults.boot_app0,firmware:defaults.firmware,littlefs:defaults.littlefs,
    });
    assert.equal((await request(`/api/firmwares/${fallbackId}/manifest.json`)).status,200);
  }
});

test('非微雪设备上传无效、缺目标、越界或超大镜像时拒绝，绝不回退默认模板',async t=>{
  let writes=0;
  const storage={uploadFirmwareBin:async()=>{writes++;throw Error('不应上传');}};
  const {db,dir,upload}=await v2Fixture(t,'sticks3',storage,{flashMb:8});
  const damaged=table(stickEntries);damaged[12]^=1;
  for(const bytes of [Buffer.alloc(128),damaged,
    table(stickEntries.filter(e=>e.label!=='resources')),
    table(stickEntries.map(e=>e.label==='resources'?{...e,size:0x500000}:e)),
  ]) assert.equal((await upload(bytes)).status,400);
  const oversized=await upload(table(stickEntries),APP,{littlefs:Buffer.alloc(0x200001)});
  assert.equal(oversized.status,400);assert.match((await oversized.json()).error,/littlefs.bin.*容量/);
  assert.equal(writes,0);assert.equal(db.prepare('SELECT COUNT(*) AS n FROM firmwares').get().n,0);
  assert.deepEqual(fs.readdirSync(path.join(dir,'tmp')),[]);
});

test('对象存储验证原表后修正历史地址；私有访问、撤销及发布竞争不泄露 URL 或落库',async t=>{
  const objects=new Map();let reads=0,urls=0,duringRead;
  const storage={
    async uploadFirmwareBin(id,name,file) {const key=`firmwares/${id}/${name}`;objects.set(key,fs.readFileSync(file));return key;},
    async readFirmwarePartition(key) {reads++;await duringRead?.();return objects.get(key);},
    async getFirmwareBinUrl(key) {urls++;return 'https://objects.example.test/'+key;},
    scheduleBackup() {},
  };
  const {db,ctx,upload,request}=await v2Fixture(t,'waves-amoled-1.8',storage);
  const {id}=await (await upload(claw(),APP,{bootloader:APP})).json();const fw=store.getFirmware(db,id);
  const files=fw.files.map(f=>f.key==='boot_app0'?{...f,offset:0xe000}:f);
  db.prepare('UPDATE firmwares SET files=? WHERE id=?').run(JSON.stringify(files),id);
  const url=`/files/${id}/manifest.json`;
  assert.equal((await request(url,{headers:{Cookie:''}})).status,404);assert.equal(reads,0);
  duringRead=()=>{ctx.releaseWriting=true;};
  assert.equal((await request(url)).status,503);ctx.releaseWriting=false;
  assert.deepEqual(store.getFirmware(db,id).files,files);assert.equal(urls,0);
  store.updateFirmwareStatus(db,id,'published');
  duringRead=()=>{store.updateFirmwareStatus(db,id,'withdrawn');};
  assert.equal((await request(url,{headers:{Cookie:''}})).status,404);assert.equal(urls,0);
  assert.deepEqual(store.getFirmware(db,id).files,files);
  store.updateFirmwareStatus(db,id,'published');duringRead=undefined;
  const response=await request(url,{headers:{Cookie:''}});assert.equal(response.status,200);
  assert.ok((await usbParts(response)).some(p=>p.address===0xf000));assert.equal(urls,0);
  const redirect=await request(`/files/${id}/firmware.bin`,{redirect:'manual'});
  assert.equal(redirect.status,302);assert.equal(urls,1);
  assert.equal(store.getFirmware(db,id).downloads,1);
  storage.readFirmwarePartition=async()=>{throw Error('offline');};
  assert.equal((await request(url)).status,503);assert.equal(urls,1);
});

test('设备管理对 V2 默认正确偏移并拒绝错误模板，Stick 模板保持 0xe000',async t=>{
  const {request}=await v2Fixture(t);
  async function create(slug,offsets) {
    const body=new FormData();body.set('slug',slug);body.set('name','Device');
    if(offsets)body.set('offsets',JSON.stringify(offsets));
    return request('/api/admin/devices',{method:'POST',body});
  }
  const created=await create('waveshare-amoled-1-8-v2');assert.equal(created.status,200);
  const id=(await created.json()).id;
  const bad=new FormData();bad.set('offsets',JSON.stringify({...V2_OFFSETS,boot_app0:0xe000}));
  assert.equal((await request('/api/admin/devices/'+id,{method:'PUT',body:bad})).status,400);
  assert.equal((await create('sticks3')).status,200);
  const devices=(await (await request('/api/admin/devices')).json()).devices;
  assert.deepEqual(devices.find(d=>d.id===id).offsets,V2_OFFSETS);
  assert.equal(devices.find(d=>d.id===id).flashMb,16);
  assert.equal(devices.find(d=>d.slug==='sticks3').offsets.boot_app0,0xe000);
});

test('CSV 与二进制解析读取 data/ota 偏移，不强制改动没有 OTA 分区的布局',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'stickmon-csv-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const csv=path.join(dir,'partitions.csv');
  fs.writeFileSync(csv,'otadata,data,ota,0xf000,0x2000\nfactory,app,factory,0x20000,0x300000\n');
  assert.equal(loadOffsetsFromCsv(csv).boot_app0,0xf000);
  assert.equal(offsetsFromPartitionBin(Buffer.from(table())).boot_app0,0xf000);
  const noOta=table([{label:'factory',type:0,subtype:0,offset:0x10000,size:0x300000}]);
  assert.equal(offsetsFromPartitionBin(Buffer.from(noOta)).boot_app0,undefined);
});

// 合成同格式 ZIP，使用仓库自带的真实固件预检程序，不读取玩家数据。
function usbArchive(dir,sd=false,change=()=>{}) {
  const root=fs.mkdtempSync(path.join(dir,'zip-'));
  const flashMB=sd?32:16;
  const entries=liteEntries('new');
  if (sd) {
    entries.find(e=>e.label==='resources').size+=16*1024*1024;
    entries.find(e=>e.label==='coredump').offset+=16*1024*1024;
  }
  const app=Buffer.alloc(128);
  app[0]=0xe9;app[3]=(sd?5:4)<<4;app.writeUInt16LE(9,12);
  app.writeUInt32LE(0xabcd5432,32);app.write(sd?'stickmon_sdgoods':'stickmon_amoled_1_8_v2',80);
  const raw={
    'bootloader.bin':app, 'partition-table.bin':table(entries).slice(0,3072),
    'otadata.bin':Buffer.alloc(8192), 'app.bin':app,
    'resources.bin':Buffer.alloc(sd?0x18e0000:0x8e0000),
    'preflight.wasm':fs.readFileSync(path.join(__dirname,'../public/debug-builds/preflight.wasm')),
  };
  const targets=[['@bootloader'],['@partitions'],['otadata'],sd?['ota_0','ota_1']:['ota_0'],['resources']];
  const info=name=>({name,size:raw[name].length,sha256:crypto.createHash('sha256').update(raw[name]).digest('hex')});
  const manifest={schema:2,flashMB,saveMigration:sd?'sdgoods-lite-1':'v2-lite-1',saveSchema:12,saveVersion:13,
    bootloaderOffset:0,partitionsOffset:0x8000,preflight:{...info('preflight.wasm'),saveSchema:12,saveVersion:13},
    files:Object.keys(raw).slice(0,5).map((name,i)=>({...info(name),targets:targets[i]}))};
  change(manifest,raw);
  raw['manifest.json']=JSON.stringify(manifest);
  for (const [key,bytes] of Object.entries(raw)) fs.writeFileSync(path.join(root,key),bytes);
  require('node:child_process').execFileSync('zip',['-q','-1','firmware.zip',...Object.keys(raw)],{cwd:root});
  const body=new FormData();
  for (const [k,v] of Object.entries({name:'StickMon',version:'2',gameId:'g',deviceId:'d'})) body.set(k,v);
  body.set('package',new Blob([fs.readFileSync(path.join(root,'firmware.zip'))]),'firmware.zip');
  return {manifest,body};
}

for (const sd of [false,true]) test((sd?'谷仓':'微雪')+'主站 ZIP 上传、预览、撤销、发布与 USB 安全清单',async t=>{
  const slug=sd?'sdgoods':'waves-amoled-1.8';
  const {request,db,dir,envelope}=await v2Fixture(t,slug,undefined,{flashMb:sd?32:16});
  const {manifest,body}=usbArchive(dir,sd);
  const uploaded=await request('/api/admin/firmwares',{method:'POST',body});
  const result=await uploaded.json();assert.equal(uploaded.status,200,result.error);
  const {id}=result;
  assert.deepEqual(fs.readdirSync(path.join(dir,'tmp')),[]);
  const fw=store.getFirmware(db,id);
  assert.equal(fw.releaseStatus,'draft');
  assert.equal(fw.files.find(f=>f.key==='preflight').offset,null);
  assert.equal(fw.files.find(f=>f.key==='littlefs').offset,0x710000);
  const read=url=>request(url,{headers:{Cookie:''}});
  const base='/files/'+id+'/';
  const url=base+'manifest.json';
  assert.equal((await read(url)).status,404);
  assert.deepEqual(await (await request(url)).json(),manifest);
  assert.equal((await request('/api/firmwares/'+id+'/manifest.json')).status,409);
  const ota=await request('/api/admin/ota/releases',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({firmwareId:id,envelope:envelope()})});
  assert.notEqual(ota.status,200);
  store.updateFirmwareStatus(db,id,'beta');
  const link=await (await request('/api/admin/firmwares/'+id+'/test-links',{method:'POST',
    headers:{'Content-Type':'application/json'},body:'{"expiresInDays":1}'})).json();
  const query='?token='+link.token;
  const preview=await (await read('/api/firmwares/'+id+'/preview'+query)).json();
  assert.equal(preview.firmware.usbManifestUrl,url+query);
  assert.deepEqual(await (await read(url+query)).json(),manifest);
  for (const f of [...manifest.files,manifest.preflight]) {
    const res=await read(base+f.name+query);
    assert.equal(res.status,200);
    assert.equal(crypto.createHash('sha256').update(Buffer.from(await res.arrayBuffer())).digest('hex'),f.sha256);
  }
  store.revokeFirmwareTestLink(db,link.id,id);
  for (const file of ['manifest.json','app.bin','preflight.wasm']) assert.equal((await read(base+file+query)).status,404);
  store.updateFirmwareStatus(db,id,'published');
  const combo=await (await read('/api/combos/stickmon/'+slug)).json();
  assert.equal(combo.capabilities.usbDevice,sd?'sdgoods':'waveshare-v2');
  assert.equal(combo.firmwares[0].usbManifestUrl,url);
  assert.equal((await read('/api/firmwares/'+id+'/manifest.json')).status,409);
  assert.deepEqual(await (await read(url)).json(),manifest);
  fs.writeFileSync(path.join(dir,'firmware',id,'partition-table.bin'),Buffer.alloc(3072));
  assert.equal((await read(url)).status,409);
});

test('新分区禁止散装上传，ZIP 校验失败后不留临时文件和固件记录',async t=>{
  const {upload,request,dir,db}=await v2Fixture(t);
  assert.equal((await upload(table(liteEntries('new')))).status,400);
  for (const [update,pattern] of [
    [m=>m.files[0].sha256='0'.repeat(64),/SHA256/],
    [m=>m.saveVersion=m.preflight.saveVersion=999,/预检程序/],
    [(m,files)=>{delete m.preflight;delete files['preflight.wasm'];},/预检程序/],
    [m=>m.files[4].targets=['gamesave'],/禁止写入|目标/],
    [(_,files)=>files['extra.bin']=APP,/清单不一致/],
  ]) {
    const {body}=usbArchive(dir,false,update);
    const res=await request('/api/admin/firmwares',{method:'POST',body});
    assert.equal(res.status,400);
    assert.match((await res.json()).error,pattern);
  }
  const {body}=usbArchive(dir,true);
  assert.equal((await request('/api/admin/firmwares',{method:'POST',body})).status,400);
  body.set('firmware',new Blob([APP]),'firmware.bin');
  assert.equal((await request('/api/admin/firmwares',{method:'POST',body})).status,400);
  assert.deepEqual(fs.readdirSync(path.join(dir,'tmp')),[]);
  assert.deepEqual(fs.readdirSync(path.join(dir,'firmware')),[]);
  assert.equal(store.listFirmwares(db).length,0);
});

test('对象存储的迁移包上传遇到发布锁时回收全部文件，预检签名期间撤回也不跳转',async t=>{
  const objects=new Map();
  let whileUploading, whileSigning;
  const storage={
    async uploadFirmwareBin(id,name,source) {
      const key='firmwares/'+id+'/'+name;
      objects.set(key,fs.readFileSync(source));
      whileUploading?.(name);
      return key;
    },
    async deleteFirmwareFiles(keys){for (const k of keys) objects.delete(k);},
    async readFirmwarePartition(key){return objects.get(key);},
    async getFirmwareBinUrl(key){whileSigning?.();return 'https://objects.example.test/'+key+'?signature=short';},
  };
  const {dir,request,ctx,db}=await v2Fixture(t,'waves-amoled-1.8',storage);
  const {body}=usbArchive(dir);
  whileUploading=name=>{if(name==='preflight.wasm')ctx.releaseWriting=true;};
  assert.equal((await request('/api/admin/firmwares',{method:'POST',body})).status,409);
  assert.equal(objects.size,0);
  assert.equal(store.listFirmwares(db).length,0);
  ctx.releaseWriting=false;whileUploading=null;
  const {id}=await (await request('/api/admin/firmwares',{method:'POST',body})).json();
  assert.equal(objects.size,6);
  store.updateFirmwareStatus(db,id,'published');
  const read=filename=>request('/files/'+id+'/'+filename,{headers:{Cookie:''},redirect:'manual'});
  assert.equal((await read('manifest.json')).status,200);
  assert.equal((await read('app.bin')).status,302);
  whileSigning=()=>store.updateFirmwareStatus(db,id,'withdrawn');
  const res=await read('preflight.wasm');
  assert.equal(res.status,404);
  assert.equal(res.headers.get('location'),null);
  assert.doesNotMatch(JSON.stringify(store.getFirmware(db,id).files),/signature=short/);
});

for (const remote of [false,true]) {
  test('沿用封面只允许同一组合，删除原版不影响新草稿 · '+(remote?'对象存储':'本地'),async t=>{
    const images = new Map();
    const storage = remote ? {
      uploadFirmwareBin:async (id,name)=>'firmwares/'+id+'/'+name,
      uploadFirmwareImage:async (id,bytes,mime)=>{
        assert.equal(mime,'image/png');
        const key = 'firmware-images/'+id+'.png';
        images.set(key,Buffer.from(bytes));
        return key;
      },
      readFirmwareImage:async key=>images.get(key),
      deleteFirmwareFiles:async (_,key)=>images.delete(key),
    } : undefined;
    const {db,dir,request}=await v2Fixture(t,'waves-amoled-1.8',storage);
    store.insertDevice(db,{id:'other',slug:'other',name:'Other',flashMb:16,offsets:V2_OFFSETS});
    store.upsertCombo(db,{gameId:'g',deviceId:'other'});
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
    // 每次使用不同构建，避免相同内容直接复用原记录而跳过封面拷贝。
    let build = 0;
    async function save(coverFrom,deviceId='d',image=false) {
      const body=new FormData();
      for(const [key,value] of Object.entries({gameId:'g',deviceId,name:'V2',version:'1'})) body.set(key,value);
      body.set('firmware',new Blob([APP,Uint8Array.of(++build)]),'firmware.bin');
      if (coverFrom) body.set('coverFrom',coverFrom);
      if (image) body.set('image',new Blob([png],{type:'image/png'}),'cover.png');
      return request('/api/admin/firmwares',{method:'POST',body});
    }
    const first=await save(null,'d',true);
    assert.equal(first.status,200);
    const {id}=await first.json();
    assert.equal((await save(id,'other')).status,400);
    assert.equal((await save(id,'d',true)).status,400);
    const next=await save(id);
    assert.equal(next.status,200);
    const copy=store.getFirmware(db,(await next.json()).id);
    assert.equal(copy.releaseStatus,'draft');
    assert.notEqual(copy.image,store.getFirmware(db,id).image);
    assert.equal((await request('/api/admin/firmwares/'+id,{method:'DELETE'})).status,200);
    assert.deepEqual(remote ? images.get(copy.image) : fs.readFileSync(path.join(dir,'images',copy.image)),png);
    assert.equal((await save(id)).status,400);
  });
}
