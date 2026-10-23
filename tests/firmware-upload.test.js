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
async function v2Fixture(t, slug = 'waves-amoled-1.8', storage) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'stickmon-v2-offset-test-'));
  for (const folder of ['tmp','firmware','images','slides','ads']) fs.mkdirSync(path.join(dir,folder));
  const db=store.initDb(':memory:');
  db.prepare('INSERT INTO sessions VALUES (?,?,?)').run('upload-test', 1, Date.now()+60000);
  store.insertGame(db,{id:'g',slug:'stickmon',name:'StickMon'});
  store.insertDevice(db,{id:'d',slug,name:'V2',flashMb:16,offsets:{...V2_OFFSETS,boot_app0:0xe000}});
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
  async function upload(partitions=table().subarray(0,0xc00), boot=APP) {
    const body=new FormData();
    for (const [key,value] of Object.entries({gameId:'g',deviceId:'d',name:'V2',version:'1'})) body.set(key,value);
    for (const name of ['firmware','littlefs','boot_app0']) body.set(name,new Blob([name==='boot_app0'?boot:APP]),name+'.bin');
    if (partitions!==null) body.set('partitions',new Blob([partitions]),'partitions.bin');
    return request('/api/admin/firmwares',{method:'POST',body});
  }
  function envelope() {
    const payload=Buffer.from(JSON.stringify({debug:false,schema:1,target:'waveshare-amoled-1.8-v2',flavor:'lite',
      layout:'waveshare-v2-16m-v1',saveSchema:3,saveVersion:5,minSaveSchema:1,minSaveVersion:1,
      build:2026102201,version:'1',size:APP.length,sha256:crypto.createHash('sha256').update(APP).digest('hex'),resourceSha256:'a'.repeat(64)}));
    return {payload:payload.toString('base64'),signature:crypto.sign('sha256',payload,key.privateKey).toString('base64')};
  }
  return {db,dir,request,upload,envelope};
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
  assert.equal((await upload(null)).status,200);
});

test('微雪 V2 无分区表且模板错误时拒绝，不能遗留固件或修改模板',async t=>{
  const {db,dir,upload}=await v2Fixture(t,'waveshare-amoled-1-8-v2');
  const response=await upload(null);assert.equal(response.status,400);
  assert.match((await response.json()).error,/boot_app0.*0xf000/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM firmwares').get().n,0);
  assert.equal(store.getDevice(db,'d').offsets.boot_app0,0xe000);
  assert.deepEqual(fs.readdirSync(path.join(dir,'firmware')),[]);
  assert.deepEqual(fs.readdirSync(path.join(dir,'tmp')),[]);
});

test('微雪 V2 拒绝缺少 OTA、错误地址、损坏校验、超大初始化镜像，写入对象存储前拦截',async t=>{
  let writes=0;
  const {db,upload}=await v2Fixture(t,'waves-amoled-1.8',{uploadFirmwareBin:async()=>{writes++;throw Error('不应上传');}});
  const entries=parsePartitionTable(Buffer.from(table()));
  const noOta=table(entries.filter(e=>e.subtype!==0 || e.type!==1));
  const wrong=table(entries.map(e=>e.type===1&&e.subtype===0?{...e,offset:0xe000}:e));
  const damaged=table();damaged[128]^=1;
  for(const bytes of [noOta,wrong,damaged,Buffer.alloc(128)]) assert.equal((await upload(bytes)).status,400);
  assert.equal((await upload(table(),Buffer.alloc(0x2001))).status,400);
  assert.equal(writes,0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM firmwares').get().n,0);
});

test('历史错误记录禁止 USB manifest，模板修正不会改写旧记录或放宽 OTA 校验',async t=>{
  const {db,upload,request,envelope}=await v2Fixture(t);
  const response=await upload();const {id}=await response.json();
  const fw=store.getFirmware(db,id),files=fw.files.map(f=>f.key==='boot_app0'?{...f,offset:0xe000}:f);
  db.prepare('UPDATE firmwares SET files=? WHERE id=?').run(JSON.stringify(files),id);
  assert.equal((await request(`/api/firmwares/${id}/manifest.json`)).status,409);
  assert.equal(store.getFirmware(db,id).downloads,0);
  const release=await request('/api/admin/ota/releases',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({firmwareId:id,envelope:envelope()})});
  assert.equal(release.status,400);
  assert.match((await release.json()).error,/不匹配/);
  assert.equal(store.getFirmware(db,id).files.find(f=>f.key==='boot_app0').offset,0xe000);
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
