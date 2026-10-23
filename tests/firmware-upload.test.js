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
const {table} = require('./helpers/device-backup-fixtures');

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
const APP = Buffer.from([0xe9,1,2,3]);
async function v2Fixture(t, slug = 'waves-amoled-1.8', storage, device = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'stickmon-v2-offset-test-'));
  for (const folder of ['tmp','firmware','images','slides','ads']) fs.mkdirSync(path.join(dir,folder));
  const db=store.initDb(':memory:');
  db.prepare('INSERT INTO sessions VALUES (?,?,?)').run('upload-test', 1, Date.now()+60000);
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
  async function upload(partitions=table().subarray(0,0xc00), boot=APP, extra={}) {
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
  const res=await upload();assert.equal(res.status,200);const {id}=await res.json();
  assert.equal(store.getFirmware(db,id).files.find(f=>f.key==='boot_app0').offset,0xf000);
  assert.deepEqual(store.getDevice(db,'d').offsets,V2_OFFSETS);
  const manifest=await request(`/api/firmwares/${id}/manifest.json`);
  assert.equal(manifest.status,200);
  assert.ok((await manifest.json()).builds[0].parts.some(p=>p.offset===0xf000));
  const release=await request('/api/admin/ota/releases',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({firmwareId:id,envelope:envelope()})});
  assert.equal(release.status,200);
  const fallback=await upload(null);assert.equal(fallback.status,200);
  assert.equal(store.getFirmware(db,(await fallback.json()).id).files.find(f=>f.key==='boot_app0').offset,0xf000);
});

test('微雪 V2 未上传分区表时按设备默认模板保存，USB 可用且不尝试读取原表',async t=>{
  const {db,dir,request,upload,envelope}=await v2Fixture(t,'waveshare-amoled-1-8-v2');
  const defaults=store.getDevice(db,'d').offsets;
  const response=await upload(null);assert.equal(response.status,200);
  const {id}=await response.json(),files=store.getFirmware(db,id).files;
  assert.deepEqual(Object.fromEntries(files.map(file=>[file.key,file.offset])),{
    boot_app0:defaults.boot_app0,firmware:defaults.firmware,littlefs:defaults.littlefs,
  });
  // 上传时的默认值固定在该版本中，修改设备模板不会追溯改动它。
  db.prepare('UPDATE devices SET offsets_json=? WHERE id=?').run(JSON.stringify(V2_OFFSETS),'d');
  const manifest=await request(`/api/firmwares/${id}/manifest.json`);assert.equal(manifest.status,200);
  assert.ok((await manifest.json()).builds[0].parts.some(p=>p.offset===defaults.boot_app0));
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
  const response=await upload();const {id}=await response.json();
  const fw=store.getFirmware(db,id),files=fw.files.map(f=>f.key==='boot_app0'?{...f,offset:0xe000}:f);
  db.prepare('UPDATE firmwares SET files=? WHERE id=?').run(JSON.stringify(files),id);
  const release=await request('/api/admin/ota/releases',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({firmwareId:id,envelope:envelope()})});
  assert.equal(release.status,400);
  assert.match((await release.json()).error,/不匹配/);
  const manifest=await request(`/api/firmwares/${id}/manifest.json`);
  assert.equal(manifest.status,200);
  assert.ok((await manifest.json()).builds[0].parts.some(p=>p.offset===0xf000));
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
test('历史布局按自己的分区表上传和刷机，保留当前设备模板且拒绝当前 OTA 签名',async t=>{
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
    const manifest=await request(`/api/firmwares/${id}/manifest.json`);assert.equal(manifest.status,200);
    const offsets=(await manifest.json()).builds[0].parts.map(p=>p.offset);
    assert.ok(offsets.includes(0xe000));assert.ok(offsets.includes(0x10000));assert.ok(offsets.includes(0x450000));
    const release=await request('/api/admin/ota/releases',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({firmwareId:id,envelope:envelope()})});
    assert.equal(release.status,400);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ota_releases').get().n,0);
  }
});

test('factory 旧包保留归档 boot_app0，但 USB 清单不向不存在的 OTA 数据区写入',async t=>{
  const {db,upload,request}=await v2Fixture(t);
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
  const {id}=await (await upload()).json();const fw=store.getFirmware(db,id);
  const files=fw.files.map(f=>f.key==='boot_app0'?{...f,offset:0xe000}:f);
  db.prepare('UPDATE firmwares SET files=? WHERE id=?').run(JSON.stringify(files),id);
  const url=`/api/firmwares/${id}/manifest.json`;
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
  assert.ok((await response.json()).builds[0].parts.some(p=>p.offset===0xf000));assert.equal(urls,4);
  assert.equal(store.getFirmware(db,id).downloads,1);
  storage.readFirmwarePartition=async()=>{throw Error('offline');};
  assert.equal((await request(url)).status,503);assert.equal(urls,4);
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
