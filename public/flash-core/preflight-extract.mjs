// 在浏览器内读取 ESP-IDF NVS 与磨损均衡 FAT12，只提取固件迁移所用的文件。
const sector = 4096;
const entrySize = 32;
const gameKeys = ['save_archive', 'state', 'state_a', 'state_b', 'encounters', 'hatch', 'room_photo'];
const erased = bytes => bytes.every(byte => byte === 0xff);
const equal = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);
const uint16 = (data, offset) => data[offset] | data[offset + 1] << 8;
const uint32 = (data, offset) => (uint16(data, offset) | uint16(data, offset + 2) << 16) >>> 0;
const ascii = bytes => String.fromCharCode(...bytes);

function requireSectors(raw, limit, name) {
  if (!(raw instanceof Uint8Array) || !raw.length || raw.length % sector || raw.length > limit) {
    throw new Error(name + ' 分区长度异常');
  }
}

// ESP-IDF 的 CRC32 与 zlib.crc32(bytes, 0xffffffff) 一致。
export function idfCrc(...parts) {
  let crc = 0;
  for (const bytes of parts) {
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) {
        crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
      }
    }
  }
  return (~crc) >>> 0;
}

function nvsEntries(page) {
  if (erased(page)) return [];
  if (![0xfffffffe, 0xfffffffc, 0xfffffff8].includes(uint32(page, 0)) ||
      idfCrc(page.subarray(4, 28)) !== uint32(page, 28)) throw new Error('旧 NVS 页头校验失败');
  if (page[8] !== 0xff && page[8] !== 0xfe) throw new Error('旧 NVS 页版本不受支持');
  const entries = [];
  const state = slot => (page[32 + (slot >> 2)] >> ((slot % 4) * 2)) & 3;
  for (let slot = 0; slot < 126;) {
    const offset = 64 + slot * entrySize;
    const header = page.subarray(offset, offset + entrySize);
    const span = header[2];
    const status = state(slot);
    if (status === 1) throw new Error('旧 NVS 条目状态无效');
    if (status !== 2) {
      // 已删除槽内的数据可能损坏，只有位图仍能指示下一个已写入槽。
      slot++;
      continue;
    }
    if (!span || slot + span > 126 || uint32(header, 4) !== idfCrc(header.subarray(0, 4), header.subarray(8))) {
      throw new Error('旧 NVS 条目校验失败');
    }
    for (let i = 1; i < span; i++) {
      if (state(slot + i) !== 2) throw new Error('旧 NVS 分块未完整写入');
    }
    entries.push({ header, key: ascii(header.subarray(8, 24)).replace(/\0+$/, ''),
      data: page.subarray(offset + entrySize, offset + span * entrySize) });
    slot += span;
  }
  return entries;
}

function readChunk(entry) {
  const length = uint16(entry.header, 24);
  const data = entry.data.subarray(0, length);
  if (data.length !== length || uint32(entry.header, 28) !== idfCrc(data)) {
    throw new Error('旧 NVS 存档数据校验失败');
  }
  return data;
}

function readNvsBlob(entries, index) {
  if (index.header[1] === 0x41) return readChunk(index);
  if (index.header[1] !== 0x48) throw new Error('旧 NVS 存档类型异常');
  const length = uint32(index.header, 24);
  const count = index.header[28];
  const first = index.header[29];
  if (length > 0x6000 || first + count > 256) throw new Error('旧 NVS 存档索引异常');
  const data = new Uint8Array(length);
  let offset = 0;
  for (let i = first; i < first + count; i++) {
    const chunks = entries.filter(e => e.header[1] === 0x42 && e.header[3] === i);
    if (chunks.length !== 1) throw new Error('旧 NVS 存档分块缺失或重复');
    const chunk = readChunk(chunks[0]);
    if (offset + chunk.length > data.length) throw new Error('旧 NVS 存档分块越界');
    data.set(chunk, offset);
    offset += chunk.length;
  }
  if (offset !== data.length) throw new Error('旧 NVS 存档长度不符');
  return data;
}

