// v23 及更早的标签页仍从此地址导入。旧驱动无法检查设备布局。
import * as current from './package-v2.mjs';

export function validateManifest(manifest) {
  if (manifest?.schema !== 1) throw Error('请刷新调试固件网页，再使用支持存档迁移的刷机工具。');
  return current.validateManifest(manifest);
}

export function resolveParts(manifest, bytes, md5) {
  validateManifest(manifest);
  return current.resolveParts(manifest, bytes, md5);
}
