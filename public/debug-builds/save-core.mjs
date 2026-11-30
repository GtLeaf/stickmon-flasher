// 只根据实物分区表和已知布局确定读写地址。备份文件没有可执行的地址列表。
import * as shared from '../device-backup-core.js';
const core = shared.default || globalThis.DeviceBackupCore;
const MB = 1048576;
const profiles = [
  {device:'sdgoods', label:'userdata', offset:0xf20000, size:0xc0000, resources:0x900000},
  {device:'sdgoods', label:'userdata', offset:0x1e20000, size:0x1c0000, resources:0x1800000},
  {device:'waveshare-v2', label:'photos', offset:0xf20000, size:0xd0000, resources:0x900000},
  {device:'waveshare-v2', label:'brainfs', offset:0xa30000, size:0x5d0000, resources:0x400000},
];

function validateChip(chip, device) {
  const capacity = device === 'waveshare-v2' ? 16 : device === 'sdgoods' ? 32 : 0;
  if (!capacity || chip?.family !== 'ESP32-S3' || chip.flashSize !== capacity * MB ||
      !/^(?:[\da-f]{2}:){5}[\da-f]{2}$/.test(chip.mac) ||
      ['00:00:00:00:00:00','ff:ff:ff:ff:ff:ff'].includes(chip.mac)) {
    throw Error('设备型号或 Flash 容量与所选设备不符。');
  }
}
function areasFor(chip, device, table, md5, legacy) {
  validateChip(chip,device);
  if (legacy) return [core.parseTable(table,md5)];
  const entries = core.parsePartitions(table,md5,chip.flashSize);
  const area = (label, subtype, offset, size) => entries.find(e => e.label === label &&
    e.type === 1 && e.subtype === subtype && e.offset === offset && e.size === size && !e.flags);
  const nvs = area('nvs',2,0x9000,0x6000);
  const round = device === 'sdgoods';
  for (const p of profiles) {
    if (device !== p.device || !area('resources',round ? 0x83 : 0x82,0x620000,p.resources)) continue;
    const user = area(p.label,round ? 0x83 : 0x81,p.offset,p.size);
    if (nvs && user && entries.some(e => e.type === 0 && e.label === 'ota_0')) return [user,nvs];
  }
  throw Error('设备分区布局无法识别，已停止操作。');
}
async function inspect(io,device,md5,legacy=false) {
  const chip = await io.identity();
  validateChip(chip,device);
  const table = await io.read(core.TABLE_OFFSET,core.TABLE_SIZE);
  return {chip,table,areas:areasFor(chip,device,table,md5,legacy)};
}
function stage(progress,label,start,size,total) {
  return (percent=0) => progress(label, Math.floor((start + size * percent / 100) * 100 / total));
}
async function digest(body) {
  return core.sha256(new TextEncoder().encode(core.canonical(body)));
}
export async function capture(io,device,md5,progress=()=>{}) {
  const {chip,table,areas} = await inspect(io,device,md5);
  const body = {format:core.FORMAT,version:2,game:'stickmon',device,chip,
    createdAt:new Date().toISOString(),table:core.toBase64(table),partitions:{}};
  const total = 2 * areas.reduce((sum,p)=>sum+p.size,0);
  let done = 0;
  for (const p of areas) {
    const read = async label => {
      const report = stage(progress,label+' '+p.label,done,p.size,total);
      report();
      const bytes = await io.read(p.offset,p.size,report);
      if (bytes.length !== p.size) throw Error('分区读取不完整，请重新连接。');
      done += p.size;
      return bytes;
    };
    const data = await read('读取');
    if (p.label === 'nvs') core.checkNvs(data);
    if (!core.equal(data,await read('校验'))) throw Error('两次读取校验不一致，请重试。');
    body.partitions[p.label] = core.toBase64(data);
  }
  return {...body,sha256:await digest(body)};
}
export async function decodeBackup(blob,device,md5) {
  if (!blob.size || blob.size > 9*MB) throw Error('备份文件大小无效。');
  const text = await blob.text();
  let file;
  try { file = JSON.parse(text); } catch { throw Error('无法读取此备份文件。'); }
  if (file?.version === 1 && device === 'waveshare-v2') {
    const old = await core.decode(text,md5);
    return {chip:file.chip,device,createdAt:file.createdAt,legacy:true,areas:[old.nvs],data:[old.data]};
  }
  if (file?.format !== core.FORMAT || file.version !== 2 || file.game !== 'stickmon' || file.device !== device ||
      typeof file.createdAt !== 'string' || !Number.isFinite(Date.parse(file.createdAt))) throw Error('请选择当前设备的 StickMon 备份。');
  const {sha256,...body} = file;
  if (await digest(body) !== sha256) throw Error('备份文件校验失败。');
  const areas = areasFor(file.chip,device,core.fromBase64(file.table,core.TABLE_SIZE),md5,false);
  if (Object.keys(file.partitions || {}).length !== areas.length) throw Error('备份分区不完整。');
  const data = areas.map(p=>core.fromBase64(file.partitions[p.label],p.size));
  core.checkNvs(data[areas.findIndex(p=>p.label==='nvs')]);
  return {device,chip:file.chip,createdAt:file.createdAt,areas,data};
}
export async function checkRestore(io,backup,md5) {
  const {chip,areas} = await inspect(io,backup.device,md5,backup.legacy);
  if (chip.mac !== backup.chip.mac) throw Error('备份来自另一台设备，请连接原设备。');
  if (areas.some((p,i)=>p.label !== backup.areas[i].label || p.offset !== backup.areas[i].offset ||
      p.size !== backup.areas[i].size)) throw Error('分区布局不匹配，请先刷回备份时的布局。');
  return areas;
}
export async function restore(io,backup,md5,progress=()=>{}) {
  // 确认后重新检查，并且只使用设备端识别出的范围。最后写入引用照片和扩容数据的主存档。
  const areas = await checkRestore(io,backup,md5);
  if (backup.data.length !== areas.length || areas.some((p,i) =>
      !(backup.data[i] instanceof Uint8Array) || backup.data[i].length !== p.size)) {
    throw Error('恢复数据与当前分区大小不符。');
  }
  const total = 2*areas.reduce((sum,p)=>sum+p.size,0);
  let done = 0;
  for (const [i,p] of areas.entries()) {
    const data = backup.data[i];
    const writing = stage(progress,'写入 '+p.label,done,p.size,total);
    writing();
    await io.write(p.offset,data,writing);
    done += p.size;
    const verifying = stage(progress,'回读校验 '+p.label,done,p.size,total);
    verifying();
    if (!core.equal(data,await io.read(p.offset,p.size,verifying))) throw Error('恢复后的回读校验失败，请重新连接并恢复。');
    done += p.size;
  }
}
