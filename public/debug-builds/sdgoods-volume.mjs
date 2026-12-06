// 谷仓旧 userdata 为 LittleFS。固件使用的文件系统库先在内存生成相册，
// 再附上 ESP-IDF 4 KiB 扇区磨损均衡头，原始备份始终保留。
import WASI from '../vendor/browser-wasi-shim-0.4.2/wasi.js';
import {File, OpenFile, PreopenDirectory} from '../vendor/browser-wasi-shim-0.4.2/fs_mem.js';
import {idfCrc} from './preflight-extract.mjs';

const sector = 4096;
const photoBytes = 0xd0000;

function setHeader(bytes, fields, payloadSize) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  bytes.fill(0, 0, payloadSize);
  for (const [index,value] of fields.entries()) view.setUint32(4*index, value, true);
  view.setUint32(payloadSize, idfCrc(bytes.subarray(0,payloadSize)), true);
}

export async function convertSdgoodsPhotos(userdata, module) {
  if (![0xc0000,0x1c0000].includes(userdata.length)) throw Error('谷仓用户区容量异常。');
  const image = new Uint8Array(photoBytes).fill(255);
  if (userdata.every(byte=>byte===255)) return image;
  if (!module) {
    const url = new URL('./sdgoods-volume.wasm',import.meta.url);
    url.search = new URL(import.meta.url).search;
    const response = await fetch(url);
    if (!response.ok) throw Error('无法加载谷仓相册转换程序。');
    module = await WebAssembly.compile(await response.arrayBuffer());
  }
  const fat = new File([]);
  const directory = new PreopenDirectory('.', [['userdata.bin',new File(userdata)],['fat.bin',fat]]);
  const wasi = new WASI(['convert'],[],[new OpenFile(new File([])),new OpenFile(new File([])),
    new OpenFile(new File([])),directory],{debug:false});
  const instance = await WebAssembly.instantiate(module,{wasi_snapshot_preview1:wasi.wasiImport});
  if (wasi.start(instance)!==0 || fat.data.length !== photoBytes-4*sector) {
    throw Error('谷仓旧用户区无法完整转换：请保留备份，检查文件或相册容量。');
  }
  image.set(fat.data,sector); // 第一扇区是磨损均衡的空闲扇区。
  const state = image.subarray(-3*sector,-2*sector);
  setHeader(state,[0,fat.data.length/sector+1,0,0,16,sector,2,1],60);
  image.set(state,photoBytes-2*sector);
  const config = image.subarray(-sector);
  setHeader(config,[0,photoBytes,sector,sector,16,16,2,32],32);
  config.fill(0,36,48);
  return image;
}
