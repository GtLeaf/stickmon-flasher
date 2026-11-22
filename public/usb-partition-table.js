'use strict';
((root, factory) => {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.UsbPartitionTable = factory();
})(globalThis, () => {
  const validTableSize = size => Number.isInteger(size) && size >= 32 && size <= 0x1000 && size % 32 === 0;

  function parse(bytes, flashMb, partitionsOffset, md5) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (!validTableSize(bytes.length)) throw Error('partitions.bin 长度错误，应不超过 4096 字节且为 32 字节的整数倍');
    const entries = [];
    let terminated = false;
    for (let at = 0; at < Math.min(bytes.length, 0xc00); at += 32) {
      const magic = view.getUint16(at,true);
      // 早期 ESP-IDF 分区表以全 FF 结束，可能没有 MD5 记录。
      if (magic === 0xffff && bytes.subarray(at).every(b => b === 255)) { terminated = true; break; }
      if (magic === 0xebeb) {
        if (!bytes.subarray(at + 2, at + 16).every(b => b === 255) ||
            !bytes.subarray(at + 32).every(b => b === 255) ||
            md5(bytes.subarray(0, at)) !== Array.from(bytes.subarray(at+16,at+32), b => b.toString(16).padStart(2,'0')).join('')) {
          throw Error('partitions.bin MD5 校验失败，请重新上传同一次构建的分区表');
        }
        terminated = true; break;
      }
      if (magic !== 0x50aa) throw Error(`partitions.bin 在 0x${at.toString(16)} 的分区条目无效`);
      const entry = { type: bytes[at + 2], subtype: bytes[at + 3],
        offset: view.getUint32(at+4,true), size: view.getUint32(at+8,true),
        label: String.fromCharCode(...bytes.subarray(at+12,at+28)).split('\0')[0], flags: view.getUint32(at+28,true) };
      if (entry.offset < partitionsOffset + 0x1000 || entry.offset % (entry.type === 0 ? 0x10000 : 0x1000) ||
          !entry.size || entry.size % 0x1000 || entry.offset + entry.size > flashMb * 1048576) {
        throw Error(`partitions.bin 的 ${entry.label} 分区地址、大小或 Flash 边界无效`);
      }
      entries.push(entry);
    }
    if (!terminated || !entries.length) throw Error('partitions.bin 缺少有效分区或结束记录');
    const sorted = [...entries].sort((a, b) => a.offset - b.offset);
    if (sorted.some((entry, i) => i && entry.offset < sorted[i - 1].offset + sorted[i - 1].size)) {
      throw Error('partitions.bin 存在重叠分区');
    }
    return entries;
  }

  function describe(entries) {
    const has = (label, subtype, offset, size) => entries.some(e => e.label === label && e.type === 1 &&
        e.subtype === subtype && e.offset === offset && e.size === size && !e.flags);
    if (has('photos',0x81,0xf20000,0xd0000) && has('resources',0x82,0x620000,0x900000)) return '独立 photos 分区';
    if (has('brainfs',0x81,0xa30000,0x5d0000) && has('resources',0x82,0x620000,0x400000)) return '旧 brainfs 布局';
    return '已读取分区表，布局未识别';
  }
  return {parse, validTableSize, describe};
});
