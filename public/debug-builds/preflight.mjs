// 按旧固件的 save_archive 标记选择游戏存档来源。相册始终按原始字节备份和搬移。
import { nvsGameBlobs, fatArchives, PhotoVolumeError } from './preflight-extract.mjs';
import { validateRecords } from './preflight-firmware.mjs';

export async function validatePlayerSource(nvs, photos, maxSchema = 12, saveVersion = 13, namespace = 'stickmon') {
  if (nvs?.byteLength !== 0x6000 || photos?.byteLength !== 0xd0000) {
    throw Error('NVS 或照片分区长度与迁移布局不符。');
  }
  const blobs = nvsGameBlobs(nvs, namespace);
  const usesArchive = blobs.has('save_archive');
  let archives = new Map();
  let photoWarning;
  try {
    const files = fatArchives(photos);
    if (usesArchive) archives = files;
  } catch (error) {
    if (usesArchive || !(error instanceof PhotoVolumeError)) throw error;
    photoWarning = '旧相册未通过校验，照片可能无法打开。原始相册已包含在迁移前备份中，请保留备份。';
  }
  const url = new URL('./preflight.wasm', import.meta.url);
  url.search = new URL(import.meta.url).search;
  const response = await fetch(url);
  if (!response.ok) throw Error('无法载入固件存档预检程序，请重试。');
  const module = await WebAssembly.compile(await response.arrayBuffer());
  await validateRecords(module, blobs, archives, maxSchema, saveVersion);
  return {photoWarning};
}
