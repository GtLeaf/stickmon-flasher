'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const {randomBytes} = require('node:crypto');
const {once} = require('node:events');
const {initDb} = require('../src/db');
const {register} = require('../src/device-diagnostics');
const {table} = require('./helpers/device-backup-fixtures');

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
  assert.equal((await (await post({})).json()).id,'D1');
  const bytes=table([{label:'resources',type:1,subtype:0x82,offset:0x620000,size:0x900000},
    {label:'photos',type:1,subtype:0x81,offset:0xf20000,size:0xd0000},
    {label:'extra',type:1,subtype:1,offset:0x1000000,size:4096}]).subarray(0,0xc00);
  const read={chip:'ESP32-S3',bytes:32*1048576,status:'read',stage:'table',table:Buffer.from(bytes).toString('base64')};
  for (const update of [read,{},read]) {
    assert.deepEqual(await (await post(update)).json(),{id:'D1',status:'read'});
  }
  const [record]=(await list('?number=d1')).records;
  assert.equal(record.layout,'独立 photos 分区');assert.equal(record.checksum,'MD5 已验证');
  assert.equal(record.entries[2].offset,0x1000000);assert.equal(backups,2);assert.equal(record.key,undefined);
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
});
