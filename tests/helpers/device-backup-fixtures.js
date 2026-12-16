'use strict';
const crypto = require('node:crypto');
const {crc32} = require('node:zlib');
const C = require('../../public/device-backup-core');
const md5 = bytes => crypto.createHash('md5').update(bytes).digest('hex');
function table(entries = [
  {label:'nvs',type:1,subtype:2,offset:0x9000,size:0x6000},
  {label:'otadata',type:1,subtype:0,offset:0xf000,size:0x2000},
  {label:'phy_init',type:1,subtype:1,offset:0x11000,size:0x1000},
  {label:'ota_0',type:0,subtype:0x10,offset:0x20000,size:0x300000},
  {label:'ota_1',type:0,subtype:0x11,offset:0x320000,size:0x300000},
  {label:'resources',type:1,subtype:0x82,offset:0x620000,size:0x400000},
]) {
  const bytes = new Uint8Array(4096).fill(255), view = new DataView(bytes.buffer);
  entries.forEach((entry,i) => {
    const at = i * 32;view.setUint16(at,0x50aa,true);bytes[at+2]=entry.type;bytes[at+3]=entry.subtype;
    view.setUint32(at+4,entry.offset,true);view.setUint32(at+8,entry.size,true);
    bytes.fill(0,at+12,at+28);bytes.set(Buffer.from(entry.label),at+12);view.setUint32(at+28,entry.flags||0,true);
  });
  const at = entries.length * 32;view.setUint16(at,0xebeb,true);
  bytes.set(Buffer.from(md5(bytes.subarray(0,at)),'hex'),at+16);
  return bytes;
}
function nvs(marker = 42) {
  const bytes = new Uint8Array(0x6000).fill(255);
  new DataView(bytes.buffer).setUint32(0,0xfffffffe,true);
  bytes[8]=0xfe;bytes[128]=marker;
  return bytes;
}
function device() {
  return {
    chip:{family:'ESP32-S3',mac:'12:34:56:78:9a:bc',flashSize:16*1024*1024},table:table(),data:nvs(),writes:[],reads:[],writeStarted:false,
    async identity() {return {...this.chip};},
    async read(offset,size) {
      this.reads.push({offset,size});
      if(offset===0x8000 && size===4096) return this.table.slice();
      if(offset===0x9000 && size===0x6000) return this.data.slice();
      throw Error('测试拦截：访问存档以外的地址');
    },
    async write(offset,data) {this.writeStarted=true;this.writes.push({offset,size:data.length});this.data=data.slice();},
    async close() {return {resetFailed:false};},
  };
}
async function rehash(file) {
  const {sha256,...body}=file;
  return {...body,sha256:await C.sha256(new TextEncoder().encode(C.canonical(body)))};
}
function liteEntries(layout) {
  const entry = (label,type,subtype,offset,size) => ({label,type,subtype,offset,size});
  const common = [
    entry('nvs',1,2,0x9000,0x6000),
    entry('otadata',1,0,0xf000,0x2000),
    entry('phy_init',1,1,0x11000,0x1000),
    entry('ota_0',0,0x10,0x20000,0x300000),
    entry('ota_1',0,0x11,0x320000,0x300000),
  ];
  const user = layout === 'new' ? [
    entry('gamesave',1,2,0x620000,0x20000),
    entry('photos',1,0x81,0x640000,0xd0000),
    entry('resources',1,0x82,0x710000,0x8e0000),
  ] : [
    entry('resources',1,0x82,0x620000,0x900000),
    entry('photos',1,0x81,0xf20000,0xd0000),
  ];
  return [...common,...user,entry('coredump',1,3,0xff0000,0x10000)];
}

function legacyNvs(key, value, namespace='stickmon') {
  // 构造指定游戏命名空间下的一条旧版 NVS blob。
  const span = 1 + Math.ceil(value.length / 32);
  const nvs = Buffer.alloc(0x6000,255);
  nvs.writeUInt32LE(0xfffffffe,0); nvs[8]=0xfe;
  nvs.writeUInt32LE(crc32(nvs.subarray(4,28),0xffffffff),28);
  for (const [slot,ns,type,entrySpan,name] of [[0,0,1,1,namespace],[1,3,0x41,span,key]]) {
    const offset=64+slot*32, entry=nvs.subarray(offset,offset+32);
    entry.set([ns,type,entrySpan]); entry.fill(0,8,24); entry.write(name,8);
    if (slot===0) entry[24]=3;
    else {
      nvs.set(value,offset+32);
      entry.writeUInt16LE(value.length,24); entry.writeUInt32LE(crc32(value,0xffffffff),28);
    }
    entry.writeUInt32LE(crc32(Buffer.concat([entry.subarray(0,4),entry.subarray(8)]),0xffffffff),4);
  }
  for (let i=0; i<1+span; i++) nvs[32+(i>>2)] &= ~(1<<(2*(i%4)));
  return nvs;
}

function clawTable() {
  return table([...liteEntries('old').slice(0,5),
    {label:'resources',type:1,subtype:0x82,offset:0x620000,size:0x400000},
    {label:'coredump',type:1,subtype:3,offset:0xa20000,size:0x10000},
    {label:'brainfs',type:1,subtype:0x81,offset:0xa30000,size:0x5d0000},
  ]);
}
module.exports={table,nvs,md5,device,rehash,liteEntries,legacyNvs,clawTable};
