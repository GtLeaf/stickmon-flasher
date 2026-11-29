'use strict';

// 调试站的版本按项目、实际产出的设备筛选，保留发布清单的顺序。
const assert = require('node:assert/strict');
const test = require('node:test');

function build(id, project, devices) {
  return {
    id, project, projectName: project, summary: id, commit: '1234567',
    createdAt: '2026-11-22T00:00:00Z',
    devices: devices.map(name => ({ id: name, name, manifest: id + '/' + name + '.json', download: id + '/' + name + '.zip' }))
  };
}

test('项目和设备的版本次序及文件对应关系沿用目录，旧设备仍可选择', async () => {
  const { indexCatalog } = await import('../public/debug-builds/app.mjs');
  const input = { schema: 1, builds: [
    build('a3', 'game-a', ['stick']),
    build('b2', 'game-b', ['stick']),
    build('a1', 'game-a', ['round', 'stick'])
  ] };
  const projects = indexCatalog(input);
  assert.deepEqual([...projects.keys()], ['game-a', 'game-b']);
  const devices = projects.get('game-a').devices;
  assert.deepEqual([...devices.keys()], ['stick', 'round']);
  assert.deepEqual(devices.get('stick').map(({ build, device }) => [build.id, device.manifest]),
    [['a3', 'a3/stick.json'], ['a1', 'a1/stick.json']]);
  assert.deepEqual(devices.get('round').map(({ device }) => device.download), ['a1/round.zip']);
});

test('空站点与目录读取失败分别处理', async () => {
  const { indexCatalog } = await import('../public/debug-builds/app.mjs');
  assert.equal(indexCatalog({ schema: 1, builds: [] }).size, 0);
  assert.throws(() => indexCatalog({ builds: [] }));
});
