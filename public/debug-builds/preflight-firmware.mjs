// 直接运行 StickMon 首次启动迁移预检；WASI 的文件、存档目标和日志均只存在内存中。
import WASI from '../vendor/browser-wasi-shim-0.4.2/wasi.js';
import { File, OpenFile, PreopenDirectory } from '../vendor/browser-wasi-shim-0.4.2/fs_mem.js';

export async function validateRecords(module, blobs, archives, maxSchema, saveVersion) {
  const files = [...blobs, ...archives].map(([name, bytes]) => [name, new File(bytes)]);
  const stderr = new File([]);
  const wasi = new WASI(
    ['save-preflight', String(maxSchema), String(saveVersion), ...blobs.keys()],
    [],
    [new OpenFile(new File([])), new OpenFile(new File([])), new OpenFile(stderr), new PreopenDirectory('.', files)],
    {debug: false},
  );
  const instance = await WebAssembly.instantiate(module, { wasi_snapshot_preview1: wasi.wasiImport });
  if (wasi.start(instance) === 0) return;
  if (new TextDecoder().decode(stderr.data).includes('versions differ')) {
    throw Error('预检程序与目标固件的存档版本不一致。');
  }
  throw Error('固件无法迁移当前玩家存档。请保留原始备份。');
}
