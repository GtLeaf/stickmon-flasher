'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const C = require('../public/device-backup-core');
const F = require('./helpers/device-backup-fixtures');
const {captureZip} = require('../public/device-backup-zip');

function liteDevice() {
  const device = F.device();
  const photos = {label: 'photos', type: 1, subtype: 0x81, offset: 0xe00000, size: 0x90000};
  device.table = F.table([...C.parsePartitions(device.table, F.md5), photos]);
  const image = new Uint8Array(photos.size).fill(0xff);
  image.set([0, 0xaa, 0x55, 0x53, 0x56, 0x43, 0x32]);
  image[image.length - 1] = 0x7e;
  const read = device.read.bind(device);
  device.read = async (offset, size, progress) => {
    if (offset !== photos.offset) return read(offset, size, progress);
    assert.equal(size, photos.size);
    device.reads.push({offset, size});
    progress?.(100);
    return image.slice();
  };
  return {device, photos, image};
}

test('联合导出提供可解压的原格式 NVS 备份和逐字节相同的 photos 镜像', async t => {
  const {device, photos, image} = liteDevice();
  const progress = [];
  const {createdAt, bytes} = await captureZip(device, F.md5, (...event) => progress.push(event));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stickmon-backup-zip-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const archive = path.join(dir, 'backup.zip');
  fs.writeFileSync(archive, bytes);
  execFileSync('unzip', ['-tq', archive]);
  assert.deepEqual(execFileSync('unzip', ['-Z1', archive], {encoding: 'utf8'}).trim().split('\n'),
    ['device.stickmon-backup', 'photos.bin']);
  const decode = await C.decode(execFileSync('unzip', ['-p', archive, 'device.stickmon-backup'], {encoding: 'utf8'}), F.md5);
  assert.equal(decode.file.createdAt, createdAt);
  assert.deepEqual(decode.table, device.table);
  assert.deepEqual(decode.data, device.data);
  assert.deepEqual(execFileSync('unzip', ['-p', archive, 'photos.bin']), Buffer.from(image));
  assert.deepEqual(device.reads.map(({offset}) => offset), [0x8000, 0x9000, 0x9000, photos.offset]);
  assert.deepEqual(progress, [['photos', 100]]);
  assert.deepEqual(device.writes, []);
});

test('没有专用 photos 分区时拒绝联合导出', async () => {
  const device = F.device();
  await assert.rejects(captureZip(device, F.md5), /photos/);
  assert.deepEqual(device.writes, []);
});

test('photos 读取截断时拒绝生成 ZIP', async () => {
  const {device, photos} = liteDevice();
  const read = device.read.bind(device);
  device.read = (offset, size, progress) => offset === photos.offset ?
    Promise.resolve(new Uint8Array(size - 1)) : read(offset, size, progress);
  await assert.rejects(captureZip(device, F.md5), /读取不完整/);
  assert.deepEqual(device.writes, []);
});
