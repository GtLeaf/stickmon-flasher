'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Import = require('../public/partition-import');
const SparkMD5 = require('../public/vendor/spark-md5-3.0.2');
const { table } = require('./helpers/device-backup-fixtures');
const { offsetsFromPartitionBin } = require('../src/routes');
const md5 = bytes => SparkMD5.ArrayBuffer.hash(bytes.buffer);
const csv = text => Import.parse(new TextEncoder().encode(text), 'partitions.csv', 'ESP32-S3', md5);
const V2 = { bootloader: 0, partitions: 0x8000, boot_app0: 0xf000, firmware: 0x20000, littlefs: 0x620000 };
const STICK_CSV = '# Name, Type, SubType, Offset, Size\n' +
  'nvs,data,nvs,0x9000,0x5000\notadata,data,ota,0xe000,0x2000\n' +
  'app0,app,ota_0,0x10000,0x220000\napp1,app,ota_1,0x230000,0x220000\n' +
  'littlefs,data,spiffs,0x450000,0x3a0000\ncoredump,data,coredump,0x7f0000,0x10000\n';

test('微雪 V2 的两种构建产物长度均导入正确地址，和服务端解析一致', () => {
  for (const bytes of [table(), table().slice(0, 0xc00)]) {
    const result = Import.parse(bytes, 'partition-table.bin', 'ESP32-S3', md5);
    assert.deepEqual(result.offsets, V2);
    const { bootloader, partitions, ...derived } = result.offsets;
    assert.deepEqual(derived, offsetsFromPartitionBin(Buffer.from(bytes)));
    assert.equal(result.end, 0xa20000);
  }
});

test('Stick CSV 保留其 OTA 地址，支持 BOM、CRLF 和行内注释', () => {
  const result = csv('\uFEFF' + STICK_CSV.replaceAll('\n', '\r\n') + '# end');
  assert.deepEqual(result.offsets, { bootloader: 0, partitions: 0x8000, boot_app0: 0xe000, firmware: 0x10000, littlefs: 0x450000 });
  assert.equal(result.end, 8 * 1048576);
});

test('CSV 支持省略偏移、K/M 大小、数字类型及 factory 优先', () => {
  const result = csv('nvs,1,2,,24K\notadata,1,0,,8K\n' +
    'ota_0,0,0x10,,1M\nfactory,app,factory,,1M\nresources,data,littlefs,,512K\n');
  assert.equal(result.offsets.boot_app0, 0xf000);
  assert.equal(result.offsets.firmware, 0x120000);
  assert.equal(result.offsets.littlefs, 0x220000);
});

test('bootloader 按芯片默认值填入，分区表自身默认 0x8000', () => {
  const result = Import.parse(table(), 'partitions.bin', 'ESP32', md5);
  assert.equal(result.offsets.bootloader, 0x1000);
  assert.equal(result.offsets.partitions, 0x8000);
});

test('BIN 拒绝损坏的校验和、错误魔数和非分区表文件', () => {
  const corrupt = table(); corrupt[128 + 4] ^= 0x10;
  assert.throws(() => Import.parse(corrupt, 'partitions.bin', 'ESP32-S3', md5), /MD5/);
  const bad = table(); bad[0] = 0;
  assert.throws(() => Import.parse(bad, 'partitions.bin', 'ESP32-S3', md5), /不是有效/);
  assert.throws(() => Import.parse(new Uint8Array([0xe9, 1, 2]), 'firmware.bin', 'ESP32-S3', md5), /长度/);
});

test('无效 CSV、重叠、未对齐和缺失目标分区均不返回模板', () => {
  assert.throws(() => csv('name,type,subtype,offset,size'), /CSV 第 1 行/);
  assert.throws(() => csv(STICK_CSV.replace('0xe000', '0xd000')), /重叠/);
  assert.throws(() => csv(STICK_CSV.replace('0x10000', '0x11000')), /对齐/);
  assert.throws(() => csv('app,app,factory,0x10000,1M'), /资源.*OTA/);
  assert.throws(() => csv(STICK_CSV.replace('0x5000', '-1')), /数值/);
});

test('限制输入格式及文件大小', () => {
  assert.throws(() => Import.parse(new Uint8Array(), 'partitions.csv', 'ESP32-S3', md5), /64 KB/);
  assert.throws(() => Import.parse(new Uint8Array(65537), 'partitions.csv', 'ESP32-S3', md5), /64 KB/);
  assert.throws(() => Import.parse(table(), 'firmware.json', 'ESP32-S3', md5), /仅支持/);
});
