(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.StickMonPartitionImport = factory();
})(typeof window === 'object' ? window : globalThis, function () {
  'use strict';

  const MAX_FILE_SIZE = 64 * 1024;
  const DATA_SUBTYPES = { ota: 0, phy: 1, nvs: 2, coredump: 3, nvs_keys: 4,
    efuse: 5, undefined: 6, esphttpd: 0x80, fat: 0x81, spiffs: 0x82, littlefs: 0x83 };

  function number(text) {
    const match = /^(0x[0-9a-f]+|\d+)([km]?)$/i.exec(text);
    if (!match) throw new Error(`无法识别数值：${text || '空值'}`);
    return Number(match[1]) * ({ k: 1024, m: 1048576 }[match[2].toLowerCase()] || 1);
  }

  function parseCsv(text) {
    const entries = [];
    let next = 0x9000;
    for (const [index, line] of text.replace(/^\uFEFF/, '').split(/\r?\n/).entries()) {
      const content = line.replace(/#.*$/, '').trim();
      if (!content) continue;
      const cols = content.split(',').map(value => value.trim());
      try {
        if (cols.length < 5 || !cols[0]) throw new Error('需要名称、类型、子类型、偏移和大小五列');
        const type = cols[1] === 'app' ? 0 : cols[1] === 'data' ? 1 : number(cols[1]);
        const subtypeText = cols[2];
        let subtype;
        if (type === 0 && subtypeText === 'factory') subtype = 0;
        else if (type === 0 && subtypeText === 'test') subtype = 0x20;
        else if (type === 0 && /^ota_([0-9]|1[0-5])$/.test(subtypeText)) subtype = 0x10 + Number(subtypeText.slice(4));
        else if (type === 1 && Object.hasOwn(DATA_SUBTYPES, subtypeText)) subtype = DATA_SUBTYPES[subtypeText];
        else subtype = number(subtypeText);
        const alignment = type === 0 ? 0x10000 : 0x1000;
        const offset = cols[3] ? number(cols[3]) : Math.ceil(next / alignment) * alignment;
        const size = number(cols[4]);
        entries.push({ type, subtype, offset, size });
        next = offset + size;
      } catch (error) {
        throw new Error(`CSV 第 ${index + 1} 行：${error.message}`);
      }
    }
    return entries;
  }

  function parseBin(bytes, md5) {
    if (bytes.length < 32 || bytes.length > 0x1000 || bytes.length % 32) {
      throw new Error('分区表 BIN 长度无效，请选择 partitions.bin 或 partition-table.bin');
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const entries = [];
    for (let at = 0; at < bytes.length; at += 32) {
      const magic = view.getUint16(at, true);
      if (magic === 0xffff && bytes.subarray(at).every(value => value === 255)) break;
      if (magic === 0xebeb) {
        if (!bytes.subarray(at + 2, at + 16).every(value => value === 255) ||
            !bytes.subarray(at + 32).every(value => value === 255)) throw new Error('分区表校验记录无效');
        const expected = Array.from(bytes.subarray(at + 16, at + 32), value => value.toString(16).padStart(2, '0')).join('');
        if (typeof md5 !== 'function' || md5(bytes.slice(0, at)) !== expected) throw new Error('分区表 MD5 校验失败，请重新选择构建产物');
        break;
      }
      if (magic !== 0x50aa) throw new Error('不是有效的 ESP 分区表 BIN');
      entries.push({ type: bytes[at + 2], subtype: bytes[at + 3],
        offset: view.getUint32(at + 4, true), size: view.getUint32(at + 8, true) });
    }
    return entries;
  }

  function fromEntries(entries, chipFamily) {
    if (!entries.length) throw new Error('分区表中没有有效分区');
    for (const entry of entries) {
      const alignment = entry.type === 0 ? 0x10000 : 0x1000;
      if (![entry.type, entry.subtype, entry.offset, entry.size].every(Number.isSafeInteger) ||
          entry.type < 0 || entry.type > 255 || entry.subtype < 0 || entry.subtype > 255 ||
          entry.offset < 0x9000 || entry.size <= 0 || entry.offset + entry.size > 128 * 1048576 ||
          entry.offset % alignment) throw new Error('分区地址、大小或对齐无效');
    }
    const ordered = [...entries].sort((a, b) => a.offset - b.offset);
    if (ordered.some((entry, i) => i && entry.offset < ordered[i - 1].offset + ordered[i - 1].size)) {
      throw new Error('分区表存在地址重叠');
    }
    const apps = entries.filter(entry => entry.type === 0);
    const app = apps.find(entry => entry.subtype === 0) || apps.find(entry => entry.subtype === 0x10) || apps[0];
    const fs = entries.find(entry => entry.type === 1 && [0x82, 0x83].includes(entry.subtype));
    const ota = entries.find(entry => entry.type === 1 && entry.subtype === 0);
    const missing = [!app && '应用（app）', !fs && '资源（spiffs/littlefs）', !ota && 'OTA 数据（data/ota）'].filter(Boolean);
    if (missing.length) throw new Error(`未找到${missing.join('、')}分区，请使用完整分区表或手动填写偏移`);
    return {
      // 分区表不包含引导程序及自身位置，按芯片默认值填入，允许管理员另行修改。
      offsets: { bootloader: ['ESP32', 'ESP32-S2'].includes(chipFamily) ? 0x1000 : 0,
        partitions: 0x8000, boot_app0: ota.offset, firmware: app.offset, littlefs: fs.offset },
      end: Math.max(...entries.map(entry => entry.offset + entry.size)),
    };
  }

  function parse(bytes, filename, chipFamily, md5) {
    if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MAX_FILE_SIZE) {
      throw new Error('请选择不超过 64 KB 的分区表文件');
    }
    let entries;
    if (/\.csv$/i.test(filename)) entries = parseCsv(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    else if (/\.bin$/i.test(filename)) entries = parseBin(bytes, md5);
    else throw new Error('仅支持 .bin 或 .csv 分区表');
    return fromEntries(entries, chipFamily);
  }

  return { parse, MAX_FILE_SIZE };
});
