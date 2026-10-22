'use strict';
// 将固定版本官方发行包托管在本站，运行时不从第三方加载备份代码。
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const dest = path.join(root, 'public/vendor');
fs.mkdirSync(dest, {recursive:true});
for (const [pkg,version,source,target] of [
  ['esptool-js','0.7.0','bundle.js','esptool-0.7.0.js'],
  ['spark-md5','3.0.2','spark-md5.min.js','spark-md5-3.0.2.js'],
]) {
  const folder = path.join(root, 'node_modules', pkg);
  if (JSON.parse(fs.readFileSync(path.join(folder,'package.json'))).version !== version) throw new Error('依赖版本不匹配：' + pkg);
  fs.copyFileSync(path.join(folder,source),path.join(dest,target));
  fs.copyFileSync(path.join(folder,'LICENSE'),path.join(dest,pkg+'-LICENSE.txt'));
}
console.log('已同步固定版本备份依赖及许可');
