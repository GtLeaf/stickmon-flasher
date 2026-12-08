// 使用固件仓库的合成测试存档，不读取玩家备份。
'use strict';
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const path = require('node:path');

let run;
before(async () => {
  const { validateRecords } = await import('../public/debug-builds/preflight-firmware.mjs');
  const bytes = await readFile(path.join(__dirname, '../public/debug-builds/preflight.wasm'));
  const module = await WebAssembly.compile(bytes);
  run = (blobs, archives = {}, schema = 12, stateVersion = 13) =>
    validateRecords(module, new Map(Object.entries(blobs)), new Map(Object.entries(archives)), schema, stateVersion);
});

function fixture(name) {
  return readFile(path.join(__dirname, 'fixtures/preflight', 'computer-expansion-' + name + '.bin'));
}

function envelope(schema) {
  const bytes = Buffer.alloc(16);
  bytes.write('SVC2');
  bytes.writeUInt16LE(schema, 4);
  let crc = 0xffff;
  for (const value of bytes) {
    crc ^= value;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xa001 : 0);
  }
  bytes.writeUInt16LE(crc, 14);
  return bytes;
}

test('旧版原始 NVS 存档可完成固件首次启动迁移', async () => {
  await run({ state: await fixture('raw12-wallpaper') });
});

test('已启用扩容时可从第二份档案迁移，缺档即使有 NVS 副本也拒绝', async () => {
  const valid = await fixture('schema11-feature');
  const blobs = { save_archive: Buffer.from('SRA1'), state: valid };
  await run(blobs, { 'save-a.bin': Buffer.from('bad'), 'save-b.bin': valid });
  await assert.rejects(run(blobs), /无法迁移/);
});

test('CRC 正确但没有游戏内容的封包和损坏的旧记录无法迁移', async () => {
  await assert.rejects(run({ state_a: envelope(12) }), /无法迁移/);
  await assert.rejects(run({ state: Buffer.from('MSV1') }), /无法迁移/);
});

test('遇到未来存档或不兼容的目标版本时停止', async () => {
  const valid = await fixture('schema11-feature');
  await assert.rejects(run({ state_a: valid, state_b: envelope(13) }), /无法迁移/);
  await assert.rejects(run({}, {}, 11, 13), /版本/);
});

test('新玩家不需要已有游戏档案，损坏的照片记录会阻止迁移', async () => {
  await run({});
  await assert.rejects(run({ room_photo: Buffer.alloc(17) }), /无法迁移/);
});

test('分区不足时停止；完整空白分区只获取同源预检程序', async t => {
  const { validatePlayerSource, loadPackagePreflight } = await import('../public/debug-builds/preflight.mjs');
  const wasmBytes = await readFile(path.join(__dirname, '../public/debug-builds/preflight.wasm'));
  const nvs = new Uint8Array(0x6000).fill(255);
  const photos = new Uint8Array(0xd0000).fill(255);
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url.pathname, '/packages/chansey/sdgoods/preflight.wasm');
    assert.equal(init?.body, undefined);
    return new Response(wasmBytes);
  });
  await assert.rejects(validatePlayerSource(nvs.subarray(4096), photos), /长度/);
  await assert.rejects(validatePlayerSource(nvs, photos.subarray(4096)), /长度/);
  assert.equal(fetch.mock.callCount(), 0);
  const sha256 = require('node:crypto').createHash('sha256').update(wasmBytes).digest('hex');
  const manifest = {preflight:{name:'preflight.wasm',size:wasmBytes.length,sha256}};
  const url = 'https://example.test/packages/chansey/sdgoods/manifest.json';
  const load = () => loadPackagePreflight(manifest,url,()=>{},()=>{});
  await validatePlayerSource(nvs, photos,12,13,'stickmon',load);
  await assert.rejects(validatePlayerSource(nvs, photos,13,14,'sg_stickmon',load),/版本不一致/);
  await assert.rejects(loadPackagePreflight({},url,()=>{},()=>{}),/缺少配套/);
  assert.equal(fetch.mock.callCount(), 1);
  await assert.rejects(loadPackagePreflight({preflight:{...manifest.preflight,sha256:'0'.repeat(64)}},
    url,()=>{},()=>{}),/SHA-256/);
});
