// 谷仓 2.0 未分配的插件槽是零长度占位项。仅原机识别允许这种完整布局，
// 不改变固件包、存档备份及恢复的分区规则。返回值只用于读取，不提供写入地址。
const fixed = [
  ['nvs',1,2,0x9000,0x6000],
  ['phy_init',1,1,0xf000,0x1000],
  ['launcher',0,0,0x10000,0x300000],
  ['otadata',1,0,0x310000,0x2000],
  ['pt_bak',1,6,0xff0000,0x1000],
  ['appdata',1,0x81,0x1000000,0x1000000],
];
const slots = 16;
const erased = bytes => bytes.every(b=>b===255);

export function sdgoodsDynamicSlots(table,md5) {
  if (table.length !== 4096) return;
  const view = new DataView(table.buffer,table.byteOffset,table.byteLength);
  const end = (fixed.length+slots)*32;
  if (view.getUint16(end,true)!==0xebeb || !erased(table.subarray(end+2,end+16)) ||
      !erased(table.subarray(end+32))) return;
  const hash = Array.from(table.subarray(end+16,end+32),b=>b.toString(16).padStart(2,'0')).join('');
  if (md5(table.subarray(0,end))!==hash) return;

  const entries = new Map();
  for (let i=0; i<end; i+=32) {
    if (view.getUint16(i,true)!==0x50aa || view.getUint32(i+28,true)!==0) return;
    const label = String.fromCharCode(...table.subarray(i+12,i+28)).replace(/\0+$/,'');
    if (entries.has(label)) return;
    entries.set(label,{label,type:table[i+2],subtype:table[i+3],flags:0,
      offset:view.getUint32(i+4,true),size:view.getUint32(i+8,true)});
  }
  for (const [label,type,subtype,offset,size] of fixed) {
    const e = entries.get(label);
    if (!e || e.type!==type || e.subtype!==subtype || e.offset!==offset || e.size!==size) return;
  }
  for (let i=0; i<slots; i++) {
    const e = entries.get('ota_'+i);
    if (!e || e.type!==0 || e.subtype!==0x10+i || e.offset%0x10000 || e.size%4096 ||
        e.offset<0x320000 || e.offset+e.size>0xff0000 || (!e.size && e.offset!==0x320000)) return;
  }
  // 槽号与物理顺序可能不同，按地址核对所有实际占用的区间。
  const used = [...entries.values()].filter(e=>e.size).sort((a,b)=>a.offset-b.offset);
  if (used.some((e,i)=>i && e.offset<used[i-1].offset+used[i-1].size)) return;
  // 保留空槽，检测报告和表尾校验记录的位置均按原表计数。
  return [...entries.values()];
}
