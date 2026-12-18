'use strict';
const {createHash} = require('node:crypto');
const {table,liteEntries} = require('./device-backup-fixtures');

// 用户反馈的微雪出厂布局。分区摘要没有 flags，覆盖普通和只读两种 NVS。
function waveshareFactory(flags=0) {
  return [
    {label:'nvsfactory',type:1,subtype:2,offset:0x9000,size:200*1024,flags},
    {label:'nvs',type:1,subtype:2,offset:0x3b000,size:840*1024},
    {label:'otadata',type:1,subtype:0,offset:0x10d000,size:8192},
    {label:'phy_init',type:1,subtype:1,offset:0x10f000,size:4096},
    {label:'model',type:1,subtype:0x82,offset:0x110000,size:960*1024},
    {label:'factory',type:0,subtype:0,offset:0x200000,size:8192*1024},
    {label:'storage',type:1,subtype:0x82,offset:0xa00000,size:6144*1024},
  ];
}

// SDGOODS/SDGOODS-ESP32S3 @ dae4676，按 platform/partitions.csv 生成单应用出厂表。
// 与 platform/prebuilt/partition-table.bin 逐字节对应，不依赖本机的官方仓库。
function sdgoodsFactory() {
  const bytes=table([
    {label:'nvs',type:1,subtype:2,offset:0x9000,size:0x6000},
    {label:'phy_init',type:1,subtype:1,offset:0xf000,size:0x1000},
    {label:'launcher',type:0,subtype:0,offset:0x10000,size:0xfe0000},
    {label:'pt_bak',type:1,subtype:6,offset:0xff0000,size:0x1000},
    {label:'otadata',type:1,subtype:0,offset:0xff1000,size:0x2000},
    {label:'appdata',type:1,subtype:0x81,offset:0x1000000,size:0x1000000},
  ]);
  const hash=createHash('sha256').update(bytes.subarray(0,0xc00)).digest('hex');
  if (hash!=='f2548949a59fb1fdce838919394de7c90b997e0819d97bdd7136a231452292cd') {
    throw Error('谷仓测试分区表与官方出厂表不一致');
  }
  return bytes;
}

// 按谷仓 SDK 多应用设计模拟装有一个插件的机器。1.0 固定四槽，2.0 未分配槽大小为零。
function sdgoodsPlugins(dynamic) {
  const slots=Array.from({length:dynamic ? 16 : 4},(_,i)=>({
    label:'ota_'+i,type:0,subtype:0x10+i,
    offset:0x320000+(dynamic ? 0 : i*0x300000),size:dynamic && i>0 ? 0 : 0x300000,
  }));
  return table([
    {label:'nvs',type:1,subtype:2,offset:0x9000,size:0x6000},
    {label:'phy_init',type:1,subtype:1,offset:0xf000,size:0x1000},
    {label:'launcher',type:0,subtype:0,offset:0x10000,size:0x300000},
    {label:'otadata',type:1,subtype:0,offset:0x310000,size:0x2000},
    ...slots,
    ...(dynamic ? [{label:'pt_bak',type:1,subtype:6,offset:0xff0000,size:0x1000}] : []),
    {label:'appdata',type:1,subtype:0x81,offset:0x1000000,size:0x1000000},
  ]);
}

function targetEntries(sdgoods) {
  const entries=liteEntries('new');
  if (sdgoods) {
    entries.find(e=>e.label==='resources').size+=0x1000000;
    entries.find(e=>e.label==='coredump').offset+=0x1000000;
  }
  return entries;
}

module.exports={waveshareFactory,sdgoodsFactory,sdgoodsPlugins,targetEntries};

// 主站浏览器用例与 Node 测试使用同一份原机和目标布局。
if (require.main===module) {
  const device=process.argv[2];
  if (!['sdgoods','waveshare-v2'].includes(device)) throw Error('未知测试机型');
  const sd=device==='sdgoods';
  const layout=process.argv[3];
  const source=sd ? {factory:sdgoodsFactory, fixed:()=>sdgoodsPlugins(false),
    dynamic:()=>sdgoodsPlugins(true)}[layout]() : table(waveshareFactory(2));
  const entries=targetEntries(sd);
  console.log(JSON.stringify({layout,source:[...source],target:[...table(entries).subarray(0,0xc00)],
    resourceSize:entries.find(e=>e.label==='resources').size}));
}
