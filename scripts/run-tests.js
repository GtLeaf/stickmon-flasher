#!/usr/bin/env node
'use strict';
/**
 * 分层测试运行器：日常小改动用短窗口验证，发布前仍跑全量。
 *
 *   node scripts/run-tests.js smoke   # 纯函数与轻 API，沙箱实测约 15 秒
 *   node scripts/run-tests.js fast    # smoke + 账号/发布/OTA/刷机核心链路，正常多核机器约 1 分钟
 *   pnpm test                         # 全量回归（含断电恢复与设备迁移矩阵），发布前必跑
 *
 * 分层依据是各文件实测耗时与改动相关性，不是用例价值高低。
 * 注意沙箱耗时不可用作分层依据：1 核沙箱持续负载会降速（实测长跑后 CPU 基准慢 8 倍以上），
 * 单独跑只需 1 秒的用例在套件里可能计时膨胀到几十秒，且每次落在不同文件上。
 * 因此沙箱日常验证用 smoke + 按需单文件，fast/full 的耗时以正常开发机为准。
 *
 * 维护约定：
 *   - 新增测试文件无需登记，自动进入 pnpm test 全量层；
 *     若它覆盖高频改动面且耗时短，可追加到下面清单进入 fast/smoke。
 *   - 清单内文件被改名或删除时立即报错，防止分组悄悄失效。
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');

// 纯函数与轻 API：分区偏移、manifest、备份校验、NVS 解析、静态产物
const smoke = [
  'boot-check',
  'firmware-layout',
  'flasher-manifest',
  'partition-import',
  'simulators',
  'device-backup',
  'device-backup-zip',
  'device-diagnostics',
  'debug-monitor',
  'debug-preflight',
  'debug-preflight-extract',
  'debug-download',
  'debug-build-package',
  'debug-builds-catalog',
  'migration-state',
  'storage-backup',
  'sdgoods-resource-check',
  'web-assets',
];

// 业务安全核心：账号口令/会话、内测发布状态机、OTA 签名、刷机链路
// firmware-upload 不在此层：其对象存储 ZIP 用例在沙箱长窗口下耗时会从 2s 膨胀到 70s，
// 上传链路改动请单独跑 node --test tests/firmware-upload.test.js 或直接全量。
const fast = [
  ...smoke,
  'accounts',
  'firmware-release',
  'ota',
  'debug-save',
  'debug-publish',
  'debug-flash',
  'device-backup-driver',
];

const group = process.argv[2];
const groups = { smoke, fast };
if (!Object.hasOwn(groups, group)) {
  console.error('用法: node scripts/run-tests.js <smoke|fast>（全量回归请用 pnpm test）');
  process.exit(2);
}

const files = groups[group].map(name => {
  const file = path.join(root, 'tests', `${name}.test.js`);
  if (!fs.existsSync(file)) {
    console.error(`[run-tests] 分组清单中的测试文件不存在: tests/${name}.test.js`);
    console.error('[run-tests] 请同步更新 scripts/run-tests.js 的分组，避免该层漏测。');
    process.exit(2);
  }
  return file;
});

// 未列入本层的文件只提示不报错：它们仍由 pnpm test 全量覆盖
const inGroup = new Set(groups[group]);
const rest = fs.readdirSync(path.join(root, 'tests'))
  .filter(name => name.endsWith('.test.js') && !inGroup.has(name.slice(0, -'.test.js'.length)));
console.log(`[run-tests] ${group} 层：${files.length} 个文件；另有 ${rest.length} 个文件不在本层（均由 pnpm test 全量覆盖）`);

const started = Date.now();
const result = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit', cwd: root });
console.log(`[run-tests] ${group} 层结束，耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
process.exit(result.status === null ? 1 : result.status);
