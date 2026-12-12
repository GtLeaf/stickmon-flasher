'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {generateKeyPairSync,sign} = require('node:crypto');
const {md5,table,liteEntries} = require('./helpers/device-backup-fixtures');
const mac = '12:34:56:78:9a:bc';
const manifest = 'a'.repeat(64), index = 'b'.repeat(64);

test('进入 ROM 前核对随机应答，忽略旧应答，超时和拔线后释放原端口', async () => {
  const {queryResourceIdentity} = await import('../public/debug-builds/sdgoods-resources.mjs');
  for (const mode of ['matching','silent','unavailable','disconnect','bad']) {
    let input, closed = false;
    const port = {
      async open() {
        this.readable = new ReadableStream({start(controller) { input = controller; }});
        this.writable = new WritableStream({write(bytes) {
          const nonce = new TextDecoder().decode(bytes).match(/^\nSMON-RESOURCES ([0-9a-f]{32})\n$/)[1];
          const put = text=>input.enqueue(new TextEncoder().encode(text));
          put('SMON RESOURCES '+ '0'.repeat(32)+' '+mac+' '+manifest+' '+index+'\n');
          if (mode === 'matching') {
            put('SMON RES'); put('OURCES '+nonce+' '+mac+' '+manifest+' '+index+'\r\n');
          } else if (mode === 'unavailable' || mode === 'bad') {
            put('SMON RESOURCES '+nonce+' '+(mode === 'unavailable' ? mode : 'invalid '+manifest+' '+index)+'\n');
          } else if (mode === 'disconnect') input.close();
        }});
      },
      async close() {
        assert.equal(this.readable.locked,false); assert.equal(this.writable.locked,false); closed = true;
      },
    };
    assert.deepEqual(await queryResourceIdentity(port,20),mode === 'matching' ? {mac,manifest,index} : undefined);
    assert.equal(closed,true);
  }
});

test('资源证明必须使用发布签名，并绑定选中的资源、分区表及两个应用槽', async () => {
  const {signedResourceIdentity} = await import('../public/debug-builds/sdgoods-resources.mjs');
  const {privateKey,publicKey} = generateKeyPairSync('ec',{namedCurve:'prime256v1'});
  const key = publicKey.export({type:'spki',format:'der'}).toString('base64');
  const payload = Buffer.from(JSON.stringify({target:'sdgoods',layout_id:'sdgoods-32m-lite-v1',content_abi:1,
    resource_size:0x18e0000,resource_sha256:'1'.repeat(64),app_sha256:'2'.repeat(64),
    partition_table_sha256:'3'.repeat(64),resource_manifest_sha256:manifest,index_sha256:index}));
  const m = {saveMigration:'sdgoods-lite-1',resourceEnvelope:{payload:payload.toString('base64'),
    signature:sign('sha256',payload,privateKey).toString('base64')},files:[
      {targets:['resources'],sha256:'1'.repeat(64),size:0x18e0000},
      {targets:['ota_0','ota_1'],sha256:'2'.repeat(64)}, {targets:['@partitions'],sha256:'3'.repeat(64)},
    ]};
  assert.deepEqual(await signedResourceIdentity(m,key),{manifest,index});
  assert.equal(await signedResourceIdentity(m),undefined);
  for (const edit of [copy=>{ delete copy.resourceEnvelope; },copy=>{copy.files[0].size--;},
    copy=>{copy.files[0].sha256=manifest;},copy=>{copy.files[1].targets.pop();},
    copy=>{copy.resourceEnvelope.development=true;},copy=>{copy.resourceEnvelope.signature='AA==';},
    copy=>{copy.files[2].sha256=index;},copy=>{copy.saveMigration='v2-lite-1';}]) {
    const copy=structuredClone(m); edit(copy); assert.equal(await signedResourceIdentity(copy,key),undefined);
  }
});

test('谷仓同布局签名匹配时跳过资源，旧固件或不匹配应答逐块核对，迁移和异表全写', async () => {
  const {prepareFlash} = await import('../public/debug-builds/migration.mjs');
  const part = table(liteEntries('new').map(e => e.label === 'resources' ? {...e,size:e.size+0x1000000} :
    e.label === 'coredump' ? {...e,offset:e.offset+0x1000000} : e));
  const resource = Buffer.alloc(0x18e0000,42);
  const images=[{address:0x8000,data:part.subarray(0,0xc00)},...[0,0xf000,0x20000,0x320000,0x710000].map(address=>({
    address,data:address===0x710000 ? resource : Buffer.alloc(32)}))];
  const block = 0x40000;
  for (const mode of ['matching','old','unsigned','wrong-mac','wrong-index','changed','partial','invalid-digest','other-table','pending']) {
    const reads=[];
    const installed=Buffer.from(part);
    if (mode==='other-table') installed[4095]=0;
    const io={identity:async()=>({family:'ESP32-S3',flashSize:32*1048576,mac}),
      read:async(at,size)=>{assert.equal(at,0x8000);assert.equal(size,4096);return installed;},
      digest:async(at,size)=>{
        if (at===0x8000) return md5(installed);
        const offset = at - 0x710000;
        assert.ok(offset >= 0 && offset + size <= resource.length);
        reads.push([offset,size]);
        if (mode==='invalid-digest') return '';
        if (mode==='changed' || (mode==='partial' && offset <= block && offset+size > block)) return '0'.repeat(32);
        return md5(resource.subarray(offset,offset+size));
      }};
    const journal={get:async()=> mode==='pending' ? {} : undefined,phase:async()=>'backed-up',finish:async()=>{}};
    const report=['old','partial','invalid-digest'].includes(mode) ? undefined : {mac:mode==='wrong-mac'?'11:22:33:44:55:66':mac,
      index:['wrong-index','changed'].includes(mode)?manifest:index,manifest};
    const prepare=()=>prepareFlash({device:'sdgoods',images,io,md5,journal,runningResources:report,
      targetResources:mode==='unsigned'?undefined:{manifest,index}});
    if (mode==='invalid-digest') { await assert.rejects(prepare,/摘要无效/); continue; }
    const plan=await prepare();
    const full = ['changed','other-table','pending'].includes(mode);
    assert.deepEqual(plan.images.slice(0,4).map(i=>i.address),[0,0xf000,0x20000,0x320000],mode);
    const writes = plan.images.slice(4).map(i=>[i.address,i.data.length]);
    if (mode==='partial') assert.deepEqual(writes,[[0x710000+block,block]]);
    else assert.deepEqual(writes,full ? [[0x710000,resource.length]] : [],mode);
    const expectedReads = [];
    if (!['matching','other-table','pending'].includes(mode)) {
      expectedReads.push([0,block]);
      if (mode!=='changed') expectedReads.push([0,resource.length]);
      if (full || mode==='partial') {
        for (let pos=block; pos<resource.length; pos+=block) {
          expectedReads.push([pos,Math.min(block,resource.length-pos)]);
        }
      }
    }
    assert.deepEqual(reads,expectedReads,mode);
  }
});
