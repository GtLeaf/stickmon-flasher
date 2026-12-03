'use strict';

// 调试 ZIP 与网页采用相同的分区校验，覆盖数据保留、同一应用双槽及真实构建元数据格式。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { table, md5 } = require('./helpers/device-backup-fixtures');
const { parse } = require('../public/usb-partition-table');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

const v2Entries = parse(table(), 16, 0x8000, md5);
function manifest() {
  const parts = [
    ['boot.bin', 4096, ['@bootloader']], ['table.bin', 4096, ['@partitions']],
    ['app.bin', 65536, ['ota_0', 'ota_1']], ['resources.bin', 65536, ['resources']],
  ];
  return { schema: 1, flashMB: 16, bootloaderOffset: 0, partitionsOffset: 0x8000,
    files: parts.map(([name, size, targets]) => ({ name, size, targets, sha256: 'a'.repeat(64) })) };
}

test('从分区表解析两个 OTA 槽，不依赖文件名或固定数据地址', async () => {
  const { resolveParts } = await import('../public/debug-builds/package-v2.mjs');
  const bytes = table(v2Entries.map(entry => entry.label === 'resources' ? { ...entry, offset: 0x720000 } : entry));
  assert.deepEqual(resolveParts(manifest(), bytes, md5).map(({ file, address }) => [file, address]), [
    ['boot.bin', 0], ['table.bin', 0x8000], ['app.bin', 0x20000], ['app.bin', 0x320000], ['resources.bin', 0x720000],
  ]);
});

test('拒绝损坏、重叠、加密、超长和用户数据分区，保留 SDGOODS resmeta', async () => {
  const { resolveParts } = await import('../public/debug-builds/package-v2.mjs');
  const extra = { offset: 0xa20000, size: 0x10000, type: 1, label: 'resmeta', subtype: 2 };
  for (const [label, subtype] of [['userdata', 0x83], ['photos', 0x81], ['other_nvs', 2], ['brainfs', 0x81], ['nvs', 2]]) {
    const m = manifest();
    m.files[3].targets = [label];
    const bytes = table([...v2Entries, { ...extra, label, subtype }]);
    assert.throws(() => resolveParts(m, bytes, md5));
  }
  const m = manifest();
  m.files[3].targets = ['resmeta'];
  assert.equal(resolveParts(m, table([...v2Entries, extra]), md5).at(-1).address, extra.offset);
  for (const altered of [{ flags: 1 }, { offset: 0x620000 }, { size: 0x1000 }]) {
    assert.throws(() => resolveParts(m, table([...v2Entries, { ...extra, ...altered }]), md5));
  }
  const bytes = table([...v2Entries, extra]);
  bytes[20] ^= 1;
  assert.throws(() => resolveParts(m, bytes, md5), /MD5/);
});

test('下载前拒绝非法文件名、重复目标、损坏摘要和越界地址', async () => {
  const { validateManifest } = await import('../public/debug-builds/package-v2.mjs');
  for (const change of [
    m => { m.files[0].name = '../boot.bin'; }, m => { m.files[0].name = 'TABLE.bin'; },
    m => { m.files[2].targets = ['ota_0', 'ota_0']; }, m => { m.files[0].sha256 = 'a'; },
    m => { m.partitionsOffset = NaN; }, m => { m.files[0].size = 16 * 1048576 + 1; },
  ]) {
    const m = manifest();
    change(m);
    assert.throws(() => validateManifest(m));
  }
});

function image(project, flashMB) {
  const bytes = Buffer.alloc(4096);
  bytes[0] = 0xe9;
  bytes[3] = Math.log2(flashMB) << 4;
  bytes.writeUInt16LE(9, 12);
  bytes.writeUInt32LE(0xabcd5432, 32);
  bytes.write(project, 80);
  return bytes;
}

