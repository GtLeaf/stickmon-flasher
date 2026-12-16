// 将一次构建导出为单设备 USB 调试 ZIP。压缩前校验原始产物、分区表与写入计划。
import { createHash } from 'node:crypto';
import { chmod, utimes, mkdtemp, readFile, rename, rm, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import usb from '../public/usb-partition-table.js';
import { resolveParts } from '../public/flash-core/package-v2.mjs';
import { signedResourceIdentity } from '../public/flash-core/sdgoods-resources.mjs';
import { validateRecords } from '../public/flash-core/preflight-firmware.mjs';

const hash = (algorithm, bytes) => createHash(algorithm).update(bytes).digest('hex');
const sha = bytes => hash('sha256', bytes);
const md5 = bytes => hash('md5', bytes);

async function json(dir, name) {
  return JSON.parse(await readFile(path.join(dir, name), 'utf8'));
}

export function checkImage(bytes, project, flashMB) {
  // ESP32-S3 的镜像头含芯片号和容量，app_desc 的 project_name 位于偏移 80。
  if (bytes.length < 112 || bytes[0] !== 0xe9 || bytes.readUInt16LE(12) !== 9 ||
      2 ** (bytes[3] >> 4) !== flashMB) throw Error('镜像的 ESP32-S3 头或 Flash 容量不符');
  if (project && (bytes.readUInt32LE(32) !== 0xabcd5432 ||
      bytes.toString('ascii', 80, 112).split('\0')[0] !== project)) {
    throw Error(`应用程序的目标与 ${project} 不符`);
  }
}

function v2Plan(names) {
  return [
    [names.bootloader, ['@bootloader']], [names.partitions, ['@partitions']],
    [names.otadata, ['otadata']], [names.app, ['ota_0']], [names.resources, ['resources']],
  ];
}

async function waveshare(dir) {
  let args;
  try { args = await json(dir, 'flasher_args.json'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!args) {
    // StickMon tools/package_amoled_v2_release.py 的五文件导出，应用描述校验硬件目标。
    return { flashMB: 16, bootloaderOffset: 0, partitionsOffset: 0x8000, project: 'stickmon_amoled_1_8_v2',
      plan: v2Plan({ bootloader: 'bootloader.bin', partitions: 'partitions.bin', otadata: 'boot_app0.bin',
        app: 'firmware.bin', resources: 'littlefs.bin' }) };
  }
  if (args.extra_esptool_args?.chip !== 'esp32s3' || args.flash_settings?.flash_size !== '16MB') {
    throw Error('需要微雪 V2 16MB ESP32-S3 构建');
  }
  const sections = { bootloader: 'bootloader', partitions: 'partition-table', app: 'app', otadata: 'otadata', resources: 'resources' };
  const names = {};
  const addresses = new Map();
  for (const [key, section] of Object.entries(sections)) {
    const part = args[section];
    if (!part || typeof part.file !== 'string' ||
        !part.file.split('/').every(segment => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(segment)) ||
        !/^0x[0-9a-f]+$/i.test(part.offset) || ![false, 'false'].includes(part.encrypted) ||
        args.flash_files?.[part.offset] !== part.file || addresses.has(part.file)) {
      throw Error(`flasher_args.json 的 ${section} 记录无效`);
    }
    names[key] = part.file;
    addresses.set(part.file, Number(part.offset));
  }
  if (Object.keys(args.flash_files).length !== addresses.size) throw Error('构建包含未识别的烧录文件');
  return { flashMB: 16, project: 'stickmon_amoled_1_8_v2',
    bootloaderOffset: addresses.get(names.bootloader), partitionsOffset: addresses.get(names.partitions),
    plan: v2Plan(names), addresses };
}

async function sdgoods(dir) {
  const [release, bundle] = await Promise.all([json(dir, 'release.json'), json(dir, 'bundle.json')]);
  const bankSizes = new Map([['sdgoods-16m-single-v1', 0x900000], ['sdgoods-32m-single-v1', 0x1800000], ['sdgoods-32m-lite-v1', 0x18e0000]]);
  if (bundle.format !== 1 || release.target !== 'sdgoods' || release.content_abi !== 1 ||
      bankSizes.get(release.layout_id) !== release.resource_size || !bankSizes.has(release.layout_id)) {
    throw Error('SDGOODS release.json 或 bundle.json 与支持的布局不符');
  }
  const plan = [
    ['bootloader.bin', ['@bootloader']], ['partition-table.bin', ['@partitions']], ['otadata.bin', ['otadata']],
    ['app.bin', ['ota_0', 'ota_1']], ['resources.bin', ['resources']],
  ];
  const aligned = release.layout_id === 'sdgoods-32m-lite-v1';
  if (!aligned) plan.push(['resmeta.bin',['resmeta']]);
  const sidecars = ['release.json', 'envelope.json'];
  const expected = [...plan.map(([name]) => name), ...sidecars];
  if (Object.keys(bundle.files || {}).length !== expected.length ||
      !expected.every(name => typeof bundle.files[name] === 'string')) throw Error('SDGOODS 文件清单不完整');
  for (const name of sidecars) {
    if (sha(await readFile(path.join(dir, name))) !== bundle.files[name]) throw Error(`${name} 的 SHA256 不符`);
  }
  for (const [file, field] of [['app.bin', 'app_sha256'], ['bootloader.bin', 'bootloader_sha256'],
    ['partition-table.bin', 'partition_table_sha256'], ['resources.bin', 'resource_sha256']]) {
    if (release[field] !== bundle.files[file]) throw Error(`SDGOODS release.json 的 ${field} 不符`);
  }
  const envelope = await json(dir, 'envelope.json');
  const proof = aligned && release.resource_manifest_sha256 && envelope.signature && !envelope.development;
  return { resourceEnvelope: proof ? envelope : undefined, flashMB: 32, project: 'stickmon_sdgoods', bootloaderOffset: 0, partitionsOffset: 0x8000, plan,
    migration: aligned ? {schema:2,saveMigration:'sdgoods-lite-1',saveSchema:release.save_schema,saveVersion:release.save_version} : {},
    hashes: bundle.files, sizes: { 'app.bin': release.app_size, 'resources.bin': release.resource_size,
      'otadata.bin': 0x2000, 'resmeta.bin': 0x10000 } };
}

export async function packageBuild(target, source, destination, firmwareSource = process.env.STICKMON_FIRMWARE_SOURCE) {
  if (!['sdgoods', 'waveshare-v2'].includes(target)) throw Error('目标必须为 waveshare-v2 或 sdgoods');
  if (path.extname(destination) !== '.zip') throw Error('输出文件须为 .zip');
  const dir = path.resolve(source);
  const spec = await (target === 'sdgoods' ? sdgoods(dir) : waveshare(dir));
  const { flashMB, bootloaderOffset, partitionsOffset } = spec;
  const manifest = { schema: 1, flashMB, bootloaderOffset, partitionsOffset, files: [], ...spec.migration };
  const images = new Map();
  let table;
  for (const [relative, targets] of spec.plan) {
    const name = path.basename(relative);
    const bytes = await readFile(path.join(dir, relative));
    const sha256 = sha(bytes);
    if (spec.hashes && sha256 !== spec.hashes[name]) throw Error(`${name} 的 SHA256 不符`);
    if (spec.sizes && name in spec.sizes && bytes.length !== spec.sizes[name]) throw Error(`${name} 的长度不符`);
    if (targets.includes('@partitions')) table = bytes;
    if (targets.includes('@bootloader')) checkImage(bytes, null, flashMB);
    if (targets.includes('ota_0')) checkImage(bytes, spec.project, flashMB);
    manifest.files.push({ name, size: bytes.length, sha256, targets });
    images.set(name, bytes);
  }
  if (target === 'waveshare-v2' && usb.parse(table, flashMB, partitionsOffset, md5).some(p => p.label === 'gamesave')) {
    let metadata;
    try { metadata = await json(dir, 'ota-generated/ota-build.json'); }
    catch (error) {
      if (error.code === 'ENOENT') throw Error('新版 Lite 包需要构建时的 ota-generated/ota-build.json，请选择完整的 ESP-IDF 构建目录。');
      throw error;
    }
    if (metadata.layout !== 'waveshare-v2-16m-lite-v2' || metadata.target !== 'waveshare-amoled-1.8-v2' ||
        metadata.flavor !== 'lite') {
      throw Error('构建目录中的存档迁移元数据与固件不符');
    }
    manifest.saveSchema = metadata.saveSchema;
    manifest.saveVersion = metadata.saveVersion;
    manifest.schema = 2;
    manifest.saveMigration = 'v2-lite-1';
  }
  if (spec.resourceEnvelope) {
    manifest.resourceEnvelope = spec.resourceEnvelope;
    if (!await signedResourceIdentity(manifest)) throw Error('谷仓签名资源摘要与目标镜像不符。');
  }
  const parts = resolveParts(manifest, table, md5);
  if (spec.addresses) {
    for (const [file, address] of spec.addresses) {
      if (!parts.some(part => part.file === path.basename(file) && part.address === address)) {
        throw Error(`${file} 的 flasher_args.json 地址与原始分区表不符`);
      }
    }
  }
  // 同目录原子替换。失败时保留之前的 ZIP；只归档刚才通过 SHA 校验的内存副本。
  const output = path.resolve(destination);
  const parent = path.dirname(output);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(path.join(parent, '.debug-build-'));
  try {
    if (manifest.saveSchema !== undefined) {
      // 原生发布目录有时在仓库外；此时由调用者传入构建固件时的源码。
      const root = firmwareSource || execFileSync('git',['-C',dir,'rev-parse','--show-toplevel'],{encoding:'utf8'}).trim();
      const name = 'preflight.wasm';
      const file = path.join(staging,name);
      execFileSync('bash',[fileURLToPath(new URL('./build-preflight.sh',import.meta.url)),root,file],{stdio:'inherit'});
      const bytes = await readFile(file);
      const {saveSchema,saveVersion} = manifest;
      await validateRecords(await WebAssembly.compile(bytes),new Map(),new Map(),saveSchema,saveVersion);
      manifest.preflight = {name,size:bytes.length,sha256:sha(bytes),saveSchema,saveVersion};
      images.set(name,bytes);
    }
    const archive = path.join(staging, 'package.zip');
    await writeFile(path.join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    for (const [name, bytes] of images) await writeFile(path.join(staging, name), bytes);
    // ZIP 的中央目录带本地时间和权限，固定两者可让同一次构建重试得到相同摘要。
    const names = ['manifest.json', ...images.keys()];
    const epoch = new Date('1980-01-02T00:00:00Z');
    for (const name of names) {
      const file = path.join(staging, name);
      await chmod(file, 0o644);
      await utimes(file, epoch, epoch);
    }
    execFileSync('zip', ['-q', '-X', archive, ...names], {
      cwd: staging, env: { ...process.env, TZ: 'UTC', ZIPOPT: '' },
    });
    await rename(archive, output);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return parts;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.argv.length !== 5) throw Error('用法：node scripts/package-debug-build.mjs <waveshare-v2|sdgoods> <构建或原生发布目录> <输出.zip>');
    const [target, source, destination] = process.argv.slice(2);
    const parts = await packageBuild(target, source, destination);
    console.log(destination);
    for (const { file, address } of parts) console.log(`  0x${address.toString(16)}  ${file}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
