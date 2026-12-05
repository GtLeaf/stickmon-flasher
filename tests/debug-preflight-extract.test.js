'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { crc32 } = require('node:zlib');

const extractor = () => import('../public/debug-builds/preflight-extract.mjs');
const sector = 4096;

function checksum(data) {
  return crc32(data, 0xffffffff);
}

function nvsFixture({state, marker = true} = {}) {
  const page = Buffer.alloc(sector, 0xff);
  page.writeUInt32LE(0xfffffffe, 0);
  page.writeUInt32LE(0, 4);
  page[8] = 0xfe;
  page.writeUInt32LE(checksum(page.subarray(4, 28)), 28);
  let slot = 0;
  function add(ns, type, key, fields, data) {
    const span = 1 + Math.ceil((data?.length || 0) / 32);
    const offset = 64 + slot * 32;
    const header = page.subarray(offset, offset + 32);
    header.set([ns, type, span, type === 0x42 ? 0x80 : 0xff]);
    header.fill(0, 8, 24);
    header.write(key, 8, 'ascii');
    fields(header);
    if (data) {
      header.writeUInt16LE(data.length, 24);
      header.writeUInt32LE(checksum(data), 28);
      data.copy(page, offset + 32);
    }
    header.writeUInt32LE(checksum(Buffer.concat([header.subarray(0, 4), header.subarray(8)])), 4);
    for (let i = 0; i < span; i++, slot++) {
      page[32 + (slot >> 2)] &= ~(1 << ((slot % 4) * 2));
    }
  }
  add(0, 1, 'stickmon', e => e[24] = 3);
  if (marker) add(3, 0x41, 'save_archive', () => {}, Buffer.from('SRA1'));
  if (state) {
    add(3, 0x41, 'state', () => {}, state);
    return page;
  }
  add(3, 0x42, 'state_a', () => {}, Buffer.from('chunk'));
  add(3, 0x48, 'state_a', e => { e.writeUInt32LE(5, 24); e.set([1, 0x80], 28); });
  return page;
}

test('读取旧版与分块 NVS 存档，并排除无效页和数据校验失败', async () => {
  const { nvsGameBlobs } = await extractor();
  const raw = nvsFixture();
  assert.deepEqual(Array.from(nvsGameBlobs(raw), ([k, v]) => [k, Buffer.from(v).toString()]),
    [['save_archive', 'SRA1'], ['state_a', 'chunk']]);
  for (const offset of [28, 64 + 4, 64 + 4 * 32, 64 + 5 * 32 + 4]) {
    const damaged = Buffer.from(raw);
    damaged[offset] ^= 1;
    assert.throws(() => nvsGameBlobs(damaged));
  }
  const missing = Buffer.from(raw);
  missing[32] &= ~(2 << 6); // 删除第一个分块条目，索引仍在。
  assert.throws(() => nvsGameBlobs(missing));
  assert.equal(nvsGameBlobs(Buffer.alloc(sector, 0xff)).size, 0);
});

function photoFixture() {
  const volume = Buffer.alloc(9 * sector);
  volume[0] = 0xeb;
  volume.writeUInt16LE(sector, 11);
  volume[13] = 1;
  volume.writeUInt16LE(1, 14);
  volume[16] = 1;
  volume.writeUInt16LE(128, 17);
  volume.writeUInt16LE(9, 19);
  volume.writeUInt16LE(1, 22);
  volume.set([0x55, 0xaa], 510);
  volume.set([0xf8, 0xff, 0xff, 0xff, 0xff, 0xff], sector); // 簇 2 与 3 均为链尾
  function entry(index, name, flags, cluster, size) {
    volume.write(name, index, 'ascii');
    volume[index + 11] = flags;
    volume.writeUInt16LE(cluster, index + 26);
    volume.writeUInt32LE(size, index + 28);
  }
  entry(2 * sector, 'PHOTOS     ', 0x10, 2, 0);
  entry(3 * sector, 'SAVE-A  BIN', 0x20, 3, 4);
  entry(3 * sector + 32, 'SAVE-B  BIN', 0x20, 8, 4); // 簇 8 指向空闲簇，A 仍可读取。
  volume.write('SVC2', 4 * sector);
  // 已轮转两页，空闲页位于物理扇区 1。
  const rotated = Buffer.concat([volume.subarray(2 * sector), volume.subarray(0, 2 * sector)]);
  const state = Buffer.alloc(sector, 0xff);
  state.fill(0, 0, 64);
  state.writeUInt32LE(10, 4);
  state.writeUInt32LE(2, 8);
  state.writeUInt32LE(16, 16);
  state.writeUInt32LE(sector, 20);
  state.writeUInt32LE(2, 24);
  state.writeUInt32LE(checksum(state.subarray(0, 60)), 60);
  for (let j = 0; j < 4; j++) {
    const word = Buffer.alloc(4);
    word.writeUInt32LE(j);
    state.writeUInt32LE(checksum(word), 64 + 4 * j);
  }
  const config = Buffer.alloc(sector, 0xff);
  [0, 13 * sector, sector, sector, 16, 16, 2, 32].forEach((v, i) => config.writeUInt32LE(v, i * 4));
  config.writeUInt32LE(checksum(config.subarray(0, 32)), 32);
  return Buffer.concat([rotated.subarray(0, sector), Buffer.alloc(sector, 0xff),
    rotated.subarray(sector), state, state, config]);
}