test('微雪 V2 导出 ZIP 保留相同字节，拒绝错误机型或分区偏移且保留旧 ZIP', async t => {
  const { packageBuild } = await import('../scripts/package-debug-build.mjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'debug-v2-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const files = {
    'bootloader.bin': image('', 16), 'partitions.bin': table(), 'boot_app0.bin': Buffer.alloc(8192, 255),
    'firmware.bin': image('stickmon_amoled_1_8_v2', 16), 'littlefs.bin': Buffer.alloc(8192, 42),
  };
  for (const [name, bytes] of Object.entries(files)) await fs.writeFile(path.join(dir, name), bytes);
  const zip = path.join(dir, 'v2.zip');
  await packageBuild('waveshare-v2', dir, zip);
  const original = await fs.readFile(zip);
  await packageBuild('waveshare-v2', dir, zip);
  assert.deepEqual(await fs.readFile(zip), original);
  const unpack = name => execFileSync('unzip', ['-p', zip, name]);
  const packaged = JSON.parse(unpack('manifest.json'));
  for (const file of packaged.files) {
    assert.equal(file.sha256, sha(files[file.name]));
    assert.deepEqual(unpack(file.name), Buffer.from(files[file.name]));
  }
  await fs.writeFile(path.join(dir, 'firmware.bin'), image('stickmon_amoled_1_8_v1', 16));
  await assert.rejects(packageBuild('waveshare-v2', dir, zip), /目标/);
  await fs.writeFile(path.join(dir, 'firmware.bin'), files['firmware.bin']);
  const args = { extra_esptool_args: { chip: 'esp32s3' }, flash_settings: { flash_size: '16MB' }, flash_files: {} };
  const records = [
    ['bootloader', '0x0', 'bootloader.bin'], ['partition-table', '0x8000', 'partitions.bin'],
    ['otadata', '0xf000', 'boot_app0.bin'], ['app', '0x20000', 'firmware.bin'], ['resources', '0x610000', 'littlefs.bin'],
  ];
  for (const [section, offset, file] of records) {
    args[section] = { offset, file, encrypted: 'false' };
    args.flash_files[offset] = file;
  }
  await fs.writeFile(path.join(dir, 'flasher_args.json'), JSON.stringify(args));
  await assert.rejects(packageBuild('waveshare-v2', dir, zip), /地址与原始分区表不符/);
  assert.deepEqual(await fs.readFile(zip), original);
});

test('SDGOODS 原生包保留双 OTA 槽与资源元数据，发现资源混包时拒绝导出', async t => {
  const { packageBuild } = await import('../scripts/package-debug-build.mjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'debug-sdgoods-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const entries = v2Entries.map(entry => entry.label === 'resources' ? { ...entry, subtype: 0x83, size: 0x900000 } : entry);
  entries.push({ type: 1, subtype: 0x83, label: 'userdata', offset: 0xf20000, size: 0xc0000 },
    { type: 1, subtype: 2, label: 'resmeta', offset: 0xfe0000, size: 0x10000 });
  const files = {
    'bootloader.bin': image('', 32), 'app.bin': image('stickmon_sdgoods', 32), 'partition-table.bin': table(entries),
    'otadata.bin': Buffer.alloc(0x2000), 'resources.bin': Buffer.alloc(0x900000, 31), 'resmeta.bin': Buffer.alloc(0x10000),
  };
  const release = {
    target: 'sdgoods', content_abi: 1, layout_id: 'sdgoods-16m-single-v1',
    app_size: files['app.bin'].length, resource_size: files['resources.bin'].length,
    app_sha256: sha(files['app.bin']), resource_sha256: sha(files['resources.bin']),
    bootloader_sha256: sha(files['bootloader.bin']), partition_table_sha256: sha(files['partition-table.bin']),
  };
  files['release.json'] = Buffer.from(JSON.stringify(release));
  files['envelope.json'] = Buffer.from(JSON.stringify({ development: true, payload: files['release.json'].toString('base64'), signature: '' }));
  const inventory = Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, sha(bytes)]));
  for (const [name, bytes] of Object.entries(files)) await fs.writeFile(path.join(dir, name), bytes);
  await fs.writeFile(path.join(dir, 'bundle.json'), JSON.stringify({ format: 1, files: inventory }));
  const zip = path.join(dir, 'sdgoods.zip');
  const parts = await packageBuild('sdgoods', dir, zip);
  assert.deepEqual(parts.map(({ address }) => address), [0, 0x8000, 0xf000, 0x20000, 0x320000, 0x620000, 0xfe0000]);
  const payload = JSON.parse(execFileSync('unzip', ['-p', zip, 'manifest.json']));
  assert.equal(payload.flashMB, 32);
  assert.deepEqual(payload.files.find(file => file.name === 'app.bin').targets, ['ota_0', 'ota_1']);
  await fs.writeFile(path.join(dir, 'resources.bin'), Buffer.from('changed'));
  await assert.rejects(packageBuild('sdgoods', dir, zip), /resources.bin 的 SHA256/);
});

test('专用存档包要求支持迁移的刷机工具，旧协议和错误目标不通过发布校验', async () => {
  const { resolveParts } = await import('../public/debug-builds/package-v2.mjs');
  const bytes = table(v2Entries.map(e => e.label === 'resources' ?
    {...e,offset:0x710000,size:0x8e0000}:e).concat([
    {label:'gamesave',type:1,subtype:2,offset:0x620000,size:0x20000},
    {label:'photos',type:1,subtype:0x81,offset:0x640000,size:0xd0000},
    {label:'coredump',type:1,subtype:3,offset:0xff0000,size:0x10000}
  ]));
  const old = manifest();
  assert.throws(() => resolveParts(old,bytes,md5),/迁移/);
  const guarded = {...old,schema:2,saveMigration:'v2-lite-1',saveSchema:12,saveVersion:13};
  assert.throws(() => resolveParts({...guarded,saveVersion:undefined},bytes,md5),/存档/);
  assert.doesNotThrow(() => resolveParts(guarded,bytes,md5));
  assert.throws(() => resolveParts(guarded,table(),md5),/迁移/);
});

test('v23 的缓存驱动即使取到线上最新的旧模块路径也拒绝受保护清单', async () => {
  const legacy = await import('../public/debug-builds/package.mjs');
  const guarded = {...manifest(),schema:2,saveMigration:'layout-check-1'};
  assert.throws(()=>legacy.validateManifest(guarded));
  assert.throws(()=>legacy.resolveParts(guarded,table(),md5));
});
