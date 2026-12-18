// 首次安装只接受可完整校验的其他布局。这里仅读取设备，不使用原表提供的写入地址。
import * as shared from '../device-backup-core.js';
import * as usb from '../usb-partition-table.js';
import {isPhotoConfig} from './preflight-extract.mjs';
import {sdgoodsDynamicSlots} from './sdgoods-slots.mjs';
import {oldResourceBlock} from './migration-state.mjs';

const core = shared.default || globalThis.DeviceBackupCore;
const parser = usb.default || globalThis.UsbPartitionTable;
const MB = 1048576;
const sector = 4096;
const scanBlock = 256 * 1024;
const photoEnds = [[0x710000,0xd0000],[0xff0000,0xd0000],[0x1000000,0x5d0000]];
const decoder = new TextDecoder('latin1');
const marker = /stickmon|SVC2[\s\S]{12}NOMS|SMPH\x01\x00\x2c\x00|state_[ab]\0|save_archive|room_photo|SAVE-[AB]  BIN|save-[ab]\.bin/i;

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

function unsafeEntry({type,subtype,flags,label,offset}) {
  // ESP-IDF 允许普通数据分区只读。加密、未知标记以及不合法的只读组合仍然拒绝。
  const readOnly = flags === 2 && type === 1 && subtype !== 0 && subtype !== 3;
  if (flags && !readOnly) return true;
  // 其他固件也常用 resources 等通用名称，结合已发布布局的地址判断。
  return /stickmon|gamesave|brainfs|resmeta/i.test(label) ||
    (/resources/i.test(label) && [0x620000,0x710000].includes(offset)) ||
    (/photos|userdata/i.test(label) && [0x640000,0xf20000,0x1e20000].includes(offset));
}

function inspectionRanges(entries,sdgoods) {
  // 除原表声明的全部 NVS 和应用头，还要查旧表被替换后可能残留的游戏数据。
  const areas = [[0x9000,0x6000],[0x620000,0x20000],[0x20000,sector],[0x320000,sector],
    [0x640000,sector],[0x710000,sector],[0xf20000,sector],[0xa30000,sector]];
  // 谷仓历史两种布局的 userdata 和 resmeta 都在新资源范围内，整段检查。
  if (sdgoods) areas.push([0xf20000,0xd0000],[0x1e20000,0x1d0000]);
  for (const [end] of photoEnds) areas.push([end-sector,sector]);
  for (const e of entries) {
    if (e.type === 1 && e.subtype === 2) areas.push([e.offset,e.size]);
    if (e.type === 0) areas.push([e.offset,sector]);
  }
  // 地址和大小已校验，合并重叠或相邻的区间，每个扇区只检查一次。
  const ranges = [];
  for (const [at,size] of areas.sort(([a],[b])=>a-b)) {
    const last = ranges.at(-1);
    if (last && at <= last[1]) last[1] = Math.max(last[1],at+size);
    else ranges.push([at,at+size]);
  }
  return ranges;
}

export async function confirmFirstInstall({io,chip,table,md5,read,confirm,resuming,progress=()=>{}}) {
  const blocked = () => {
    const error = Error('分区异常或可能存在游戏数据，已停止安装。');
    error.partitions = partitionSummary(table);
    throw error;
  };
  // 同时要求 MD5、唯一标签、合法地址/边界和完整的结束填充。无校验的表可能只是写入前缀。
  const sdgoods = chip.flashSize === 32*MB;
  let entries;
  try {
    entries = core.parsePartitions(table,md5,chip.flashSize);
    parser.parse(table,chip.flashSize/MB,core.TABLE_OFFSET,md5);
  } catch {
    entries = sdgoods && sdgoodsDynamicSlots(table,md5);
    if (!entries) blocked();
  }
  const apps = entries.filter(e=>e.type === 0 && (e.subtype === 0 || (e.subtype >= 16 && e.subtype <= 31)));
  if (!apps.length || entries.some(unsafeEntry)) blocked();

  const ranges = inspectionRanges(entries,sdgoods);
  const total = ranges.reduce((sum,[start,end])=>sum+end-start,0);
  const inspected = [];
  // 谷仓历史用户区合计超过 2 MiB。整块为空时用设备摘要确认，避免通过串口传输空数据。
  const blankHash = sdgoods && io.digest ? md5(new Uint8Array(scanBlock).fill(255)) : null;
  let appFound = false;
  let done = 0, lastPercent = 0;
  function advance(bytes) {
    const percent = Math.min(99,Math.floor(bytes*100/total));
    if (percent > lastPercent) {
      lastPercent = percent;
      progress(percent);
    }
  }
  for (const [start,end] of ranges) {
    let tail = '';
    for (let at=start; at<end; at+=scanBlock) {
      const size = Math.min(scanBlock,end-at);
      if (blankHash && size===scanBlock && await io.digest(at,size)===blankHash) {
        inspected.push([at,size,blankHash]);
        tail = '';
        done += size;
        advance(done);
        continue;
      }
      const data = await read(at,size,p=>advance(done+size*p/100));
      const text = tail + decoder.decode(data);
      if (marker.test(text)) blocked();
      // 保留超过最长存档标记的尾部，避免漏掉跨块、跨相邻分区的标记。
      tail = text.slice(-32);
      const contains = address => address >= at && address < at+size;
      if (apps.some(e=>contains(e.offset) && data[e.offset-at] === 0xe9)) appFound = true;
      // 分块边界和检测位置都按扇区对齐，合并后仍按原绝对地址检查。
      for (const address of [0x620000,0x710000]) {
        if (contains(address) && ['old','claw'].some(layout=>
          oldResourceBlock(data.subarray(address-at),address,layout))) blocked();
      }
      for (const [endAddress,length] of photoEnds) {
        if (contains(endAddress-sector) &&
            isPhotoConfig(data.subarray(endAddress-sector-at,endAddress-at),length)) blocked();
      }
      inspected.push([at,size,md5(data)]);
      done += size;
      advance(done);
    }
  }
  // 初始化中断时，备用槽的旧应用头可能已失效。
  if (!appFound && !resuming) blocked();
  progress(100);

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
