'use strict';
/** USB 按构建包自己的分区表校验；OTA 另行校验固定协议布局。只读取分区表，不读取玩家存档。 */
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { parseTable } = require('../public/device-backup-core');

const V2_OFFSETS = { bootloader: 0, partitions: 0x8000, boot_app0: 0xf000,
  firmware: 0x20000, littlefs: 0x620000 };
const hex = value => `0x${value.toString(16)}`;
function layoutError(message, status = 409) {
  return Object.assign(new Error(message), { status });
}

const validTableSize = size => Number.isInteger(size) && size >= 32 && size <= 0x1000 && size % 32 === 0;

function parseUsbTable(input, flashMb = 16, partitionsOffset = 0x8000) {
  const bytes = Buffer.from(input);
  if (!validTableSize(bytes.length)) throw layoutError('partitions.bin 长度错误，应不超过 4096 字节且为 32 字节的整数倍');
  const entries = [];
  let terminated = false;
  for (let at = 0; at < Math.min(bytes.length, 0xc00); at += 32) {
    const magic = bytes.readUInt16LE(at);
    // 兼容早期未启用 MD5 的 ESP-IDF 表；存储读取仍必须通过上传时的 SHA256。
    if (magic === 0xffff && bytes.subarray(at).every(b => b === 255)) { terminated = true; break; }
    if (magic === 0xebeb) {
      if (!bytes.subarray(at + 2, at + 16).every(b => b === 255) ||
          !bytes.subarray(at + 32).every(b => b === 255) ||
          !crypto.createHash('md5').update(bytes.subarray(0, at)).digest().equals(bytes.subarray(at + 16, at + 32))) {
        throw layoutError('partitions.bin MD5 校验失败，请重新上传同一次构建的分区表');
      }
      terminated = true; break;
    }
    if (magic !== 0x50aa) throw layoutError(`partitions.bin 在 ${hex(at)} 的分区条目无效`);
    const entry = { type: bytes[at + 2], subtype: bytes[at + 3],
      offset: bytes.readUInt32LE(at + 4), size: bytes.readUInt32LE(at + 8),
      label: bytes.subarray(at + 12, at + 28).toString('latin1').split('\0')[0], flags: bytes.readUInt32LE(at + 28) };
    if (entry.offset < partitionsOffset + 0x1000 || entry.offset % (entry.type === 0 ? 0x10000 : 0x1000) ||
        !entry.size || entry.size % 0x1000 || entry.offset + entry.size > flashMb * 1048576) {
      throw layoutError(`partitions.bin 的 ${entry.label} 分区地址、大小或 Flash 边界无效`);
    }
    entries.push(entry);
  }
  if (!terminated || !entries.length) throw layoutError('partitions.bin 缺少有效分区或结束记录');
  const sorted = [...entries].sort((a, b) => a.offset - b.offset);
  if (sorted.some((entry, i) => i && entry.offset < sorted[i - 1].offset + sorted[i - 1].size)) {
    throw layoutError('partitions.bin 存在重叠分区');
  }
  return entries;
}