export function nvsGameBlobs(raw, namespace = 'stickmon') {
  requireSectors(raw, 0x6000, 'NVS');
  const entries = [];
  let allPagesInUse = true;
  for (let at = 0; at < raw.length; at += sector) {
    const page = raw.subarray(at, at + sector);
    entries.push(...nvsEntries(page));
    const state = uint32(page, 0);
    if (state !== 0xfffffffe && state !== 0xfffffffc) allPagesInUse = false;
  }
  // 完整旧分区全是 ACTIVE/FULL 页时，IDF 无法读写挂载；FREEING 页可能在启动时回收。
  if (raw.length === 0x6000 && allPagesInUse) throw new Error('旧 NVS 没有可用页，固件无法初始化存档。');
  const namespaces = new Set(entries.filter(e => e.header[0] === 0 && e.header[1] === 1 && e.key === namespace)
    .map(e => e.header[24]));
  if (namespaces.size > 1) throw new Error('旧 NVS 存档命名空间冲突');
  const blobs = new Map();
  for (const key of gameKeys) {
    const matches = entries.filter(e => namespaces.has(e.header[0]) && e.key === key);
    const indices = matches.filter(e => e.header[1] !== 0x42);
    if (indices.length > 1) throw new Error('旧 NVS 存档索引重复');
    if (indices.length) blobs.set(key, readNvsBlob(matches, indices[0]));
  }
  return blobs;
}

export class PhotoVolumeError extends Error {}

export function isPhotoConfig(config, size) {
  return config.length === sector && uint32(config, 32) === idfCrc(config.subarray(0, 32)) &&
    uint32(config, 4) === size && uint32(config, 8) === sector && uint32(config, 12) === sector &&
    uint32(config, 20) === 16;
}

// 按 ESP-IDF WL_Flash 计算每份状态区的长度。旧 brainfs 每份占 6 个扇区，相册仅 1 个。
function unwrapPhotos(raw) {
  const stateSize = Math.ceil((64 + raw.length / sector * 16) / sector) * sector;
  const stateAt = raw.length - sector - 2 * stateSize;
  const state = raw.subarray(stateAt, stateAt + stateSize);
  const copy = raw.subarray(stateAt + stateSize, stateAt + 2 * stateSize);
  const config = raw.subarray(-sector);
  const physicalSectors = stateAt / sector;
  const moves = uint32(state, 8);
  // 状态头和实际使用的位置记录影响寻址，扇区尾部的填充没有含义。
  const stateBytes = 64 + physicalSectors * 16;
  if (!equal(state.subarray(0, stateBytes), copy.subarray(0, stateBytes)) || uint32(state, 60) !== idfCrc(state.subarray(0, 60)) ||
      uint32(state, 24) !== 2 || uint32(state, 20) !== sector || uint32(state, 4) !== physicalSectors || moves >= physicalSectors - 1 ||
      !isPhotoConfig(config, raw.length)) {
    throw new PhotoVolumeError('旧照片分区磨损均衡元数据异常');
  }
  let dummy = 0;
  const seed = uint32(state, 28);
  const word = new DataView(new ArrayBuffer(4));
  const value = new Uint8Array(word.buffer);
  for (let pos = 64; pos < stateBytes && !erased(state.subarray(pos, pos + 16)); pos += 16) {
    for (let i = 0; i < 4; i++) {
      word.setUint32(0, seed + dummy * 4 + i, true);
      if (uint32(state, pos + i * 4) !== idfCrc(value)) throw new PhotoVolumeError('旧照片分区位置记录校验失败');
    }
    dummy++;
  }
  if (dummy >= physicalSectors) throw new PhotoVolumeError('旧照片分区磨损均衡位置越界');
  const count = physicalSectors - 1;
  const volume = new Uint8Array(count * sector);
  for (let logical = 0; logical < count; logical++) {
    const rotated = (logical + count - moves) % count;
    const source = (rotated < dummy ? rotated : rotated + 1) * sector;
    volume.set(raw.subarray(source, source + sector), logical * sector);
  }
  return volume;
}

function* directoryEntries(bytes) {
  for (let offset = 0; offset < bytes.length; offset += entrySize) {
    const entry = bytes.subarray(offset, offset + entrySize);
    if (!entry[0]) return;
    if (entry[0] !== 0xe5 && !(entry[11] & 0x08)) yield entry;
  }
}

