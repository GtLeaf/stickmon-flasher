const test = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');

test('持续传输超过两分钟仍有效；空包和响应头不延长 45 秒无数据期限', async t => {
  const {readDownload} = await import('../public/flash-core/firmware-download.mjs');
  t.mock.timers.enable({apis:['setTimeout']});
  let stream, signal;
  t.mock.method(globalThis,'fetch',async(_url,options)=>{
    signal=options.signal;
    return new Response(new ReadableStream({start(controller){
      stream=controller;
      signal.addEventListener('abort',()=>controller.error(signal.reason));
    }}));
  });
  const tick = async ms => { t.mock.timers.tick(ms); await new Promise(resolve=>setImmediate(resolve)); };
  let count=0;
  const job=readDownload(new URL('https://site.test/app.bin'),chunk=>{count+=chunk.length;});
  await tick(0);
  for(let i=0;i<4;i++){
    await tick(40000);
    assert.equal(signal.aborted,false);
    stream.enqueue(Uint8Array.of(12));
    await tick(0);
  }
  assert.equal(count,4);
  stream.close();
  await job;
  await tick(50000);
  assert.equal(signal.aborted,false);
  const stalled=assert.rejects(readDownload(new URL('https://site.test/manifest.json'),()=>{}),{name:'TimeoutError'});
  await tick(44000);
  stream.enqueue(new Uint8Array());
  await tick(1000);
  assert.equal(signal.aborted,true);
  await stalled;
});

test('跨版本按 SHA-256 复用；缓存损坏后重下；失败的文件不入缓存',async t=>{
  const {readImage}=await import('../public/flash-core/firmware-download.mjs');
  const data=Uint8Array.of(1,2,3,4);
  const file={name:'resources.bin',size:4,sha256:createHash('sha256').update(data).digest('hex')};
  const storage=new Map();
  const cache={
    async keys(){return [...storage.keys()].map(url=>new Request(url));},
    async match(url){return storage.get(url)?.clone();},
    async put(url,response){storage.set(url,response);},
    async delete(key){return storage.delete(key.url || key);}
  };
  t.mock.method(globalThis,'fetch',async()=>new Response(data.slice()));
  Object.defineProperty(globalThis,'caches',{value:{open:async()=>cache},configurable:true});
  t.after(()=>delete globalThis.caches);
  const logs=[];
  const load=version=>readImage(new URL('https://site.test/'+version+'/resources.bin'),file,'资源包',()=>{},line=>logs.push(line));
  await load('v1');
  await load('v2');
  assert.equal(fetch.mock.callCount(),1);
  assert.equal(storage.size,1);
  const [key]=storage.keys();
  storage.set(key,new Response(Uint8Array.of(9,9,9,9)));
  await load('v2');
  assert.equal(fetch.mock.callCount(),2);
  storage.clear();
  data[0]=9;
  await assert.rejects(load('v3'),/SHA-256/);
  assert.equal(storage.size,0);
});

test('主站邀请只传给同源镜像及预检，私有版本永远不从旧缓存读取',async t=>{
  const {readImage,packageFileUrl}=await import('../public/flash-core/firmware-download.mjs');
  const origin='https://main.test';
  Object.defineProperty(globalThis,'location',{value:{origin},configurable:true});
  t.after(()=>delete globalThis.location);
  const manifest=origin+'/files/123/manifest.json?token=abc&ignore=1';
  const url=packageFileUrl('preflight.wasm',manifest);
  assert.equal(url.href,origin+'/files/123/preflight.wasm?token=abc');
  assert.equal(packageFileUrl('app.bin',manifest).search,'?token=abc');
  assert.equal(packageFileUrl('app.bin',manifest.replace('main','debug')).search,'');
  assert.equal(packageFileUrl('https://else.test/app.bin',manifest).search,'');
  const bytes=Buffer.from('private');
  const file={name:'preflight.wasm',size:bytes.length,sha256:require('node:crypto').createHash('sha256').update(bytes).digest('hex')};
  t.mock.method(globalThis,'fetch',async()=>new Response(bytes));
  const read=()=>readImage(url,file,'预检',()=>{},()=>{});
  await read();await read();
  assert.equal(fetch.mock.callCount(),2);
});
