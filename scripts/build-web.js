'use strict';
// 只构建公开站。开发服务器仍直接提供 public/，调试站和管理端保留原路径。
const esbuild = require('esbuild');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const source = path.join(root, 'public');
const pages = { home: 'index.html', account: 'account.html', battle: 'battle.html' };
const entries = {
  esptool: 'vendor/esptool-0.7.0.js', transport: 'flash-core/esp-transport.mjs',
  save: 'save.mjs',
  flash: 'main-flash.mjs', tools: 'tools.mjs',
  simulator: 'simulator.js', 'legacy-flash': 'vendor/esp-web-tools/install-button.js',
};

// 仅收录正背两张图都已提供的编号。图片仍走静态目录，不把整套立绘装入首页。
function battleSpriteIds(folder, extension = '.png') {
  const front = path.join(folder,'front');
  if (!fs.existsSync(front)) return [];
  return fs.readdirSync(front,{withFileTypes:true})
    .filter(file=>file.isFile() && /^[1-9]\d*\.(png|gif)$/.test(file.name) && path.extname(file.name) === extension
      && fs.statSync(path.join(folder,'back',file.name),{throwIfNoEntry:false})?.isFile())
    .map(file=>Number.parseInt(file.name,10)).sort((a,b)=>a-b);
}

