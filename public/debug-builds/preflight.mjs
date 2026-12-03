// 校验旧版微雪 V2 的 NVS 和完整照片分区；任何读取或迁移错误均会阻止写入。
import { nvsGameBlobs, fatArchives } from './preflight-extract.mjs';
import { validateRecords } from './preflight-firmware.mjs';

export async function validatePlayerSource(nvs, photos, maxSchema = 12, saveVersion = 13) {
  if (nvs?.byteLength !== 0x6000 || photos?.byteLength !== 0xd0000) {
    throw Error('NVS 或照片分区长度与微雪 V2 旧布局不符。');
  }
  const blobs = nvsGameBlobs(nvs);
  const archives = fatArchives(photos);
  const url = new URL('./preflight.wasm', import.meta.url);
  url.search = new URL(import.meta.url).search;
  const response = await fetch(url);
  if (!response.ok) throw Error('无法载入固件存档预检程序，请重试。');
  const module = await WebAssembly.compile(await response.arrayBuffer());
  await validateRecords(module, blobs, archives, maxSchema, saveVersion);
}
