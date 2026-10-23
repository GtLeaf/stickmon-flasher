'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseUsbTable, resolveUsbFiles, validateV2OtaTable } = require('../src/firmware-layout');
const { table } = require('./helpers/device-backup-fixtures');

test('USB 分区校验接受早期无 MD5 表，但不接受乱序尾部、截断、越界或未对齐分区', () => {
  const entries = parseUsbTable(table());
  const legacy = Buffer.from(table()); legacy.fill(255, entries.length * 32);
  assert.deepEqual(parseUsbTable(legacy), entries);
  assert.throws(() => validateV2OtaTable(legacy), /校验/);
  assert.deepEqual(parseUsbTable(table().slice(0,256)),entries);
  const trailing = Buffer.from(table()); trailing[trailing.length - 1] = 0;
  for (const bytes of [trailing, table().slice(0, 208),
    table(entries.map(e => e.label === 'resources' ? { ...e, size: 0x1000000 } : e)),
    table(entries.map(e => e.label === 'ota_0' ? { ...e, offset: 0x21000 } : e)),
    table(entries.map(e => e.label === 'otadata' ? { ...e, size: 1 } : e)),
  ]) assert.throws(() => parseUsbTable(bytes));
});

test('USB 逐文件限制真实分区容量，拒绝未知、重复及加密目标', () => {
  const entries = parseUsbTable(table());
  const files = [{ key: 'firmware', size: 0x300000 }, { key: 'littlefs', size: 0x400000 }];
  assert.deepEqual(resolveUsbFiles(files, entries).map(f => f.offset), [0x20000, 0x620000]);
  assert.throws(() => resolveUsbFiles([{ key: 'firmware', size: 0x300001 }], entries), /firmware.bin.*容量/);
  assert.throws(() => resolveUsbFiles([...files, { key: 'nvs', size: 1 }], entries), /未知/);
  assert.throws(() => resolveUsbFiles([...files, files[0]], entries), /重复/);
  assert.throws(() => resolveUsbFiles(files, entries.map(e => e.label === 'ota_0' ? { ...e, flags: 1 } : e)), /加密/);
});
