'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {buildWeb} = require('../scripts/build-web');
const {webAssets} = require('../src/web-assets');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'flasher-assets-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('公开站入口各一个 JS 和 CSS，所有按需依赖都指向同一次构建', async t=>{
  const dir = tempDir(t);
  const files = await buildWeb(dir);
  const text = name=>Buffer.from(files.get(name)).toString();
  const find = prefix=>[...files.keys()].find(n=>n.startsWith(prefix+'.') && n.endsWith('.js'));
  for (const page of ['index.html','account.html']) {
    const html = fs.readFileSync(path.join(dir,'current',page),'utf8');
    const urls = [...html.matchAll(/(?:src|href)="\/bundles\/([^"]+)"/g)].map(m=>m[1]);
    assert.deepEqual(urls.map(n=>path.extname(n)),['.css','.js']);
    assert.ok(urls.every(n=>files.has(n)));
    assert.doesNotMatch(html, /(?:src|href)="\/assets\/.*?\.(?:m?js|css)/);
  }
  const home = text(find('home'));
  for (const entry of ['legacy-flash','flash','tools','save','simulator'])
    assert.ok(home.includes('import("/bundles/'+find(entry)+'")'),entry);
  assert.doesNotMatch(home,/ESP32-S3 stub|customElements\.define\("esp-web-install-button"|connectDevicePhotoRepair|stickmon-host/);
  assert.match(text(find('flash')),/sdgoods-volume\.[A-Z0-9]{8}\.wasm/);
  assert.match(text(find('save')),/\.DeviceBackupCore=/);
  assert.match(text(find('save')),/\.UsbPartitionTable=/);
  assert.match(text(find('save')),/\.SparkMD5=/);
  assert.match(text(find('legacy-flash')),/esp-web-install-button/);
  for (const name of files.keys()) {
    if (!/\.(css|js)$/.test(name)) continue;
    for (const [,file] of text(name).matchAll(/["'](?:\/bundles\/|\.\/)([\w.-]+\.(?:js|wasm|png|webp))["']/g))
      assert.ok(files.has(file),name+' -> '+file);
  }
  const again = await buildWeb(dir);
  assert.deepEqual([...again.keys()].sort(),[...files.keys()].sort());
  assert.equal(fs.existsSync(path.join(dir,'previous')),false);
});

test('全新部署可读取上一版静态包，同版重启不重复上传，不回退到同名新脚本', async t=>{
  const archives = [];
  const store = {
    async listWebBundles(){return archives.slice();},
    async putWebBundle(hash,bytes){archives.unshift({key:hash,hash,bytes});},
    async readWebBundle(key){return archives.find(item=>item.key===key).bytes;},
    async deleteWebBundle(key){archives.splice(archives.findIndex(item=>item.key===key),1);},
  };
  const name = version=>'flash.'+version.repeat(8)+'.js';
  async function deploy(version) {
    const dir = tempDir(t);
    const folder = path.join(dir,'current','assets');
    fs.mkdirSync(folder,{recursive:true});
    fs.writeFileSync(path.join(folder,name(version)),version);
    const serve = webAssets(dir,store);
    const get = async id=>{
      let result;
      const res = {
        set(header,value){assert.equal(header,'Cache-Control');assert.match(value,/31536000, immutable/);return this;},
        type(ext){assert.equal(ext,'.js');return this;},
        send(bytes){result=bytes.toString();},
      };
      await serve({params:{name:name(id)}},res,()=>{result='missing';});
      return result;
    };
    assert.equal(await get(version),version);
    assert.equal(await get('Z'),'missing');
    return get;
  }
  await deploy('A');
  assert.equal(await (await deploy('B'))('A'),'A');
  assert.equal(await (await deploy('B'))('A'),'A');
  const get = await deploy('C');
  assert.equal(archives.length,2);
  assert.equal(await get('B'),'B');
  assert.equal(await get('A'),'missing');
});
