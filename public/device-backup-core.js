'use strict';
// 文件与分区校验不依赖 DOM；测试与浏览器共用同一份恢复流程。
(function(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DeviceBackupCore = factory();
})(typeof globalThis === 'object' ? globalThis : this, function() {
  const FORMAT = 'stickmon-device-backup';
  const DEVICE = 'waveshare-amoled-1-8-v2';
  // 管理端历史 slug 不改变备份文件中的规范设备标识。
  function deviceSlugs(configuredSlug) {
    return [...new Set([configuredSlug, DEVICE, 'waves-amoled-1.8'].filter(Boolean))];
  }
  function supportsCombo(combo, configuredSlug) {
    if (combo?.game?.slug !== 'stickmon') return false;
    if (typeof combo.capabilities?.deviceBackup === 'boolean') return combo.capabilities.deviceBackup;
    return deviceSlugs(configuredSlug).includes(combo.device?.slug);
  }
  const TABLE_OFFSET = 0x8000, TABLE_SIZE = 0x1000, NVS_SIZE = 0x6000;
  const MAX_FILE_SIZE = 128 * 1024;
  function requireThat(ok, message) { if (!ok) throw new Error(message); }
  function equal(a, b) { return a.length === b.length && a.every((v, i) => v === b[i]); }
  function canonical(value) {
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
    return JSON.stringify(value);
  }
  function toBase64(bytes) {
    let str = '';
    for (let i = 0; i < bytes.length; i += 4096) str += String.fromCharCode(...bytes.subarray(i, i + 4096));
    return btoa(str);
  }
  function fromBase64(value, size) {
    requireThat(typeof value === 'string' && value.length === 4 * Math.ceil(size / 3) && /^[A-Za-z0-9+/]*={0,2}$/.test(value), '备份中的数据长度或编码错误。');
    let str;
    try { str = atob(value); } catch { throw new Error('备份数据无法解码。'); }
    requireThat(str.length === size, '备份数据长度不符。');
    const bytes = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) bytes[i] = str.charCodeAt(i);
    requireThat(toBase64(bytes) === value, '备份编码不规范。');
    return bytes;
  }
  async function sha256(bytes) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), v => v.toString(16).padStart(2, '0')).join('');
  }
  function parsePartitions(bytes, md5, capacity = 16 * 1024 * 1024) {
    requireThat(bytes instanceof Uint8Array && bytes.length === TABLE_SIZE, '分区表读取不完整。');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const entries = [];
    let ended = false, checked = false;
    for (let at = 0; at < 0xc00; at += 32) {
      const magic = view.getUint16(at, true);
      if (magic === 0xffff) { ended = true; break; }
      if (magic === 0xebeb) {
        requireThat(typeof md5 === 'function' && bytes.subarray(at + 2, at + 16).every(v => v === 255), '分区表校验记录错误。');
        const actual = md5(bytes.slice(0, at));
        const expected = Array.from(bytes.subarray(at + 16, at + 32), v => v.toString(16).padStart(2, '0')).join('');
        requireThat(actual === expected, '设备分区表校验失败。');
        requireThat(bytes.subarray(at + 32, 0xc00).every(v => v === 255), '分区表结尾错误。');
        checked = true; ended = true; break;
      }
      requireThat(magic === 0x50aa, '设备分区表格式无法识别。');
      const labelBytes = bytes.subarray(at + 12, at + 28);
      const zero = labelBytes.indexOf(0);
      const label = String.fromCharCode(...labelBytes.subarray(0, zero < 0 ? 16 : zero));
      const entry = {label, type:bytes[at + 2], subtype:bytes[at + 3], offset:view.getUint32(at + 4, true), size:view.getUint32(at + 8, true), flags:view.getUint32(at + 28, true)};
      requireThat(/^[a-zA-Z0-9_-]+$/.test(label) && !entries.some(e => e.label === label), '分区标签无效或重复。');
      requireThat(entry.offset >= 0x9000 && entry.offset % 4096 === 0 && entry.size > 0 && entry.size % 4096 === 0 && entry.offset + entry.size <= capacity, '分区范围不合法。');
      requireThat(!entries.some(e => entry.offset < e.offset + e.size && e.offset < entry.offset + entry.size), '分区范围重叠，已停止操作。');
      entries.push(entry);
    }
    requireThat(ended && checked && entries.length > 0, '分区表缺少完整性校验，暂不支持。');
    requireThat(!entries.some(e => e.type === 1 && e.subtype === 4), '暂不支持使用 NVS 加密的设备。');
    return entries;
  }
  function parseTable(bytes, md5) {
    const entries = parsePartitions(bytes, md5);
    requireThat(!entries.some(e => e.label === 'gamesave'), '此布局含独立 gamesave 存档，请使用调试包页面的「存档管理」备份或恢复。');
    const nvs = entries.find(e => e.label === 'nvs' && e.type === 1 && e.subtype === 2);
    requireThat(nvs && nvs.offset === 0x9000 && nvs.size === NVS_SIZE && nvs.flags === 0, '此设备的存档分区不属于受支持的微雪 V2 布局。');
    requireThat(entries.some(e => e.type === 1 && e.subtype === 0x82 && e.label === 'resources') && entries.some(e => e.type === 0), '未找到微雪固件所需的资源与应用分区。');
    return nvs;
  }
  function checkNvs(bytes, expectedSize = NVS_SIZE) {
    requireThat(bytes instanceof Uint8Array && bytes.length === expectedSize, '存档分区读取不完整。');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let at = 0; at < bytes.length; at += 4096) {
      const state = view.getUint32(at, true);
      requireThat([0xffffffff, 0xfffffffe, 0xfffffffc, 0xfffffff8].includes(state), '存档分区格式无法识别，可能已加密或损坏。');
      if (state !== 0xffffffff) requireThat([0xff, 0xfe].includes(bytes[at + 8]), '不支持此版本的存档分区。');
    }
  }
  function checkIdentity(chip) {
    requireThat(chip && chip.family === 'ESP32-S3' && chip.flashSize === 16 * 1024 * 1024, '只支持 16 MB 的 ESP32-S3 微雪 V2 设备。');
    requireThat(typeof chip.mac === 'string' && /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(chip.mac) && !['00:00:00:00:00:00','ff:ff:ff:ff:ff:ff'].includes(chip.mac), '设备标识读取失败。');
  }
  async function encode(chip, table, data, md5, now = new Date()) {
    checkIdentity(chip);
    const nvs = parseTable(table, md5); checkNvs(data);
    const body = {format:FORMAT, version:1, game:'stickmon', device:DEVICE, createdAt:now.toISOString(),
      chip:{family:chip.family,mac:chip.mac,flashSize:chip.flashSize},
      table:{offset:TABLE_OFFSET,base64:toBase64(table)}, nvs:{...nvs,base64:toBase64(data)}};
    return {...body,sha256:await sha256(new TextEncoder().encode(canonical(body)))};
  }
  async function decode(text, md5) {
    requireThat(typeof text === 'string' && text.length <= MAX_FILE_SIZE, '备份文件过大。');
    let file;
    try { file = JSON.parse(text); } catch { throw new Error('不是有效的设备备份文件。'); }
    requireThat(file && file.format === FORMAT && file.version === 1 && file.game === 'stickmon' && file.device === DEVICE, '请选择微雪 V2 实体设备的备份文件。');
    const fields = (obj, keys) => obj && !Array.isArray(obj) && Object.keys(obj).sort().join(',') === keys.sort().join(',');
    requireThat(fields(file,['format','version','game','device','createdAt','chip','table','nvs','sha256']) &&
      fields(file.chip,['family','mac','flashSize']) && fields(file.table,['offset','base64']) &&
      fields(file.nvs,['label','type','subtype','offset','size','flags','base64']), '备份结构无法识别。');
    requireThat(typeof file.createdAt === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(file.createdAt) && Number.isFinite(Date.parse(file.createdAt)), '备份时间无效。');
    requireThat(typeof file.sha256 === 'string' && /^[0-9a-f]{64}$/.test(file.sha256), '备份缺少校验信息。');
    checkIdentity(file.chip);
    const {sha256:expected,...body} = file;
    requireThat(await sha256(new TextEncoder().encode(canonical(body))) === expected, '备份文件校验失败，内容可能已损坏。');
    requireThat(file.table && file.table.offset === TABLE_OFFSET && file.nvs, '备份分区信息无效。');
    const table = fromBase64(file.table.base64, TABLE_SIZE);
    const nvs = parseTable(table, md5);
    requireThat(Object.keys(nvs).every(k => nvs[k] === file.nvs[k]), '备份分区信息不一致。');
    const data = fromBase64(file.nvs.base64, nvs.size); checkNvs(data);
    return {file,table,nvs,data};
  }
  async function capture(driver, md5, progress = () => {}) {
    const chip = await driver.identity(); checkIdentity(chip);
    const table = await driver.read(TABLE_OFFSET, TABLE_SIZE);
    const nvs = parseTable(table, md5);
    const data = await driver.read(nvs.offset, nvs.size, progress); checkNvs(data);
    // 再读一次防止不完整传输生成看似有效的备份。
    const verify = await driver.read(nvs.offset, nvs.size);
    requireThat(equal(data, verify), '两次读取内容不一致，请重新备份。');
    return encode(chip, table, data, md5);
  }
  async function prepareRestore(driver, backup, md5) {
    const current = await capture(driver, md5);
    requireThat(current.chip.mac === backup.file.chip.mac, '此备份来自另一台设备，已禁止恢复。');
    requireThat(['offset','size','flags'].every(k => current.nvs[k] === backup.nvs[k]), '设备当前存档分区与备份不兼容。');
    return current;
  }
  async function restore(driver, backup, rollback, md5, progress = () => {}) {
    // 确认期间重新校验设备，防止断线换机或串口切换。
    const current = await prepareRestore(driver, backup, md5);
    requireThat(current.nvs.base64 === rollback.nvs.base64, '设备内容已变化，请重新备份后恢复。');
    await driver.write(backup.nvs.offset, backup.data, progress);
    const readback = await driver.read(backup.nvs.offset, backup.nvs.size);
    requireThat(equal(backup.data, readback), '恢复后的内容校验失败。请保留备份文件，保持设备连接并重新恢复。');
  }
  return {DEVICE,deviceSlugs,supportsCombo,FORMAT,TABLE_OFFSET,TABLE_SIZE,MAX_FILE_SIZE,toBase64,fromBase64,canonical,sha256,equal,parsePartitions,parseTable,checkNvs,checkIdentity,encode,decode,capture,prepareRestore,restore};
});
