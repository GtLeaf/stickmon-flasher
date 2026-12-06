'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const marker = 'I (1540) StickMon: Game save partition verified';
const encoder = new TextEncoder();
const fast = {timeoutMs: 100, pollMs: 2};

async function connection(t) {
  const {Transport} = await import('../public/vendor/esptool-0.7.0.js');
  let input;
  const port = {
    readable: null,
    getInfo() { return {usbVendorId: 0x303a, usbProductId: 0x1001}; },
    async open() { this.readable = new ReadableStream({start(controller) { input = controller; }}); },
    async close() { this.readable = null; },
  };
  const transport = new Transport(port, false);
  await transport.connect();
  const reading = transport.readLoop();
  t.after(async () => {
    if (port.readable) await transport.disconnect();
    await reading;
  });
  return {transport, port, send: line => input.enqueue(encoder.encode(line)), lose: () => input.error(Error('unplugged'))};
}

async function bootCheck() { return (await import('../public/debug-builds/boot-check.mjs')).verifyFirstBoot; }

test('从 esptool 已占用的输入流识别复位期间分段到达的带色固件日志', async t => {
  const {transport, send} = await connection(t);
  const verify = await bootCheck();
  const result = await verify(transport, async () => {
    send('\x1b[0;32mI (1540) StickMon: Game save part');
    await new Promise(resolve => setTimeout(resolve, 8));
    send('ition verified\x1b[0m\r\n');
  }, fast);
  assert.deepEqual(result, {bootVerified:true, manualResetRequired:false});
});

test('拒绝复位前的成功日志、串口回显、截断和其他启动消息', async t => {
  const {transport, send} = await connection(t);
  const verify = await bootCheck();
  send(marker+'\r\n');
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(transport.inWaiting() > 0);
  const result = await verify(transport, async () => {
    send('echo '+marker+'\nESP-ROM ready\n'+marker+'?\n'+marker);
  }, fast);
  assert.equal(result.bootVerified, false);
  assert.equal(result.manualResetRequired, false);
  assert.ok(result.bootFailure);
});

test('设备报告存档不可用时告知失败原因', async t => {
  const {transport, send} = await connection(t);
  const verify = await bootCheck();
  const result = await verify(transport, async () => {
    send('E (921) StickMon: Game save unavailable. Verify the USB migration before restarting.\r\n');
  }, fast);
  assert.equal(result.bootVerified, false);
  assert.match(result.bootFailure, /存档不可用/);
});

test('USB 重新枚举后只监听原设备，释放新控制台', async t => {
  const {transport, port, send, lose} = await connection(t);
  const verify = await bootCheck();
  const serial = new EventTarget();
  t.mock.getter(globalThis, 'navigator', () => ({serial}));
  function connected(port) {
    const event = new Event('connect');
    Object.assign(event, {port});
    serial.dispatchEvent(event);
  }
  const result = await verify(transport, async () => {
    lose();
    connected({getInfo: () => port.getInfo(), open: assert.fail});
    await new Promise(resolve => setImmediate(resolve));
    const open = port.open;
    port.open = async function(options) {
      assert.equal(options.baudRate, 115200);
      await open.call(this);
      send(marker+'\n');
    };
    connected(port);
    throw Error('reset changed the USB handle');
  }, {...fast, timeoutMs:500});
  assert.deepEqual(result, {bootVerified:true, manualResetRequired:false});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(port.readable, null);
});

test('复位挂起或报错都在期限内结束，并提示手动复位', async t => {
  const {transport} = await connection(t);
  const verify = await bootCheck();
  for (const reset of [async () => { throw Error('disconnected'); }, () => new Promise(() => {})]) {
    const result = await verify(transport, reset, fast);
    assert.equal(result.bootVerified, false);
    assert.equal(result.manualResetRequired, true);
    assert.ok(result.bootFailure);
  }
});

test('WebUSB 重枚举核对同一硬件序列号，匹配后才读取启动日志', async t => {
  const {CdcPort} = await import('../public/debug-builds/cdc.mjs');
  const verify = await bootCheck();
  const usb = new EventTarget();
  t.mock.getter(globalThis, 'navigator', () => ({usb}));
  const old = {vendorId:0x303a, productId:0x1001, serialNumber:'board-a'};
  const opened = [];
  const commands = [];
  let writable;
  t.mock.method(CdcPort.prototype, 'open', async function() {
    opened.push(this.device);
    let input;
    this.readable = new ReadableStream({start(controller) { input = controller; }});
    this.writable = writable = new WritableStream({write(bytes) {
      commands.push(new TextDecoder().decode(bytes));
      input.enqueue(encoder.encode(marker+'\n'));
      input.close();
    }});
  });
  const original = new CdcPort(old);
  const {Transport} = await import('../public/vendor/esptool-0.7.0.js');
  const transport = new Transport(original);
  function connected(device) {
    const event = new Event('connect');
    Object.assign(event, {device});
    usb.dispatchEvent(event);
  }
  const board = {...old};
  const result = await verify(transport, async () => {
    connected({...old, serialNumber:'board-b'});
    connected({...old, productId:0x1002});
    connected(board);
  }, {...fast,querySdgoods:true});
  assert.deepEqual(opened, [board]);
  assert.deepEqual(commands,['SMON-HELLO\n']);
  assert.equal(writable.locked,false);
  assert.deepEqual(result, {bootVerified:true, manualResetRequired:false});
});

test('谷仓只向复位后重新打开的原机端口查询，并释放串口写锁', async t => {
  const {transport, port, send, lose} = await connection(t);
  const serial = new EventTarget();
  t.mock.getter(globalThis, 'navigator', () => ({serial}));
  const commands = [];
  const writable = new WritableStream({write(bytes) {
    commands.push(new TextDecoder().decode(bytes));
    send('SMON STATUS slot=0 layout=1 ready=1\n'+marker+'\n');
  }});
  port.writable = writable;
  const verify = await bootCheck();
  const result = await verify(transport, async () => {
    lose();
    await new Promise(resolve => setImmediate(resolve));
    serial.dispatchEvent(Object.assign(new Event('connect'), {port:{open:assert.fail}}));
    serial.dispatchEvent(Object.assign(new Event('connect'), {port}));
  }, {...fast,timeoutMs:500,querySdgoods:true});
  assert.deepEqual(commands,['SMON-HELLO\n']);
  assert.equal(writable.locked,false);
  assert.equal(result.bootVerified,true);
});
