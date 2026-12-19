// 设备检测和首次安装共用原机分区表判断。只看分区结构，不从原机表获取写入地址。
import * as shared from '../device-backup-core.js';
import * as usb from '../usb-partition-table.js';
import {sdgoodsDynamicSlots} from './sdgoods-slots.mjs';
import {layoutFor} from './save-core.mjs';

const core = shared.default || globalThis.DeviceBackupCore;
const parser = usb.default || globalThis.UsbPartitionTable;
const MB = 1048576;

function unsafeEntry({type,subtype,flags,label,offset}) {
  // ESP-IDF 允许普通数据分区只读。加密、未知标记以及不合法的只读组合仍然拒绝。
  const readOnly = flags === 2 && type === 1 && subtype !== 0 && subtype !== 3;
  if (flags && !readOnly) return true;
  // 其他固件也常用 resources 等通用名称，结合已发布布局的地址判断。
  return /stickmon|gamesave|brainfs|resmeta/i.test(label) ||
    (/resources/i.test(label) && [0x620000,0x710000].includes(offset)) ||
    (/photos|userdata/i.test(label) && [0x640000,0xf20000,0x1e20000].includes(offset));
}

// 只读检测允许展示缺少 MD5 的历史表，但绝不将这类表用于覆盖安装。
export function inspectSourceTable(table,chip,md5) {
  const capacity = chip.flashSize / MB;
  const supported = chip.family === 'ESP32-S3' && (capacity === 16 || capacity === 32);
  let entries, dynamicSlots = false;
  try {
    entries = parser.parse(table,capacity,core.TABLE_OFFSET,md5);
  } catch (error) {
    // 谷仓的零长度槽仅在整张表通过专用格式校验时有效。通过后走相同的确认流程。
    entries = supported && capacity === 32 && sdgoodsDynamicSlots(table,md5);
    if (!entries) throw error;
    dynamicSlots = true;
  }
  const checked = new DataView(table.buffer,table.byteOffset,table.byteLength).getUint16(entries.length*32,true) === 0xebeb;
  const layout = layoutFor(entries);
  const hasApp = entries.some(e=>e.type === 0 && (e.subtype === 0 || (e.subtype >= 16 && e.subtype <= 31)));
  let other = false;
  if (supported && checked && !layout && hasApp && !entries.some(unsafeEntry)) {
    try {
      // 另外校验分区名、唯一性和 NVS 加密。零长度插件槽已在上面完整校验。
      if (!dynamicSlots) core.parsePartitions(table,md5,chip.flashSize);
      other = true;
    } catch { /* 可显示分区详情，不允许覆盖。 */ }
  }
  const labels = {new:'StickMon 独立存档分区',sdAligned:'StickMon 独立存档分区',
    sd16:'StickMon 旧 userdata 布局',sd32:'StickMon 旧 userdata 布局'};
  return {entries,checked,other,description:other ? '其他固件' : labels[layout] || parser.describe(entries)};
}
