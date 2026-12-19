// 首次安装只接受可完整校验的其他布局。这里仅读取设备，不使用原表提供的写入地址。
import * as shared from '../device-backup-core.js';
import {inspectSourceTable} from './source-table.mjs';

const core = shared.default || globalThis.DeviceBackupCore;
const MB = 1048576;
const decoder = new TextDecoder('latin1');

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
  let other = false;
  try { other = inspectSourceTable(table,chip,md5).other; }
  catch { /* 分区表损坏时与受保护布局一样，展示原机分区摘要。 */ }
  if (!other) {
    const error = Error('分区异常或可能存在游戏数据，已停止安装。');
    error.partitions = partitionSummary(table);
    throw error;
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
}
