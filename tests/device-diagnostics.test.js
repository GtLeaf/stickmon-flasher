'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const {randomBytes} = require('node:crypto');
const {once} = require('node:events');
const {mkdtempSync, rmSync} = require('node:fs');
const {tmpdir} = require('node:os');
const path = require('node:path');
const {DatabaseSync} = require('node:sqlite');
const {initDb} = require('../src/db');
const {register} = require('../src/device-diagnostics');
const {table} = require('./helpers/device-backup-fixtures');
const {waveshareFactory,sdgoodsFactory,sdgoodsPlugins,targetEntries} = require('./helpers/official-boards');

test('报告按点击去重、管理员编号搜索、保留真实容量与校验结果', async t => {
  const db=initDb(':memory:'), app=express();
  app.use(express.json()); let backups=0;
  register(app,db,{apiLimiter:(_q,_s,next)=>next(),
    requireAdmin:(q,s,next)=>q.headers.authorization==='test'?next():s.sendStatus(401),backup:()=>backups++});
  const server=app.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(()=>{server.close();db.close();});
  const root='http://127.0.0.1:'+server.address().port+'/api';
  const base={key:randomBytes(16).toString('hex'),status:'pending',stage:'select',
    browser:{name:'Chrome 140',os:'Windows',secure:true,serial:true,policy:true}};
  const post=data=>fetch(root+'/device-diagnostics',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...base,...data})});
  const list=async query=>(await fetch(root+'/admin/device-diagnostics'+query,{headers:{authorization:'test'}})).json();
  assert.equal((await fetch(root+'/admin/device-diagnostics')).status,401);
  for (const [status,stage] of [['pending','select'],['cancelled','select'],['busy','select'],
      ['failed','select'],['failed','connect'],['policy','browser'],['unsupported','browser']]) {
    assert.deepEqual(await (await post({status,stage})).json(),{ignored:true});
  }
  assert.equal(backups,0);
  assert.deepEqual((await list('')).records,[]);
  const bytes=table([{label:'resources',type:1,subtype:0x82,offset:0x620000,size:0x900000},
    {label:'photos',type:1,subtype:0x81,offset:0xf20000,size:0xd0000},
    {label:'extra',type:1,subtype:1,offset:0x1000000,size:4096}]).subarray(0,0xc00);
  const read={chip:'ESP32-S3',bytes:32*1048576,status:'read',stage:'table',table:Buffer.from(bytes).toString('base64')};
  for (const update of [read,read]) {
    assert.deepEqual(await (await post(update)).json(),{id:'D1',status:'read'});
  }
  const [record]=(await list('?number=d1')).records;
  assert.equal(record.layout,'独立 photos 分区');assert.equal(record.checksum,'MD5 已验证');
  assert.equal(record.entries[2].offset,0x1000000);assert.equal(backups,1);assert.equal(record.key,undefined);
  const key=()=>randomBytes(16).toString('hex');
  const noDigest=bytes.slice();noDigest.fill(255,96);
  await post({...read,key:key(),table:Buffer.from(noDigest).toString('base64')});
  assert.equal((await list('?number=2')).records[0].checksum,'无 MD5 记录');
  bytes[5]^=1;
  await post({...read,key:key(),table:Buffer.from(bytes).toString('base64')});
  const bad=(await list('?number=D3')).records[0];
  assert.equal(bad.status,'failed');assert.match(bad.error,/MD5|无效/);
  for(const status of ['unsupported','cancelled']) await post({key:key(),status,stage:'browser'});
  assert.deepEqual((await list('?before=3')).records.map(r=>r.id),['D2','D1']);
  assert.equal((await post({key:'invalid'})).status,400);
  const session = key();
  const submit = async data => (await post({...data,key:session})).json();
  const browser = {...base.browser,os:'Android',serial:false,transport:'usb'};
  const failed = await submit({status:'failed',stage:'table',attempt:1,browser,error:'MD5'});
  assert.equal(failed.status,'failed');
  const retry = await submit({...read,table:Buffer.from(noDigest).toString('base64'),attempt:2,browser});
  assert.deepEqual(retry,{id:failed.id,status:'read'});
  assert.deepEqual(await submit({status:'failed',stage:'identity',attempt:1}),retry);
  assert.deepEqual(await submit({status:'failed',stage:'connect',attempt:3}),{ignored:true});
  const [saved]=(await list('?number='+retry.id)).records;
  assert.equal(saved.status,'read');
  assert.equal(saved.browser.transport,'usb');
  assert.equal((await post({attempt:-1})).status,400);
  for (const [mb,source,layout] of [
    [16,table(waveshareFactory()),'其他固件'],
    [32,sdgoodsFactory(),'其他固件'],
    [32,sdgoodsPlugins(false),'其他固件'],
    [32,sdgoodsPlugins(true),'其他固件'],
    [16,table(targetEntries(false)),'StickMon 独立存档分区'],
    [32,table(targetEntries(true)),'StickMon 独立存档分区'],
  ]) {
    const data=Buffer.from(source.subarray(0,0xc00)).toString('base64');
    const ack=await (await post({...read,key:key(),bytes:mb*1048576,table:data})).json();
    const [item]=(await list('?number='+ack.id)).records;
    assert.equal(item.status,'read');
    assert.equal(item.layout,layout);
    assert.equal(item.checksum,'MD5 已验证');
  }
  for (let i=0;i<101;i++) await post({key:key(),status:'failed',stage:'table',error:'MD5'});
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM device_diagnostics').get().n,100);
  assert.deepEqual((await list('?number=D1')).records,[]);
  const pages = [];
  let cursor = '';
  do {
    const page = await list(cursor);
    pages.push(...page.records);
    cursor = page.next ? '?before='+page.next : '';
  } while (cursor);
  assert.equal(new Set(pages.map(row=>row.id)).size,100);
});

test('旧库启动时保留最新 100 条，并保留原反馈编号', t => {
  const dir = mkdtempSync(path.join(tmpdir(),'diagnostics-upgrade-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file = path.join(dir,'old.db');
  const legacy = new DatabaseSync(file);
  legacy.exec('CREATE TABLE device_diagnostics(id INTEGER PRIMARY KEY, request_key TEXT UNIQUE, created_at INTEGER, status TEXT, report TEXT)');
  const add = legacy.prepare("INSERT INTO device_diagnostics VALUES(?,?,0,'unsupported','{}')");
  for (let id=1;id<=110;id++) add.run(id,String(id));
  legacy.close();
  const db = initDb(file);
  t.after(()=>db.close());
  const row = db.prepare('SELECT count(*) AS total,min(id) AS first,max(id) AS last,max(attempt) AS attempt FROM device_diagnostics').get();
  assert.deepEqual({...row},{total:100,first:11,last:110,attempt:0});
});