async function buildWeb(out = path.join(root, 'dist')) {
  const folder = path.join(out, 'current');
  const assets = path.join(folder, 'assets');
  const bundles = new Map();
  const files = new Map();
  // 首页与账号页按头像编号选图，只请求当前头像。
  const avatars = {};
  for (const file of fs.readdirSync(path.join(source,'cabin'))) {
    const match = /^avatar-(\d+)\.png$/.exec(file);
    if (!match) continue;
    const bytes = fs.readFileSync(path.join(source,'cabin',file));
    const hash = createHash('sha256').update(bytes).digest('hex').slice(0,16);
    const name = 'avatar-'+match[1]+'.'+hash+'.png';
    files.set(name,bytes);
    avatars[match[1]] = '/bundles/'+name;
  }
  const plugin = {
    name: 'stickmon-browser',
    setup(build) {
      build.onResolve({filter:/^(\.|\/assets\/)/}, ({path: url, resolveDir}) => {
        const absolute = url.startsWith('/assets/');
        const file = absolute ? url.slice(8).split('?')[0] : path.relative(source,path.resolve(resolveDir,url));
        // 已独立打包的模块只引用同一个 URL。首页不拉取驱动，存档和诊断也不重复初始化。
        if (bundles.has(file)) return {path: bundles.get(file), external:true};
        if (absolute) return {path:path.join(source,file)};
      });
      // 这些文件同时兼容 Node 和浏览器。保留浏览器全局注册，不能走 CommonJS 分支。
      build.onLoad({filter:/\/(device-backup-(core|driver|zip)|usb-partition-table|photo-storage-repair|flasher-manifest|spark-md5-3\.0\.2)\.js$/}, async ({path: file}) => {
        const js = fs.readFileSync(file, 'utf8');
        const {code} = await esbuild.transform(js, {
          define: {module:'undefined',exports:'undefined',define:'undefined'}, minifySyntax:true,
        });
        return {contents:code+'\nexport {};'};
      });
      build.onLoad({filter:/\/sdgoods-volume\.mjs$/}, ({path: file}) => {
        const js = fs.readFileSync(file, 'utf8');
        const ref = "new URL('./sdgoods-volume.wasm',import.meta.url)";
        if (!js.includes(ref)) throw Error('请更新相册 WASM 打包路径');
        return {contents:"import wasm from './sdgoods-volume.wasm';\n"+js.replace(ref,'new URL(wasm,import.meta.url)')};
      });
    },
  };
  const options = {
    absWorkingDir:source, outdir:assets, platform:'browser', format:'esm', target:'es2022',
    bundle:true, minify:true, charset:'utf8', write:false, metafile:true, plugins:[plugin],
    entryNames:'[name].[hash]', assetNames:'[name].[hash]',
    define:{
      'import.meta.avatars':JSON.stringify(avatars),
      'import.meta.battleSprites':JSON.stringify(battleSpriteIds(path.join(source,'battle-sprites'))),
      'import.meta.battleGifs':JSON.stringify(battleSpriteIds(path.join(source,'battle-sprites'),'.gif')),
    },
    loader:{'.wasm':'file','.png':'file','.webp':'file'},
  };
  async function compile(input) {
    const result = await esbuild.build({...options,...input});
    for (const file of result.outputFiles) files.set(path.basename(file.path), file.contents);
    const outputs = Object.entries(result.metafile.outputs);
    for (const [name, info] of outputs) {
      if (info.entryPoint) bundles.set(info.entryPoint, '/bundles/'+path.basename(name));
    }
    return outputs;
  }
  // 按依赖顺序构建，避免自动拆出大量需要逐个请求的公共小文件。
  for (const [name,file] of Object.entries(entries)) {
    await compile({entryPoints:{[name]:file}});
    if (!bundles.has(file)) throw Error('缺少入口 '+file);
    if (name === 'save') {
      // 三个兼容 Node 的库在浏览器端通过全局对象提供 API，随 save 一次注册。
      for (const lib of ['device-backup-core.js','usb-partition-table.js','vendor/spark-md5-3.0.2.js'])
        bundles.set(lib,bundles.get(file));
    }
  }

  const html = {};
  for (const [key, file] of Object.entries(pages)) {
    let page = fs.readFileSync(path.join(source,file),'utf8');
    const styles = [...page.matchAll(/<link rel="stylesheet" href="([^"]+)"\s*>/g)];
    const script = key === 'home' ? /<script type="module">([\s\S]+?)<\/script>/ :
      /<script type="module" src="\/assets\/(?:account|battle)\.mjs[^"]*"><\/script>/;
    const match = page.match(script);
    if (!match || !styles.length) throw Error('缺少页面入口 '+file);
    const css = styles.map(m=>'@import "'+m[1]+'";').join('\n');
    const js = key === 'home' ? match[1] : `import './${key}.mjs';`;
    for (const [loader,contents] of [['css',css],['js',js]]) {
      const outputs = await compile({stdin:{contents,loader,resolveDir:source,sourcefile:'entry-'+key+'.'+loader}, entryNames:key+'.[hash]'});
      const url = '/bundles/'+path.basename(outputs.find(([,info])=>info.entryPoint)[0]);
      if (loader === 'css') {
        styles.forEach(([tag],i)=>{ page=page.replace(tag,i ? '' : '<link rel="stylesheet" href="'+url+'">'); });
      } else page=page.replace(script,'<script type="module" src="'+url+'"></script>');
    }
    html[file] = page;
  }

  // 全部编译完成再替换，同一版本重复构建时保留上一版。
  const same = Object.entries(html).every(([name,text]) => {
    const file = path.join(folder,name);
    return fs.existsSync(file) && fs.readFileSync(file,'utf8') === text;
  });
  if (!same && fs.existsSync(folder)) {
    const previous = path.join(out,'previous');
    fs.rmSync(previous,{recursive:true,force:true});
    fs.renameSync(folder,previous);
  }
  fs.mkdirSync(assets,{recursive:true});
  for (const [name,bytes] of files) fs.writeFileSync(path.join(assets,name),bytes);
  for (const [name,text] of Object.entries(html)) fs.writeFileSync(path.join(folder,name),text);
  return files;
}
module.exports = {buildWeb,battleSpriteIds};
if (require.main === module) buildWeb().then(files=>console.log('主站打包完成，共 '+files.size+' 个静态文件。'))
  .catch(error=>{ console.error(error); process.exitCode=1; });
