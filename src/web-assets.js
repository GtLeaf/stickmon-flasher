'use strict';
// 只归档公开的带哈希资源，不含 HTML、配置、固件文件和用户数据。
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const {gzipSync,gunzipSync} = require('node:zlib');

const filename = /^[\w.-]+\.(?:[A-Z0-9]{8}|[a-f0-9]{16})\.(js|css|png|webp|wasm)$/;
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function assets(folder) {
  const files = new Map();
  for (const name of fs.readdirSync(folder).sort()) {
    if (!filename.test(name)) throw Error('异常的静态资源名 '+name);
    files.set(name,fs.readFileSync(path.join(folder,name)));
  }
  return files;
}

// Coze 重新部署时可能换成空目录。只在服务启动时同步一次，访问页面不请求对象存储。
async function syncBundles(current, store) {
  const body = gzipSync(JSON.stringify(Array.from(current,([name,data])=>[name,data.toString('base64')])));
  const hash = digest(body);
  const archives = await store.listWebBundles();
  const previous = archives.find(item=>item.hash !== hash);
  if (archives[0]?.hash !== hash) {
    await store.putWebBundle(hash,body);
    // 上传成功之后，才淘汰旧的本站静态包。并发启动时不删除本次列表之外的文件。
    for (const item of archives) {
      if (item !== previous) await store.deleteWebBundle(item.key);
    }
  }
  if (!previous) return new Map();
  const bytes = await store.readWebBundle(previous.key);
  if (digest(bytes) !== previous.hash) throw Error('上版静态资源包校验失败');
  const entries = JSON.parse(gunzipSync(bytes,{maxOutputLength:8*1024*1024}));
  return new Map(entries.filter(([name])=>filename.test(name)).map(([name,data])=>[name,Buffer.from(data,'base64')]));
}

function webAssets(dist, store) {
  const current = assets(path.join(dist,'current','assets'));
  const old = path.join(dist,'previous','assets');
  const local = fs.existsSync(old) ? assets(old) : new Map();
  // 上一版不可用时，也不阻塞当前版本的首屏和刷机。
  const previous = store ? syncBundles(current,store).catch(err=>{
    console.warn('[assets] 上版资源同步失败:',err.message);
    return local;
  }) : Promise.resolve(local);

  return async (req,res,next) => {
    const name = req.params.name;
    if (!filename.test(name)) return next();
    const bytes = current.get(name) || (await previous).get(name);
    if (!bytes) return next();
    res.set('Cache-Control','public, max-age=31536000, immutable').type(path.extname(name)).send(bytes);
  };
}
module.exports = {webAssets};