test('还原磨损均衡物理顺序，并保留有一个可读副本的归档', async () => {
  const { fatArchives } = await extractor();
  const raw = photoFixture();
  assert.deepEqual(Array.from(fatArchives(raw), ([k, v]) => [k, Buffer.from(v).toString()]), [['save-a.bin', 'SVC2']]);
  raw[raw.length - 3 * sector + 64] ^= 1;
  assert.throws(() => fatArchives(raw));
  assert.equal(fatArchives(Buffer.alloc(13 * sector, 0xff)).size, 0);
});

test('两个状态副本相同但位置记录校验错误时拒绝迁移', async () => {
  const { fatArchives } = await extractor();
  const raw = photoFixture();
  raw[raw.length - 3 * sector + 64] ^= 1;
  raw[raw.length - 2 * sector + 64] ^= 1;
  assert.throws(() => fatArchives(raw));
});

test('发现 NVS 非法槽状态时拒绝迁移', async () => {
  const { nvsGameBlobs } = await extractor();
  const raw = nvsFixture();
  raw[33] = (raw[33] & ~(3 << 2)) | (1 << 2);
  assert.throws(() => nvsGameBlobs(raw));
});

test('已删除槽的损坏跨度不会隐藏后续已写入的存档', async () => {
  const { nvsGameBlobs } = await extractor();
  const raw = nvsFixture();
  // 前面插入一个已删除槽，其残留的跨度恰好覆盖整个命名空间。
  raw.copy(raw, 96, 64, sector - 32);
  raw.fill(0, 64, 96);
  raw[66] = 8;
  raw[32] = 0xa8;
  raw[33] = 0xea;
  assert.deepEqual([...nvsGameBlobs(raw).keys()], ['save_archive', 'state_a']);
});

test('旧版 NVS 页可读，未知格式的已写入页不能视为空存档', async () => {
  const { nvsGameBlobs } = await extractor();
  const raw = nvsFixture();
  const setVersion = version => {
    raw[8] = version;
    raw.writeUInt32LE(checksum(raw.subarray(4, 28)), 28);
  };
  setVersion(0xff);
  assert.equal(nvsGameBlobs(raw).size, 2);
  setVersion(0xfd);
  assert.throws(() => nvsGameBlobs(raw));
});

test('按 NVS 标记选择存档来源，独立报告旧相册状态', async t => {
  const { readFile } = require('node:fs/promises');
  const { validatePlayerSource } = await import('../public/debug-builds/preflight.mjs');
  const wasm = await readFile(require.resolve('../public/debug-builds/preflight.wasm'));
  t.mock.method(globalThis, 'fetch', async () => new Response(wasm));
  const state = await readFile(require.resolve('./fixtures/preflight/computer-expansion-raw12-wallpaper.bin'));
  const nvs = Buffer.alloc(0x6000, 0xff);
  const photos = Buffer.alloc(0xd0000, 0xff);
  nvs.set(nvsFixture({state, marker:false}));
  assert.equal((await validatePlayerSource(nvs, photos)).photoWarning, undefined);
  photos[0] = 0;
  assert.match((await validatePlayerSource(nvs, photos)).photoWarning, /旧相册/);

  nvs.set(nvsFixture({state:Buffer.from('bad'), marker:false}));
  await assert.rejects(validatePlayerSource(nvs, photos), /固件无法迁移/);
  nvs.set(nvsFixture({state, marker:true}));
  await assert.rejects(validatePlayerSource(nvs, photos), /磨损均衡/);
  photos.fill(0xff);
  await assert.rejects(validatePlayerSource(nvs, photos), /固件无法迁移/);
});

test('完整 NVS 没有可用页时停止', async () => {
  const { nvsGameBlobs } = await extractor();
  const page = nvsFixture();
  const raw = Buffer.concat(Array.from({length:6}, () => page));
  assert.throws(() => nvsGameBlobs(raw), /没有可用页/);
});

test('FAT 卷引导参数与簇范围按固件规则校验，忽略 WL 尾部填充', async () => {
  const { fatArchives } = await extractor();
  const raw = photoFixture();
  raw[raw.length - sector - 1] ^= 1;
  assert.equal(fatArchives(raw).size, 1);
  // 测试卷轮转了两页，跳过空闲扇区后，逻辑引导扇区在物理第 8 页。
  const boot = 8 * sector;
  assert.equal(raw[boot], 0xeb);
  for (const [offset, value] of [[0, 0], [17, 127], [19, 0], [19, 10]]) {
    const damaged = Buffer.from(raw);
    damaged[boot + offset] = value;
    assert.throws(() => fatArchives(damaged), /FAT12/);
  }
});
