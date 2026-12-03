// 上传与发布时使用浏览器同一套 USB 地址解析，输入为已核对 SHA256 的原始分区表。
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolveParts } from '../public/debug-builds/package-v2.mjs';

try {
  const { manifest, table } = JSON.parse(readFileSync(0, 'utf8'));
  resolveParts(manifest, Buffer.from(table, 'base64'), bytes => createHash('md5').update(bytes).digest('hex'));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
