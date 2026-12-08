// USB 调试包共用规则。打包器与浏览器都从包内原始分区表解析写入地址。
import {recognizeLayout} from './save-core.mjs';
import * as usb from '../usb-partition-table.js';

const tableParser = usb.default || globalThis.UsbPartitionTable;
const sector = 4096;
const binName = /^[A-Za-z0-9][A-Za-z0-9_.-]*\.bin$/;
const labelName = /^[A-Za-z0-9_-]{1,16}$/;
const metaTargets = ['@bootloader', '@partitions'];

export function validateManifest(manifest) {
  const recognized = manifest?.schema === 1 && manifest.saveMigration === undefined ||
    manifest?.schema === 2 && ['layout-check-1', 'v2-lite-1', 'sdgoods-lite-1'].includes(manifest.saveMigration);
  if (!recognized || ![2, 4, 8, 16, 32, 64, 128].includes(manifest.flashMB)) {
    throw Error('调试包版本或 Flash 容量无效');
  }
  if (['v2-lite-1','sdgoods-lite-1'].includes(manifest.saveMigration) &&
      ![manifest.saveSchema, manifest.saveVersion].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw Error('调试包缺少目标固件的存档版本。');
  }
  if (manifest.preflight !== undefined) {
    const check = manifest.preflight;
    if (!['v2-lite-1','sdgoods-lite-1'].includes(manifest.saveMigration) ||
        check?.name !== 'preflight.wasm' || !Number.isSafeInteger(check.size) ||
        check.size < 8 || check.size > 2 * 1024 * 1024 || typeof check.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(check.sha256) ||
        check.saveSchema !== manifest.saveSchema || check.saveVersion !== manifest.saveVersion) {
      throw Error('固件包的存档预检清单无效。');
    }
  }
  const flashSize = manifest.flashMB * 1048576;
  const { bootloaderOffset, partitionsOffset, files } = manifest;
  if (![bootloaderOffset, partitionsOffset].every(n => Number.isSafeInteger(n) && n >= 0 && n % sector === 0) ||
      bootloaderOffset >= partitionsOffset || partitionsOffset + sector > flashSize) {
    throw Error('引导程序或分区表的地址无效');
  }
  if (!Array.isArray(files) || !files.length || files.length > 96) throw Error('调试包文件清单无效');
  const names = new Set();
  const targets = new Set();
  let writeSize = 0;
  for (const file of files) {
    if (!file || typeof file.name !== 'string' || file.name.length > 128 || !binName.test(file.name) ||
        names.has(file.name.toLowerCase()) || !Number.isSafeInteger(file.size) || file.size < 1 ||
        typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256) ||
        !Array.isArray(file.targets) || !file.targets.length || file.targets.length > 96) {
      throw Error('调试包文件名、大小、SHA256 或目标无效');
    }
    names.add(file.name.toLowerCase());
    for (const target of file.targets) {
      if (typeof target !== 'string' || targets.has(target) ||
          !(metaTargets.includes(target) ? file.targets.length === 1 : labelName.test(target))) {
        throw Error(`调试包目标无效或重复：${target}`);
      }
      targets.add(target);
      writeSize += Math.ceil(file.size / sector) * sector;
      if (writeSize > flashSize) throw Error('调试包总写入量超过 Flash 容量');
    }
    if (file.targets.includes('@partitions') && !tableParser.validTableSize(file.size)) throw Error('分区表长度无效');
  }
  if (!metaTargets.every(target => targets.has(target))) throw Error('调试包缺少引导程序或分区表');
  return manifest;
}

function writableEntry(entry) {
  if (entry.flags) return false;
  if (entry.type === 0) return entry.subtype === 0 || (entry.subtype >= 0x10 && entry.subtype <= 0x1f);
  if (entry.type !== 1) return false;
  if (entry.subtype === 0) return true; // ESP-IDF OTA 选择记录
  if (entry.label === 'resmeta') return entry.subtype === 2; // SDGOODS 资源签名元数据
  return ['resources', 'littlefs', 'spiffs'].includes(entry.label) && [0x82, 0x83].includes(entry.subtype);
}

export function resolveParts(manifest, partitionBytes, md5) {
  validateManifest(manifest);
  const { flashMB, partitionsOffset, bootloaderOffset, files } = manifest;
  const tableFile = files.find(file => file.targets.includes('@partitions'));
  if (!(partitionBytes instanceof Uint8Array) || partitionBytes.length !== tableFile.size) throw Error('分区表长度与清单不符');
  const entries = tableParser.parse(partitionBytes, flashMB, partitionsOffset, md5);
  const dedicatedSave = entries.some(entry => entry.label === 'gamesave');
  const protocol = manifest.flashMB === 32 ? 'sdgoods-lite-1' : 'v2-lite-1';
  if (dedicatedSave !== ['v2-lite-1','sdgoods-lite-1'].includes(manifest.saveMigration) ||
      (dedicatedSave && (manifest.saveMigration !== protocol || ![16,32].includes(flashMB)))) {
    throw Error('固件分区与存档迁移协议不匹配。');
  }
  if (manifest.saveMigration === 'sdgoods-lite-1' && recognizeLayout(partitionBytes,md5) !== 'sdAligned') {
    throw Error('谷仓固件与对齐布局不匹配。');
  }
  const byLabel = new Map(entries.map(entry => [entry.label, entry]));
  if (entries.length !== byLabel.size) throw Error('分区表包含重复标签');
  const parts = [];
  let hasApp = false;
  for (const file of files) {
    for (const target of file.targets) {
      let address, capacity;
      if (target === '@bootloader') {
        address = bootloaderOffset;
        capacity = partitionsOffset - bootloaderOffset;
      } else if (target === '@partitions') {
        address = partitionsOffset;
        capacity = sector;
      } else {
        const entry = byLabel.get(target);
        if (!entry || !writableEntry(entry)) throw Error(`禁止写入或找不到目标分区：${target}`);
        address = entry.offset;
        capacity = entry.size;
        if (entry.type === 0) hasApp = true;
      }
      if (Math.ceil(file.size / sector) * sector > capacity) throw Error(`${file.name} 超过 ${target} 容量`);
      parts.push({ file: file.name, address });
    }
  }
  if (!hasApp) throw Error('调试包缺少应用程序');
  return parts.sort((a, b) => a.address - b.address);
}
