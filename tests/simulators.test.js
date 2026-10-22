'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync, spawnSync} = require('node:child_process');
const store = require('../src/db');
const express = require('express');
const {registerRoutes} = require('../src/routes');
const {inspectSimulator, registerBundledSimulators, AMOLED_DIR} = require('../src/simulators');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'stickmon-sim-test-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  return root;
}
function bundle(root, dir = '') {
  const folder = path.join(root,dir); fs.mkdirSync(folder,{recursive:true});
  fs.writeFileSync(path.join(folder,'index.html'), '<script>var SIM_ASSETS = {"stickmon.wasm":"stickmon.1234567890.wasm","stickmon.data":"stickmon.1234567890.data"};</script><script src="stickmon.1234567890.js"></script>');
  for(const ext of ['js','wasm','data']) fs.writeFileSync(path.join(folder,`stickmon.1234567890.${ext}`),'fixture');
  return folder;
}
test('complete root and nested bundles are available; missing resources are not', t => {
  const root=fixture(t); bundle(root); const nested=bundle(root,AMOLED_DIR);
  assert.equal(inspectSimulator('',root).entry,'/assets/sim/index.html');
  assert.equal(inspectSimulator(AMOLED_DIR,root).available,true);
  fs.unlinkSync(path.join(nested,'stickmon.1234567890.data'));
  assert.equal(inspectSimulator(AMOLED_DIR,root).available,false);
});
test('directory traversal, invalid manifests and symlink escapes are rejected', t => {
  const root=fixture(t), outside=fixture(t); bundle(outside);
  for(const dir of ['../outside','/tmp','a//b','a/..','a?b']) assert.equal(inspectSimulator(dir,root).available,false);
  fs.symlinkSync(outside,path.join(root,'escape'));
  assert.equal(inspectSimulator('escape',root).available,false);
  bundle(root); fs.unlinkSync(path.join(root,'stickmon.1234567890.wasm'));
  fs.symlinkSync(path.join(outside,'stickmon.1234567890.wasm'),path.join(root,'stickmon.1234567890.wasm'));
  assert.equal(inspectSimulator('',root).available,false);
});
test('bundled V2 registration preserves device settings and administrator disable', t => {
  const root=fixture(t), db=store.initDb(':memory:');t.after(()=>db.close());
  bundle(root,AMOLED_DIR);
  store.insertGame(db,{id:'g',slug:'stickmon',name:'StickMon'});
  store.insertDevice(db,{id:'d',slug:'waveshare-amoled-1-8-v2',name:'V2',offsets:{firmware:131072}});
  assert.equal(registerBundledSimulators(db,root),false);
  store.upsertCombo(db,{gameId:'g',deviceId:'d'});
  assert.equal(registerBundledSimulators(db,root),true);
  assert.equal(store.getSimulator(db,'g','d').dir,AMOLED_DIR);
  store.setSimulatorEnabled(db,'g','d',false);
  assert.equal(registerBundledSimulators(db,root),false);
  assert.equal(store.getSimulator(db,'g','d').enabled,false);
  assert.equal(store.getDevice(db,'d').offsets.firmware,131072);
});
test('legacy and configured V2 slugs register without renaming devices or reviving disabled entries', t => {
  const root = fixture(t), db = store.initDb(':memory:');
  const previous = process.env.OTA_DEVICE_SLUG;
  process.env.OTA_DEVICE_SLUG = 'custom-v2';
  t.after(() => {
    db.close();
    if (previous === undefined) delete process.env.OTA_DEVICE_SLUG; else process.env.OTA_DEVICE_SLUG = previous;
  });
  bundle(root, AMOLED_DIR);
  store.insertGame(db, { id: 'g', slug: 'stickmon', name: 'StickMon' });
  for (const slug of ['waves-amoled-1.8', 'custom-v2']) {
    store.insertDevice(db, { id: slug, slug, name: 'V2', offsets: {} });
    store.upsertCombo(db, { gameId: 'g', deviceId: slug });
  }
  assert.equal(registerBundledSimulators(db, root), true);
  for (const slug of ['waves-amoled-1.8', 'custom-v2']) {
    assert.equal(store.getDevice(db, slug).slug, slug);
    assert.equal(store.getSimulator(db, 'g', slug).dir, AMOLED_DIR);
    store.setSimulatorEnabled(db, 'g', slug, false);
  }
  assert.equal(registerBundledSimulators(db, root), false);
  assert.equal(store.getSimulator(db, 'g', 'waves-amoled-1.8').enabled, false);
});
test('hash publication rewrites inert loader and retains assets referenced by old entries', t => {
  const root=fixture(t);bundle(root);
  fs.writeFileSync(path.join(root,'index.html'),'<script>var SIM_ASSETS = {}; var Module = {locateFile: function(path) { return path; },};</script><script type="application/x-stickmon" data-src="stickmon.js"></script>');
  for(const ext of ['js','wasm','data']) fs.writeFileSync(path.join(root,`stickmon.${ext}`),'new '+ext);
  execFileSync(process.execPath,[path.join(__dirname,'../scripts/hash-sim-assets.js'),'--root',root]);
  assert.equal(inspectSimulator('',root).available,true);
  assert.equal(fs.existsSync(path.join(root,'stickmon.1234567890.wasm')),true);
  assert.match(fs.readFileSync(path.join(root,'index.html'),'utf8'),/data-src="stickmon\.[a-f0-9]{10}\.js"/);
});
test('incomplete publication leaves the serving entry and fresh inputs intact', t => {
  const root=fixture(t);bundle(root);
  const before=fs.readFileSync(path.join(root,'index.html'),'utf8');
  fs.writeFileSync(path.join(root,'stickmon.js'),'new');
  const result=spawnSync(process.execPath,[path.join(__dirname,'../scripts/hash-sim-assets.js'),'--root',root]);
  assert.notEqual(result.status,0);
  assert.equal(fs.readFileSync(path.join(root,'index.html'),'utf8'),before);
  assert.equal(fs.existsSync(path.join(root,'stickmon.js')),true);
});