function openPhotoFat(raw) {
  if (raw.length < 8 * sector) throw new PhotoVolumeError('旧照片分区过小');
  const volume = unwrapPhotos(raw);
  const reserved = uint16(volume, 14);
  const copies = volume[16];
  const entries = uint16(volume, 17);
  const fatSize = uint16(volume, 22) * sector;
  const fatAt = reserved * sector;
  const rootAt = fatAt + copies * fatSize;
  const dataAt = rootAt + Math.ceil(entries * entrySize / sector) * sector;
  // 微雪旧相册和 brainfs 使用 FatFs 小卷格式，簇边界由 BPB 声明的扇区数决定。
  const sectors = uint16(volume, 19);
  const maxCluster = sectors - dataAt / sector + 1;
  if (uint16(volume, 11) !== sector || volume[13] !== 1 || uint16(volume, 510) !== 0xaa55 ||
      ![0xe8, 0xe9, 0xeb].includes(volume[0]) || sectors < 4 || sectors * sector > volume.length ||
      !reserved || !entries || entries % (sector / entrySize) !== 0 || !fatSize || ![1, 2].includes(copies) || maxCluster < 2 ||
      maxCluster >= 4086 || maxCluster + Math.floor(maxCluster / 2) + 2 > fatSize) {
    throw new PhotoVolumeError('旧照片 FAT12 文件系统布局异常');
  }
  const fat = volume.subarray(fatAt, fatAt + fatSize);
  if (copies === 2 && !equal(fat, volume.subarray(fatAt + fatSize, rootAt))) throw new PhotoVolumeError('旧照片 FAT 副本不一致');

  return {volume,rootAt,entries,fat,maxCluster,dataAt};
}

export function brainFat(raw) {
  if (raw.length !== 0x5d0000) throw Error('微雪旧用户区容量异常。');
  const {volume} = openPhotoFat(raw);
  if (uint16(volume,19) * sector !== volume.length) throw new PhotoVolumeError('旧用户区 FAT 容量不符');
  return volume;
}

export function fatArchives(raw) {
  requireSectors(raw, 0xd0000, '照片');
  const archives = new Map();
  if (erased(raw)) return archives;
  const {volume,rootAt,entries,fat,maxCluster,dataAt} = openPhotoFat(raw);
  function readChain(cluster) {
    const order = new Set();
    while (cluster < 0xff8) {
      if (cluster < 2 || cluster > maxCluster || order.has(cluster)) return null;
      order.add(cluster);
      const word = uint16(fat, cluster + Math.floor(cluster / 2));
      cluster = cluster % 2 ? word >>> 4 : word & 0xfff;
    }
    const result = new Uint8Array(order.size * sector);
    let at = 0;
    for (const id of order) {
      const start = dataAt + (id - 2) * sector;
      result.set(volume.subarray(start, start + sector), at);
      at += sector;
    }
    return result;
  }

  const files = new Map([['SAVE-A  BIN', 'save-a.bin'], ['SAVE-B  BIN', 'save-b.bin']]);
  const seen = new Set();
  for (const root of directoryEntries(volume.subarray(rootAt, rootAt + entries * entrySize))) {
    if (ascii(root.subarray(0, 11)).toUpperCase() !== 'PHOTOS     ' || !(root[11] & 0x10)) continue;
    const directory = readChain(uint16(root, 26));
    if (!directory?.length) throw new PhotoVolumeError('旧照片目录簇链损坏');
    for (const entry of directoryEntries(directory)) {
      const name = files.get(ascii(entry.subarray(0, 11)).toUpperCase());
      if (!name || entry[11] & 0x10) continue;
      if (seen.has(name)) throw new PhotoVolumeError('旧照片目录含重复的存档文件');
      seen.add(name);
      const length = uint32(entry, 28);
      if (!length) continue;
      const data = readChain(uint16(entry, 26));
      // 单个槽损坏时继续读取另一个，由固件的 A/B 逻辑决定是否可迁移。
      if (data && data.length >= length) archives.set(name, data.subarray(0, length));
    }
  }
  return archives;
}
