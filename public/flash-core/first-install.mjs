// 微雪首次安装只接受可完整校验的其他布局。这里仅读取设备，不使用原表提供的写入地址。
import * as shared from '../device-backup-core.js';
import * as usb from '../usb-partition-table.js';
import {isPhotoConfig} from './preflight-extract.mjs';
import {oldResourceBlock} from './migration-state.mjs';

const core = shared.default || globalThis.DeviceBackupCore;
const parser = usb.default || globalThis.UsbPartitionTable;
const MB = 1048576;
const sector = 4096;
const decoder = new TextDecoder('latin1');
const marker = /stickmon|state_[ab]\0|save_archive|room_photo|SAVE-[AB]  BIN|save-[ab]\.bin/i;

// 仅供弹窗展示，不输出 NVS 内容、MAC 或整机镜像。
export function partitionSummary(table) {
  const lines = [];
  const view = new DataView(table.buffer,table.byteOffset,table.byteLength);
  for (let at=0; at<0xc00 && view.getUint16(at,true)===0x50aa; at+=32) {
    const label = decoder.decode(table.subarray(at+12,at+28)).split('\0')[0].replace(/[^\w-]/g,'?');
    lines.push(label+'  0x'+view.getUint32(at+4,true).toString(16)+'  '+view.getUint32(at+8,true)/1024+' KiB');
  }
  return lines.join('\n');
}

export async function confirmFirstInstall({io,chip,table,md5,read,confirm,resuming}) {
  const blocked = () => {
    const error = Error('分区异常或可能存在游戏数据，已停止安装。');
    error.partitions = partitionSummary(table);
    throw error;
  };
  // 同时要求 MD5、唯一标签、合法地址/边界和完整的结束填充。无校验的表可能只是写入前缀。
  let entries;
  try {
    entries = core.parsePartitions(table,md5,chip.flashSize);
    parser.parse(table,16,core.TABLE_OFFSET,md5);
  } catch { blocked(); }
  const apps = entries.filter(e=>e.type === 0 && (e.subtype === 0 || (e.subtype >= 16 && e.subtype <= 31)));
  if (!apps.length ||
      entries.some(e=>e.flags || /stickmon|gamesave|photos|brainfs|userdata|resmeta|resources/i.test(e.label))) blocked();

  // 即使原表被另一套固件替换，也要检查固定位置残留的存档、应用描述和相册。
  const areas = new Map([[0x9000,0x6000],[0x620000,0x20000],[0x20000,sector],[0x320000,sector],
    [0x640000,sector],[0x710000,sector],[0xf20000,sector],[0xa30000,sector]]);
  for (const e of entries) {
    if ((e.type === 1 && e.subtype === 2) || e.type === 0) {
      areas.set(e.offset,Math.max(areas.get(e.offset) || 0,e.type === 0 ? sector : e.size));
    }
  }
  if ([...areas.values()].reduce((sum,n)=>sum+n,0) > MB) blocked();
  const inspected = [];
  let appFound = false;
  for (const [at,size] of areas) {
    const data = await read(at,size);
    if (marker.test(decoder.decode(data))) blocked();
    if (apps.some(e=>e.offset === at) && data[0] === 0xe9) appFound = true;
    inspected.push([at,size,md5(data)]);
    if ((at === 0x620000 || at === 0x710000) &&
        ['old','claw'].some(layout=>oldResourceBlock(data,at,layout))) blocked();
  }
  // 初始化中断时，备用槽的旧应用头可能已失效。
  if (!appFound && !resuming) blocked();
  for (const [end,size] of [[0x710000,0xd0000],[0xff0000,0xd0000],[0x1000000,0x5d0000]]) {
    const tail = await read(end-sector,sector);
    if (isPhotoConfig(tail,size)) blocked();
    inspected.push([end-sector,sector,md5(tail)]);
  }

  async function checkDevice() {
    const live = await io.identity();
    if (live.mac !== chip.mac || live.family !== chip.family || live.flashSize !== chip.flashSize ||
        !core.equal(await read(core.TABLE_OFFSET,core.TABLE_SIZE),table)) {
      throw Error('设备或分区表已变化，请重新连接。');
    }
  }
  async function backup(progress=()=>{}) {
    // 按 1 MiB 分段回读并核对设备摘要，整份成功后才生成本地文件。
    await checkDevice();
    const chunks = [];
    for (let at=0;at<chip.flashSize;at+=MB) {
      chunks.push(await read(at,MB,p=>progress(Math.min(99,(at+MB*p/100)*100/chip.flashSize))));
    }
    await checkDevice();
    progress(100);
    return new Blob(chunks,{type:'application/octet-stream'});
  }
  if (await confirm({resuming,backup:resuming ? undefined : backup}) !== true) {
    throw new DOMException('已取消安装。','InstallCancelled');
  }
  await checkDevice();
  // 确认和备份可能耗时较长，写入前核对刚才检查的存档区域。
  for (const [at,size,hash] of inspected) {
    const actual = io.digest ? await io.digest(at,size) : md5(await read(at,size));
    if (actual !== hash) blocked();
  }
}