test('API exposes only complete bundles and rejects invalid admin registrations', async t => {
  const root=fixture(t), db=store.initDb(':memory:');
  store.insertGame(db,{id:'g',slug:'stickmon',name:'StickMon'});
  store.insertDevice(db,{id:'d',slug:'waveshare-amoled-1-8-v2',name:'V2',offsets:{}});
  store.upsertCombo(db,{gameId:'g',deviceId:'d'});
  store.upsertSimulator(db,{gameId:'g',deviceId:'d',dir:AMOLED_DIR});
  const app=express();app.use(express.json());const pass=(req,res,next)=>next();
  registerRoutes(app,{db,dataDir:root,simRoot:root},{apiLimiter:pass,downloadLimiter:pass,heavyGuard:pass,requireAdmin:pass});
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  t.after(()=>{server.close();db.close();});
  const origin=`http://127.0.0.1:${server.address().port}`;
  const detail=()=>fetch(origin+'/api/combos/stickmon/waveshare-amoled-1-8-v2').then(r=>r.json());
  assert.equal((await detail()).simulator.available,false);
  assert.equal((await (await fetch(origin+'/api/games')).json()).games.length,0);
  const put=dir=>fetch(origin+'/api/admin/simulators/g/d',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({enabled:true,dir})});
  assert.equal((await put('../escape')).status,400);
  assert.equal((await put(AMOLED_DIR)).status,400);
  bundle(root,AMOLED_DIR);
  assert.equal((await put(AMOLED_DIR)).status,200);
  assert.equal((await detail()).simulator.available,true);
  assert.equal((await (await fetch(origin+'/api/games')).json()).games[0].combos[0].hasSimulator,true);
});
