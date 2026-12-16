// 固件文件跨版本按内容复用。固件清单始终从本次选中的版本读取。
const idleMs = 45000;
const cacheName = 'stickmon-debug-images-v1';
const cacheBudget = 64 * 1024 * 1024;
const memory = new Map();
let memoryBytes = 0;

// 仅主站同源下载路径携带邀请令牌。跳转到对象存储时由服务端重新生成地址。
export function packageFileUrl(name, manifestUrl) {
  const base = new URL(manifestUrl);
  const url = new URL(name,base);
  if (base.origin === globalThis.location?.origin && url.origin === base.origin &&
      /^\/files\/[^/]+\/manifest\.json$/.test(base.pathname)) {
    for (const key of ['token','private']) {
      if (base.searchParams.has(key)) url.searchParams.set(key,base.searchParams.get(key));
    }
  }
  return url;
}

export async function readDownload(url, onChunk) {
  const controller = new AbortController();
  let timer;
  function arm() {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new DOMException('连续 45 秒未收到数据','TimeoutError')), idleMs);
  }
  arm();
  let reader;
  try {
    const response = await fetch(url, {cache:'no-store',referrerPolicy:'no-referrer',signal:controller.signal});
    if (!response.ok) {
      if (url.origin === globalThis.location?.origin && /^\/files\/[^/]+\/manifest\.json$/.test(url.pathname)) {
        if (response.status === 404) throw Error('版本不可用或内测链接已失效，请刷新页面。');
        const info = await response.json().catch(()=>null);
        if (info?.error) throw Error(info.error);
      }
      throw Error(`HTTP ${response.status} · ${url.pathname.split('/').pop()}`);
    }
    reader = response.body?.getReader();
    if (!reader) throw Error('服务器没有返回文件内容。');
    while (true) {
      const {done,value} = await reader.read();
      if (done) return;
      if (value.length) {
        arm();
        onChunk(value);
      }
    }
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason;
    controller.abort();
    throw error;
  } finally {
    clearTimeout(timer);
    reader?.releaseLock();
  }
}

async function matches(bytes,file) {
  if (bytes.length !== file.size) return false;
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  return Array.from(hash,b=>b.toString(16).padStart(2,'0')).join('') === file.sha256;
}

function forgetMemory(key) {
  const bytes = memory.get(key);
  if (bytes) {
    memoryBytes -= bytes.length;
    memory.delete(key);
  }
}

async function remember(cache,key,bytes) {
  if (bytes.length > cacheBudget) return;
  if (cache) {
    try {
      // 大小编码在键尾，淘汰最早写入的文件无需读取固件内容。
      const keys = await cache.keys();
      let total = keys.reduce((n,k)=>n + Number(k.url.split('/').pop()),bytes.length);
      for (const old of keys) {
        if (total <= cacheBudget) break;
        if (await cache.delete(old)) total -= Number(old.url.split('/').pop());
      }
      await cache.put(key,new Response(bytes));
      return;
    } catch { /* 浏览器禁用持久缓存或空间不足时仍可在当前页面重试。 */ }
  }
  forgetMemory(key);
  while (memoryBytes + bytes.length > cacheBudget) forgetMemory(memory.keys().next().value);
  memory.set(key,bytes);
  memoryBytes += bytes.length;
}

export async function readImage(url,file,label,progress,log) {
  const event = {file:file.name,label,total:file.size};
  const key = new URL('/.stickmon-debug-images/'+file.sha256+'/'+file.size,url).href;
  let cache;
  const reuse = !url.searchParams.has('token') && !url.searchParams.has('private');
  let cached = reuse && memory.get(key);
  if (reuse && !cached) {
    try {
      cache = await globalThis.caches?.open(cacheName);
      const response = await cache?.match(key);
      if (response) cached = new Uint8Array(await response.arrayBuffer());
    } catch { /* 缓存不可读时改走网络。 */ }
  }
  if (cached) {
    progress({...event,stage:'verify',cached:true});
    if (await matches(cached,file)) {
      log(file.name+' 已复用本地缓存，SHA-256 校验通过');
      return cached;
    }
    forgetMemory(key);
    try { await cache?.delete(key); } catch { /* 下一次使用前仍会重新校验。 */ }
    log(file.name+' 缓存校验失败，重新下载');
  }

  const start = performance.now();
  const bytes = new Uint8Array(file.size);
  let loaded = 0, lastReported = -Infinity;
  const report = () => progress({...event,stage:'download',loaded});
  report();
  log('开始下载 '+file.name+' · '+file.size+' 字节');
  try {
    await readDownload(url,chunk=>{
      if (chunk.length > bytes.length - loaded) {
        progress({...event,stage:'verify'});
        throw Error(file.name+' 的文件大小超过清单。');
      }
      bytes.set(chunk,loaded);
      loaded += chunk.length;
      const now = performance.now();
      if (now-lastReported >= 100 || loaded === bytes.length) {
        report();
        lastReported = now;
      }
    });
    progress({...event,stage:'verify'});
    if (loaded !== file.size) throw Error(file.name+' 的文件大小与清单不符。');
    if (!await matches(bytes,file)) throw Error(file.name+' 未通过 SHA-256 校验。');
    log(file.name+' SHA-256 校验通过');
    if (reuse) await remember(cache,key,bytes);
    return bytes;
  } finally {
    log(file.name+' · 已接收 '+loaded+'/'+file.size+' 字节 · '+((performance.now()-start)/1000).toFixed(1)+' 秒');
  }
}
