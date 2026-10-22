'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const store = require('../src/db');
const {registerRoutes} = require('../src/routes');
const {table} = require('./helpers/device-backup-fixtures');

test('上传分区表优先推导烧录位置，缺表时设备模板不被全局 CSV 覆盖', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stickmon-upload-test-'));
  const db = store.initDb(':memory:');
  for (const folder of ['tmp','firmware','images','slides','ads']) fs.mkdirSync(path.join(dir,folder));
  const partitionsCsv = path.join(dir,'partitions.csv');
  fs.writeFileSync(partitionsCsv,'factory,app,factory,0x10000,0x300000\nlittlefs,data,spiffs,0x450000,0x100000\n');
  store.insertGame(db,{id:'g',slug:'stickmon',name:'StickMon'});
  const offsets = {bootloader:0,partitions:0x8000,boot_app0:0xf000,firmware:0x30000,littlefs:0x700000};
  store.insertDevice(db,{id:'d',slug:'waveshare-amoled-1-8-v2',name:'V2',flashMb:16,offsets});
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
  assert.deepEqual(await upload(false),{firmware:0x30000,littlefs:0x700000,boot_app0:0xf000});
  assert.deepEqual(await upload(true),{firmware:0x20000,littlefs:0x620000,boot_app0:0xf000,partitions:0x8000});
});
