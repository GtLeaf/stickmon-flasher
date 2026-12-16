'use strict';
// 主站只负责受控分发。地址、机型布局和镜像边界复用刷机页的校验器。
const path = require('node:path');
const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { crc32 } = require('node:zlib');
const { promisify } = require('node:util');
const exec = promisify(require('node:child_process').execFile);
const yauzl = require('yauzl');
const { supportsCombo } = require('../public/device-backup-core');

const MB = 1024 * 1024;
const sizes = { 'waveshare-v2': 16, sdgoods: 32 };
const keys = { '@bootloader':'bootloader', '@partitions':'partitions', otadata:'boot_app0',
  ota_0:'firmware', resources:'littlefs', resmeta:'resmeta' };
const hash = (bytes, algorithm='sha256') => createHash(algorithm).update(bytes).digest('hex');
const md5 = bytes => hash(bytes, 'md5');

function usbDevice(game, device) {
  if (game?.slug !== 'stickmon' || !device) return;
  if (supportsCombo({game,device}, process.env.OTA_DEVICE_SLUG)) return 'waveshare-v2';
  if (['sdgoods', 'sdgoods-esp32s3', process.env.SDGOODS_DEVICE_SLUG].filter(Boolean).includes(device.slug)) return 'sdgoods';
}

function checkDevice(target, device) {
  if (!target || !sizes[target] || device?.chipFamily !== 'ESP32-S3' || device.flashMb !== sizes[target]) {
    throw Error('请核对设备配置，微雪 V2 需要 ESP32-S3、16 MB，谷仓需要 ESP32-S3、32 MB。');
  }
}

// 不将 ZIP 路径用于落盘。拒绝子目录、重复项、额外资源及超出容量的解压数据。
async function unpack(filename) {
  const zip = await yauzl.openPromise(filename, {strictFileNames:true});
  const data = new Map();
  try {
    if (zip.entryCount > 8) throw Error('ZIP 文件数量超限。');
    let total = 0;
    for await (const entry of zip.eachEntry()) {
      const {fileName:name,uncompressedSize:size} = entry;
      const limit = name === 'manifest.json' ? 32768 : name === 'preflight.wasm' ? 2*MB : 26*MB;
      total += size;
      if (!/^(manifest\.json|preflight\.wasm|[A-Za-z0-9][A-Za-z0-9_.-]{0,123}\.bin)$/.test(name) ||
          data.has(name) || entry.isEncrypted() || size < 1 || size > limit || total > 34*MB) {
        throw Error('ZIP 文件名、大小或压缩方式不符合固件包要求。');
      }
      const bytes = Buffer.alloc(size);
      let pos = 0;
      for await (const chunk of await zip.openReadStreamPromise(entry)) {
        bytes.set(chunk,pos);
        pos += chunk.length;
      }
      if (pos !== size || crc32(bytes) !== entry.crc32) throw Error('ZIP 文件损坏。');
      data.set(name,bytes);
    }
    return data;
  } finally { zip.close(); }
}

async function validatePlan(manifest, table, target) {
  const {resolveParts} = await import('../public/flash-core/package-v2.mjs');
  const {recognizeLayout} = await import('../public/flash-core/save-core.mjs');
  const {checkImageSizes} = await import('../public/flash-core/migration.mjs');
  const parts = resolveParts(manifest, table, md5);
  const layout = recognizeLayout(table, md5);
  const allowed = target === 'sdgoods' ? ['sdAligned','sd16','sd32'] : ['old','new','claw'];
  if (!allowed.includes(layout) || manifest.flashMB !== sizes[target] ||
      manifest.bootloaderOffset !== 0 || manifest.partitionsOffset !== 0x8000) {
    throw Error('固件分区表与目标设备不符或布局无法识别。');
  }
  if (['new','sdAligned'].includes(layout) && !manifest.preflight) {
    throw Error('新分区需要同一次构建的存档预检程序，请上传完整 ZIP。');
  }
  const lengths = new Map(manifest.files.map(f => [f.name, f.size]));
  checkImageSizes(parts.map(p => ({address:p.address, size:lengths.get(p.file)})),layout);
  if (manifest.resourceEnvelope !== undefined) {
    const {signedResourceIdentity} = await import('../public/flash-core/sdgoods-resources.mjs');
    if (!await signedResourceIdentity(manifest)) throw Error('谷仓资源签名与固件不一致。');
  }
  return parts;
}