function resolveUsbFiles(files, entries, { bootloader = 0, partitions = 0x8000 } = {}) {
  // 这两个地址不在分区表条目内，使用设备配置；表内应用/资源/otadata 绝不回退模板。
  if (!Number.isSafeInteger(bootloader) || !Number.isSafeInteger(partitions) || bootloader < 0 ||
      bootloader % 0x1000 || partitions % 0x1000 || partitions <= bootloader ||
      entries.some(e => e.offset < partitions + 0x1000)) {
    throw layoutError('设备的 bootloader 或 partitions 地址无效，或与上传分区表重叠');
  }
  const apps = entries.filter(e => e.type === 0);
  const targets = {
    bootloader: { offset: bootloader, size: partitions - bootloader }, partitions: { offset: partitions, size: 0x1000 },
    firmware: apps.find(e => e.subtype === 0) || apps.find(e => e.subtype === 0x10) || apps[0],
    littlefs: entries.find(e => e.type === 1 && [0x82, 0x83].includes(e.subtype)),
    boot_app0: entries.find(e => e.type === 1 && e.subtype === 0),
  };
  const seen = new Set();
  if (!files.some(f => f.key === 'firmware')) throw layoutError('构建包缺少 firmware.bin');
  return files.map(file => {
    if (!Object.hasOwn(targets, file.key) || seen.has(file.key)) throw layoutError(`构建包包含未知或重复文件：${file.key}`);
    seen.add(file.key);
    const target = targets[file.key];
    // factory 布局没有 OTA 数据区，保留归档文件，但不向 NVS 或其他分区写入 boot_app0。
    if (file.key === 'boot_app0' && !target) return { ...file, offset: null };
    if (!target) throw layoutError(`${file.file || file.key + '.bin'} 在 partitions.bin 中没有对应分区`);
    if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > target.size) {
      throw layoutError(`${file.file || file.key + '.bin'} 大小 ${file.size} 字节，超出目标分区 ${hex(target.offset)} 的容量 ${target.size} 字节`);
    }
    if (target.flags) throw layoutError(`${file.file || file.key + '.bin'} 的目标分区启用了不支持的加密或标志`);
    return { ...file, offset: target.offset };
  });
}

async function readFirmwarePartition(ctx, fw) {
  const matches = fw.files.filter(f => f.key === 'partitions');
  const file = matches[0];
  if (matches.length !== 1 || !validTableSize(file?.size) || !/^[a-f0-9]{64}$/.test(file?.sha256)) {
    throw layoutError('缺少可验证的原始 partitions.bin，请重新上传同一次构建的完整包');
  }
  let bytes, timer;
  try {
    const read = async () => {
      if (ctx.storage) return ctx.storage.readFirmwarePartition(file.storageKey || `firmwares/${fw.id}/${file.file}`);
      const dir = path.resolve(ctx.dataDir, 'firmware', fw.id);
      const filename = path.resolve(dir, file.file);
      if (path.dirname(filename) !== dir) throw Error('invalid path');
      if ((await fs.stat(filename)).size !== file.size) throw layoutError('partitions.bin 实际大小与上传记录不一致');
      return fs.readFile(filename);
    };
    bytes = Buffer.from(await Promise.race([read(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('timeout')), 10000);
    })]));
  } catch (error) {
    if (error.status) throw error;
    throw layoutError('暂时无法读取原始 partitions.bin，请稍后重试；若原文件已丢失，请重新上传完整构建包', 503);
  } finally { clearTimeout(timer); }
  if (bytes.length !== file.size || crypto.createHash('sha256').update(bytes).digest('hex') !== file.sha256) {
    throw layoutError('partitions.bin 与上传记录的大小或 SHA256 不一致，未修改烧录地址');
  }
  return bytes;
}

function validateV2OtaTable(bytes) {
  const entries = parseUsbTable(bytes);
  const sector = new Uint8Array(0x1000).fill(255); sector.set(bytes);
  parseTable(sector, data => crypto.createHash('md5').update(data).digest('hex'));
  for (const [type, subtype, offset, size] of [
    [1, 0, 0xf000, 0x2000], [0, 0x10, 0x20000, 0x300000],
    [0, 0x11, 0x320000, 0x300000], [1, 0x82, 0x620000, 0x400000],
  ]) {
    if (!entries.some(e => e.type === type && e.subtype === subtype && e.offset === offset && e.size === size && e.flags === 0)) {
      throw layoutError('OTA 要求 waveshare-v2-16m-v1 布局：otadata 0xf000、双应用槽和 resources 0x620000；此构建包仅可按自身分区表 USB 刷入');
    }
  }
  return entries;
}

module.exports = { V2_OFFSETS, layoutError, parseUsbTable, resolveUsbFiles, readFirmwarePartition, validateV2OtaTable };
