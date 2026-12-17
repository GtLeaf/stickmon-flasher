'use strict';
const { createHash } = require('node:crypto');

// v1 固定字段顺序。每份文件按逻辑用途标识，忽略文件名、存储路径和 ZIP 元数据。
// 分区表本身参与哈希，双槽镜像额外保留全部目标分区，不能只比较第一个地址。
function artifactSha256(files) {
  if (!Array.isArray(files) || !files.some(f => f?.key === 'firmware')) return null;
  const manifest = files.find(f => f?.key === 'partitions')?.usbManifest;
  if (manifest && (!Array.isArray(manifest.files) ||
      manifest.files.length + Number(!!manifest.preflight) !== files.length)) return null;
  const entries = [];
  const keys = new Set();
  for (const file of files) {
    if (!file?.key || keys.has(file.key) || !/^[a-f0-9]{64}$/i.test(file.sha256) ||
        !Number.isSafeInteger(file.size) || file.size <= 0 ||
        !(file.offset === null || (Number.isSafeInteger(file.offset) && file.offset >= 0))) return null;
    keys.add(file.key);
    let targets = [];
    if (manifest) {
      const preflight = file.key === 'preflight';
      const entry = preflight ? manifest.preflight : manifest.files?.find(r => r.name === file.file);
      if (!entry || entry.name !== file.file || entry.sha256 !== file.sha256 || entry.size !== file.size ||
          (!preflight && (!Array.isArray(entry.targets) || !entry.targets.length))) return null;
      if (!preflight) targets = [...entry.targets].sort();
    }
    entries.push([file.key, file.offset, file.size, file.sha256.toLowerCase(), targets]);
  }
  entries.sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
  const proof = manifest?.resourceEnvelope;
  const plan = manifest ? [
    manifest.schema, manifest.flashMB, manifest.bootloaderOffset, manifest.partitionsOffset,
    manifest.saveMigration, manifest.saveSchema, manifest.saveVersion,
    proof ? [proof.payload, proof.signature, !!proof.development] : null,
  ] : null;
  return createHash('sha256').update(JSON.stringify(['firmware-v1', entries, plan])).digest('hex');
}

// 历史缺少文件摘要时保留 NULL，不伪造指纹，也不参与去重。
function backfillArtifacts(db) {
  const save = db.prepare('UPDATE firmwares SET artifact_sha256=? WHERE id=?');
  let count = 0;
  for (const row of db.prepare('SELECT id, files FROM firmwares WHERE artifact_sha256 IS NULL').all()) {
    let digest;
    try { digest = artifactSha256(JSON.parse(row.files)); } catch { continue; }
    if (digest) { save.run(digest, row.id); count++; }
  }
  return count;
}

module.exports = { artifactSha256, backfillArtifacts };
