'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {setImmediate: tick} = require('node:timers/promises');

test('关闭或刷机等待尚在打开的监视器释放串口', async () => {
  const {createSerialReader} = await import('../public/debug-builds/serial-monitor.mjs');
  let opened, closed = 0, read = 0;
  const port = {
    open() { return new Promise(resolve => { opened = resolve; }); },
    get readable() { read++; throw Error('已要求关闭'); },
    async close() { await tick(); closed++; }
  };
  const monitor = createSerialReader(assert.fail, () => {});
  monitor.start(port);
  const stop = monitor.stop();
  assert.equal(closed, 0);
  opened();
  await stop;
  assert.equal(closed, 1);
  assert.equal(read, 0);
});

test('CDC 监视器无输入时也能释放 bulk IN，不发送控制线信号或数据', async () => {
  const {createSerialReader} = await import('../public/debug-builds/serial-monitor.mjs');
  const {CdcPort} = await import('../public/debug-builds/cdc.mjs');
  let interrupt, closed = 0;
  const iface = (n, cls, sub, endpoints=[]) => {
    const alternate = {interfaceClass:cls, interfaceSubclass:sub, alternateSetting:0, endpoints};
    return {interfaceNumber:n, alternate, alternates:[alternate]};
  };
  const device = {
    configuration:{interfaces:[iface(0,2,2), iface(1,10,0,[
      {type:'bulk', direction:'in', endpointNumber:1, packetSize:64},
      {type:'bulk', direction:'out', endpointNumber:1, packetSize:64}])]},
    async open() { this.opened = true; }, async claimInterface() {},
    async controlTransferOut({request}) { assert.equal(request,0x20); return {status:'ok'}; },
    transferOut:assert.fail,
    transferIn() { return new Promise((_,reject) => { interrupt = reject; }); },
    async close() { this.opened = false; interrupt(Error('已关闭')); closed++; }
  };
  const monitor = createSerialReader(assert.fail, () => {});
  monitor.start(new CdcPort(device));
  await tick();
  assert.equal(typeof interrupt, 'function');
  await monitor.stop();
  assert.equal(closed, 1);
});
