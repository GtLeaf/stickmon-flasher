'use strict';
// 在浏览器打包两个原始文件，ZIP 使用不压缩的 STORE 模式。
(function(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./device-backup-core'));
  else root.DeviceBackupZip = factory(root.DeviceBackupCore);
})(typeof globalThis === 'object' ? globalThis : this, function(C) {
  function crc32(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; ++bit) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function storedZip(files) {
    const localSize = 30, centralSize = 46, endSize = 22;
    const centralOffset = files.reduce((size, {name, data}) => size + localSize + name.length + data.length, 0);
    const centralLength = files.reduce((size, {name}) => size + centralSize + name.length, 0);
    const bytes = new Uint8Array(centralOffset + centralLength + endSize);
    const view = new DataView(bytes.buffer);
    const write16 = (offset, value) => view.setUint16(offset, value, true);
    const write32 = (offset, value) => view.setUint32(offset, value, true);
    let local = 0, central = centralOffset;
    for (const {name, data} of files) {
      const checksum = crc32(data);
      // 本地文件头和中央目录共享版本、日期、校验值和长度字段。
      for (const header of [local + 4, central + 6]) {
        write16(header, 20);
        write16(header + 8, 0x0021); // DOS 日期 1980-01-01
        write32(header + 10, checksum);
        write32(header + 14, data.length);
        write32(header + 18, data.length);
        write16(header + 22, name.length);
      }
      write32(local, 0x04034b50);
      bytes.set(name, local + localSize);
      bytes.set(data, local + localSize + name.length);
      write32(central, 0x02014b50);
      write16(central + 4, 20);
      write32(central + 42, local);
      bytes.set(name, central + centralSize);
      local += localSize + name.length + data.length;
      central += centralSize + name.length;
    }
    write32(central, 0x06054b50);
    write16(central + 8, files.length);
    write16(central + 10, files.length);
    write32(central + 12, centralLength);
    write32(central + 16, centralOffset);
    return bytes;
  }

  async function captureZip(driver, md5, progress = () => {}) {
    const file = await C.capture(driver, md5, value => progress('nvs', value));
    const backupJson = JSON.stringify(file);
    const {table} = await C.decode(backupJson, md5);
    const photos = C.parsePartitions(table, md5).find(partition =>
      partition.label === 'photos' && partition.type === 1 &&
      partition.subtype === 0x81 && partition.flags === 0);
    if (!photos) throw new Error('当前设备没有可导出的 photos 分区。请使用普通备份。');

    // 串口驱动校验镜像的传输 MD5。原始镜像也用于排查损坏的文件系统。
    const image = await driver.read(photos.offset, photos.size, value => progress('photos', value));
    if (!(image instanceof Uint8Array) || image.length !== photos.size) throw new Error('photos 分区读取不完整。');

    const encoder = new TextEncoder();
    const bytes = storedZip([
      {name: encoder.encode('device.stickmon-backup'), data: encoder.encode(backupJson)},
      {name: encoder.encode('photos.bin'), data: image},
    ]);
    return {createdAt: file.createdAt, bytes};
  }
  return {captureZip};
});
