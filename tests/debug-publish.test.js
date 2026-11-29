'use strict';

// 发布脚本使用 Python 标准库，在常规测试入口执行离线回归。
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

test('调试固件打包校验、Pages 目录与滚动保留', () => {
  execFileSync('python3', ['-B', path.join(__dirname, 'test_debug_publish.py')], { stdio: 'inherit' });
});
