'use strict';
// 只为首批微雪 V2 Lite 刷机包提供照片区初始化。
(function(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./device-backup-core'));
  else root.PhotoStorageRepair = factory(root.DeviceBackupCore);
})(typeof globalThis === 'object' ? globalThis : this, function(C) {
  const files = [
    {key:'bootloader', offset:0x0, size:20016, sha256:'8513ec906010f5481c59fdbb8b9eb68e5cdd38a43e5e323b6ef2c880dca977d2'},
    {key:'partitions', offset:0x8000, size:3072, sha256:'301e744404a8595729c1064b30ee88520b1f6e254aaa28978908000061d18fa2'},
    {key:'boot_app0', offset:0xf000, size:8192, sha256:'7d2c7ac4888bfd75cd5f56e8d61f69595121183afc81556c876732fd3782c62f'},
    {key:'firmware', offset:0x20000, size:1929456, sha256:'a380b2f7005b8097d94b7d61fc46ba79f7c99c36d243127dcdb3b993c215ccc8'},
    {key:'littlefs', offset:0x620000, size:9437184, sha256:'ec06408863770d4e94dfe7cb23e58506286a353ae1cf641481f779343459646d'},
  ];
  const photoOffset = 0xf20000;
  const photoSize = 0xd0000;

  function matchesPackage(parts, checkOffsets = false) {
    return parts.length === files.length && files.every(file => parts.some(part =>
      part.key === file.key && part.size === file.size && part.sha256 === file.sha256 &&
      (!checkOffsets || part.offset === file.offset)));
  }

  async function downloadPackage(manifestUrl, fetchFile) {
    const response = await fetchFile(manifestUrl, {cache: 'no-store'});
    if (!response.ok) throw new Error('无法读取固件清单。');
    const manifest = await response.json();
    const parts = manifest.builds?.[0]?.parts;
    if (manifest.photoStorageRepair !== true || manifest.builds?.length !== 1 ||
        manifest.builds[0].chipFamily !== 'ESP32-S3' || !Array.isArray(parts) ||
        parts.length !== files.length || !files.every(file => parts.some(part => part.offset === file.offset))) {
      throw new Error('这份固件未启用照片存储修复。');
    }
    return Promise.all(files.map(async file => {
      const {path} = parts.find(part => part.offset === file.offset);
      const image = await fetchFile(new URL(path, manifestUrl).href, {signal: AbortSignal.timeout(90000)});
      if (!image.ok) throw new Error('固件文件下载失败，请重试。');
      const data = new Uint8Array(await image.arrayBuffer());
      return {address: file.offset, data};
    }));
  }

  async function validateImages(images) {
    if (images.length !== files.length) throw new Error('修复固件文件不完整。');
    for (const [i, file] of files.entries()) {
      const {address, data} = images[i];
      if (address !== file.offset || !(data instanceof Uint8Array) || data.length !== file.size ||
          await C.sha256(data) !== file.sha256) {
        throw new Error('修复固件文件校验失败，请重新下载。');
      }
    }
  }

  function validateDeviceTable(table, md5, requireNew = false) {
    const entries = C.parsePartitions(table, md5);
    const has = (label, type, subtype, offset, size) => entries.some(e =>
      e.label === label && e.type === type && e.subtype === subtype && e.offset === offset && e.size === size && e.flags === 0);
    const newLayout = has('photos', 1, 0x81, photoOffset, photoSize) &&
      has('resources', 1, 0x82, 0x620000, 0x900000);
    const oldLayout = has('brainfs', 1, 0x81, 0xa30000, 0x5d0000) &&
      has('resources', 1, 0x82, 0x620000, 0x400000);
    if ((!newLayout && (requireNew || !oldLayout)) || !has('nvs', 1, 2, 0x9000, 0x6000) ||
        !has('otadata', 1, 0, 0xf000, 0x2000) || !has('ota_0', 0, 0x10, 0x20000, 0x300000) ||
        !has('ota_1', 0, 0x11, 0x320000, 0x300000)) {
      throw new Error('设备分区表与微雪 V2 Lite 的修复范围不匹配。');
    }
  }

  return {matchesPackage, downloadPackage, validateImages, validateDeviceTable, photoOffset, photoSize};
});