async function unpackUsbPackage(filename, dir, target) {
  const data = await unpack(filename);
  const {validateManifest} = await import('../public/flash-core/package-v2.mjs');
  const {checkImage} = await import('../scripts/package-debug-build.mjs');
  if (!data.has('manifest.json')) throw Error('ZIP 缺少 manifest.json。');
  const raw = validateManifest(JSON.parse(data.get('manifest.json').toString('utf8')));
  // 只保存刷机协议字段，文件地址由本站在访问时生成。
  const {flashMB,bootloaderOffset,partitionsOffset,saveSchema,saveVersion} = raw;
  const manifest = {schema:2, flashMB, bootloaderOffset, partitionsOffset,
    saveMigration:raw.saveMigration || 'layout-check-1',
    files:raw.files.map(({name,size,sha256,targets})=>({name,size,sha256,targets}))};
  if (manifest.saveMigration !== 'layout-check-1' && !raw.preflight) {
    throw Error('新分区需要同一次构建的存档预检程序，请上传完整 ZIP。');
  }
  if (raw.preflight) {
    const {name,size,sha256} = raw.preflight;
    Object.assign(manifest,{saveSchema,saveVersion,preflight:{name,size,sha256,saveSchema,saveVersion}});
  }
  if (raw.resourceEnvelope) {
    const {payload,signature,development} = raw.resourceEnvelope;
    manifest.resourceEnvelope = {payload,signature,development};
  }
  const records = [...manifest.files];
  if (manifest.preflight) records.push(manifest.preflight);
  if (data.size !== records.length + 1) throw Error('ZIP 内容与清单不一致。');
  const entries = [];
  for (const record of records) {
    const {name,size,sha256,targets} = record;
    const bytes = data.get(name);
    if (bytes?.length !== size || hash(bytes) !== sha256) throw Error(name+' 大小或 SHA256 不符。');
    const key = targets ? keys[targets[0]] : 'preflight';
    const expected = key === 'firmware' && target === 'sdgoods' ? 'ota_0,ota_1' : targets?.[0];
    if (!key || targets?.join(',') !== expected) throw Error('不支持的固件写入目标。');
    if (key === 'bootloader') checkImage(bytes,null,flashMB);
    if (key === 'firmware') checkImage(bytes,target === 'sdgoods' ? 'stickmon_sdgoods' : 'stickmon_amoled_1_8_v2',flashMB);
    entries.push({key,file:name,size,sha256});
  }
  const table = entries.find(e=>e.key==='partitions');
  const parts = await validatePlan(manifest,data.get(table.file),target);
  table.usbManifest = manifest;
  for (const item of entries) {
    item.offset = parts.find(p=>p.file === item.file)?.address ?? null;
    await fs.writeFile(path.join(dir,item.file),data.get(item.file),{flag:'wx'});
  }
  if (manifest.preflight) {
    // 预检只看到空的内存文件系统，独立进程限时运行，不占用服务器事件循环。
    try {
      await exec(process.execPath,['--max-old-space-size=64','--wasm-max-mem-pages=1024',
        path.resolve(__dirname,'../scripts/check-preflight.mjs'),path.join(dir,'preflight.wasm'),
        String(saveSchema),String(saveVersion)],{timeout:5000,killSignal:'SIGKILL',env:{}});
    } catch { throw Error('存档预检程序无效或与目标固件的存档版本不一致。'); }
  }
  return entries;
}

async function usbManifest(files, table, target) {
  const stored = files.find(f=>f.key==='partitions')?.usbManifest;
  // 旧微雪五件套仅适配可识别的原始布局。缺表、缺文件和非迁移包均不能写入新布局。
  if (!stored && target !== 'waveshare-v2') throw Error('请上传对应设备的完整 USB 固件包。');
  const manifest = stored || {schema:2,saveMigration:'layout-check-1',flashMB:16,
    bootloaderOffset:0,partitionsOffset:0x8000,files:files.map(f=>({
      name:f.file,size:f.size,sha256:f.sha256,targets:[Object.keys(keys).find(k=>keys[k]===f.key)]}))};
  await validatePlan(manifest,table,target);
  const records = [...manifest.files];
  if (manifest.preflight) records.push(manifest.preflight);
  if (records.length !== files.length || records.some(r=>!files.some(f=>
      f.file===r.name && f.size===r.size && f.sha256===r.sha256))) throw Error('固件文件与上传清单不一致。');
  return manifest;
}

module.exports = {usbDevice,checkDevice,unpackUsbPackage,usbManifest};
