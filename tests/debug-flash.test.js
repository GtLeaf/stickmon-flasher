'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { table, md5 } = require('./helpers/device-backup-fixtures');

function setGlobal(t, name, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, name, original);
    else delete globalThis[name];
  });
}

function usbDevice() {
  const control = { alternateSetting: 0, interfaceClass: 2, interfaceSubclass: 2 };
  const data = { alternateSetting: 0, interfaceClass: 10, endpoints: [
    { direction: 'in', type: 'bulk', endpointNumber: 4, packetSize: 64 },
    { direction: 'out', type: 'bulk', endpointNumber: 5, packetSize: 64 },
  ] };
  return {
    vendorId: 0x303a, productId: 0x1001, opened: false, configuration: null,
    configurations: [{ configurationValue: 1, interfaces: [
      { interfaceNumber: 2, alternates: [control], alternate: control },
      { interfaceNumber: 3, alternates: [data], alternate: data },
    ] }],
    claims: [], controls: [],
    async open() { this.opened = true; },
    async close() { this.opened = false; },
    async selectConfiguration(value) {
      assert.equal(value, 1);
      this.configuration = this.configurations[0];
    },
    async claimInterface(number) { this.claims.push(number); },
    async controlTransferOut(setup, bytes) {
      this.controls.push({ setup, bytes: bytes && [...bytes] });
      return { status: 'ok' };
    },
  };
}

test('CDC-ACM 使用描述符中的接口与端点，保留另一条信号线状态', async () => {
  const { CdcPort } = await import('../public/flash-core/cdc.mjs');
  const device = usbDevice();
  const port = new CdcPort(device);
  await port.open({ baudRate: 115200 });
  assert.deepEqual(port.getInfo(), { usbVendorId: 0x303a, usbProductId: 0x1001 });
  assert.deepEqual(device.claims, [2, 3]);
  assert.deepEqual(device.controls[0], {
    setup: { requestType: 'class', recipient: 'interface', request: 0x20, value: 0, index: 2 },
    bytes: [0, 194, 1, 0, 0, 0, 8],
  });
  await port.setSignals({ dataTerminalReady: true });
  await port.setSignals({ requestToSend: true });
  await port.setSignals({ dataTerminalReady: false });
  assert.deepEqual(device.controls.slice(1).map(({setup}) => [setup.request, setup.index, setup.value]),
    [[0x22, 2, 1], [0x22, 2, 3], [0x22, 2, 2]]);
  const bytes = new Uint8Array([0xc0, 1, 2, 0xc0]);
  device.transferIn = async (ep, size) => {
    assert.equal(ep, 4);
    assert.equal(size, 64);
    return { status: 'ok', data: new DataView(bytes.buffer, 1, 2) };
  };
  device.transferOut = async (ep, chunk) => {
    assert.equal(ep, 5);
    assert.deepEqual(chunk, bytes);
    return { status: 'ok', bytesWritten: 2 };
  };
  const reader = port.readable.getReader();
  assert.deepEqual([...(await reader.read()).value], [1, 2]);
  reader.releaseLock();
  const writer = port.writable.getWriter();
  await assert.rejects(writer.write(bytes), /写入被中断/);
  writer.releaseLock();
  await port.close();
  assert.equal(device.opened, false);
});

test('Android 直接打开 USB 选择器，接口被占用时释放连接并允许重试', async t => {
  const { connect } = await import('../public/flash-core/flash.mjs');
  const { ESPLoader } = await import('../public/vendor/esptool-0.7.0.js');
  const device = usbDevice();
  device.claimInterface = async () => { throw Error('busy'); };
  let prompts = 0;
  setGlobal(t, 'isSecureContext', true);
  setGlobal(t, 'navigator', {
    userAgent: 'Android', serial: {requestPort: assert.fail}, usb: { async requestDevice({filters}) {
      prompts++;
      assert.deepEqual(filters, [{ classCode: 2, subclassCode: 2 }]);
      return device;
    } },
  });
  t.mock.method(ESPLoader.prototype, 'detectChip', async function () { await this.transport.connect(); });
  for (let i = 1; i <= 2; i++) {
    const pending = connect();
    assert.equal(prompts, i);
    await assert.rejects(pending, /busy/);
    assert.equal(device.opened, false);
  }
});

test('校验整包后按表写入，写后校验 MD5，关闭时等待烧录结束', async t => {
  const { connect } = await import('../public/flash-core/flash.mjs');
  const { ESPLoader } = await import('../public/vendor/esptool-0.7.0.js');
  const entries = new Map([
    ['loader.bin', { targets: ['@bootloader'], bytes: Uint8Array.of(42) }],
    ['partitions.bin', { targets: ['@partitions'], bytes: table([
      {label:'ota_0',type:0,subtype:16,offset:0x20000,size:0x300000},
      {label:'ota_1',type:0,subtype:17,offset:0x320000,size:0x300000}
    ]) }],
    ['app.bin', { targets: ['ota_0', 'ota_1'], bytes: Uint8Array.of(1,2,3,4) }],
  ]);
  const manifest = { schema: 1, flashMB: 8, bootloaderOffset: 0, partitionsOffset: 0x8000,
    files: [...entries].map(([name, { targets, bytes }]) => ({
      name, targets, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    })),
  };
  let downloads = [], writes = 0, closes = 0, prompts = 0, reset = 0;
  let timeoutBody = true;
  const port = {
    getInfo() { return {}; }, async open() {}, async setSignals() {}, async close() { closes++; },
  };
  setGlobal(t, 'isSecureContext', true);
  setGlobal(t, 'location', new URL('https://example.test/test/'));
  setGlobal(t, 'navigator', { userAgent: 'Desktop', usb: { requestDevice: assert.fail },
    serial: { async requestPort() { prompts++; return port; } } });
  setGlobal(t, 'fetch', async url => {
    const name = url.pathname.split('/').pop();
    downloads.push(name);
    if (timeoutBody && name === 'app.bin') {
      return new Response(new ReadableStream({start(controller) {
        controller.enqueue(Uint8Array.of(1,2));
        controller.error(new DOMException('signal timed out','TimeoutError'));
      }}));
    }
    if (name === 'app.bin') {
      const bytes = entries.get(name).bytes;
      return new Response(new ReadableStream({start(controller) {
        controller.enqueue(bytes.slice(0,2));
        controller.enqueue(bytes.slice(2));
        controller.close();
      }}));
    }
    return name === 'manifest.json' ? Response.json(manifest) : new Response(entries.get(name).bytes);
  });
  t.mock.method(ESPLoader.prototype, 'detectChip', async function () {
    await this.transport.connect();
    this.terminal.write('Connecting');
    this.terminal.writeLine('...');
    this.terminal.writeLine('Writing at 0x20000... (20%)');
    this.chip = { CHIP_NAME:'ESP32-S3',readMac:async()=>'12:34:56:78:9a:bc' };
  });
  t.mock.method(ESPLoader.prototype, 'runStub', async function () { this.IS_STUB = true; });
  t.mock.method(ESPLoader.prototype, 'usesUsbOtg', async () => false);
  t.mock.method(ESPLoader.prototype, 'detectFlashSize', async () => '8MB');
  t.mock.method(ESPLoader.prototype, 'getSecurityInfo', async () => ({flashCryptCnt:0,parsedFlags:{}}));
  const { Transport } = await import('../public/vendor/esptool-0.7.0.js');
  const physicalTable = entries.get('partitions.bin').bytes;
  t.mock.method(Transport.prototype,'read',async()=>Buffer.from(md5(physicalTable),'hex'));
  t.mock.method(ESPLoader.prototype, 'readFlash', async (at, size) => {
    assert.equal(at,0x8000);
    return physicalTable.slice(0,size);
  });
  t.mock.method(ESPLoader.prototype, 'after', async mode => { assert.equal(mode, 'hard_reset'); reset++; });
  const writeStarted = Promise.withResolvers();
  const finish = Promise.withResolvers();
  // 保留实际 esptool 的进度回调、MD5 比对和日志顺序，只替换设备命令。
  let mismatch = false, checkingBoard = false;
  const app = entries.get('app.bin').bytes;
  const images = new Map([[0,Uint8Array.of(42,255,255,255)], [0x8000,entries.get('partitions.bin').bytes],
    [0x20000,app], [0x320000,app]]);
  t.mock.method(ESPLoader.prototype, 'flashDeflBegin', async (_size, compressed, address) => {
    if (checkingBoard) throw Error('unexpected write');
    if (address === 0) writes++;
    return Math.ceil(compressed / 0x4000);
  });
  t.mock.method(ESPLoader.prototype, 'flashDeflBlock', async () => {});
  t.mock.method(ESPLoader.prototype, 'flashDeflFinish', async () => {});
  t.mock.method(ESPLoader.prototype, 'eraseFlash', assert.fail);
  t.mock.method(ESPLoader.prototype, 'flashMd5sum', async (address, size) => {
    if (address === 0x20000) {
      writeStarted.resolve();
      await finish.promise;
      if (mismatch) return '0'.repeat(32);
    }
    assert.equal(size, images.get(address).length);
    return md5(images.get(address));
  });
  const log = [];
  const pending = connect(line => log.push(line));
  assert.equal(prompts, 1);
  const session = await pending;
  await assert.rejects(session.flash('manifest.json'),{name:'TimeoutError'});
  assert.equal(writes,0);
  assert.equal(closes,0);
  assert.deepEqual(downloads,['manifest.json',...entries.keys()]);
  timeoutBody = false;
  app[0]++;
  await assert.rejects(session.flash('manifest.json'), /SHA-256/);
  assert.equal(writes, 0);
  app[0]--;
  downloads = [];
  const events = [];
  const flashing = session.flash('manifest.json', value => events.push(value));
  await writeStarted.promise;
  assert.equal(events.at(-1).stage, 'device-verify');
  assert.equal(events.at(-1).address, 0x20000);
  assert.deepEqual(downloads, ['manifest.json','app.bin']);
  const close = session.close();
  assert.equal(closes, 0);
  finish.resolve();
  await Promise.all([flashing, close, session.close()]);
  assert.equal(closes, 1);
  assert.equal(reset, 1);
  assert.equal(writes, 1);
  assert.ok(events.some(e => e.stage === 'download' && e.file === 'app.bin' && e.loaded === 2 && e.total === 4));
  assert.ok(events.some(e => e.stage === 'verify' && e.label === '主程序'));
  assert.ok(log.includes('Connecting...'));
  assert.ok(log.includes('分区表校验通过，准备写入 4 个镜像'));
  assert.ok(log.includes('app.bin SHA-256 校验通过'));
  assert.ok(!log.some(line => line.startsWith('Writing at')));
  assert.equal(events.find(e => e.file === 'partitions.bin' && e.stage === 'write').address, 0x8000);
  for (const stage of ['write-finish','device-verify','device-verified']) {
    assert.deepEqual(events.filter(e => e.stage === stage).map(e => e.address), [...images.keys()]);
  }
  assert.equal(events.at(-1).stage, 'reset');
  await assert.rejects(session.flash('manifest.json'), /重新连接/);

  const disconnected = t.mock.method(ESPLoader.prototype, 'after', async () => { throw Error('复位时 USB 已断开'); });
  downloads = [];
  const manualReset = await connect();
  assert.deepEqual(await manualReset.flash('manifest.json'), { manualResetRequired: true });
  await manualReset.close();
  assert.equal(writes, 2);
  assert.deepEqual(downloads, ['manifest.json']);

  disconnected.mock.restore();
  mismatch = true;
  const failed = await connect();
  const failedEvents = [];
  await assert.rejects(failed.flash('manifest.json', e => failedEvents.push(e)), /MD5/);
  assert.equal(failedEvents.at(-1).stage, 'device-verify');
  assert.equal(failedEvents.at(-1).address, 0x20000);
  await failed.close();
  // 玩家误选微雪固件时，必须在第一次擦写前拒绝容量不符的开发板。
  checkingBoard = true;
  const before = writes;
  const wrongBoard = await connect();
  await assert.rejects(wrongBoard.flash('manifest.json',()=>{}, {device:'waveshare-v2',project:'stickmon'}), /设备|布局|容量|微雪/);
  assert.equal(writes,before);
  await wrongBoard.close();
});

test('串口写入异常后释放 writer 锁，可关闭串口', async t => {
  const { connect } = await import('../public/flash-core/flash.mjs');
  const { ESPLoader } = await import('../public/vendor/esptool-0.7.0.js');
  let closed = false;
  const port = { getInfo() { return {}; }, async open() {}, async close() { closed = true; },
    writable: new WritableStream({ write() { throw Error('设备已拔出'); } }) };
  setGlobal(t, 'isSecureContext', true);
  setGlobal(t, 'navigator', { userAgent: 'Desktop', serial: { async requestPort() { return port; } } });
  t.mock.method(ESPLoader.prototype, 'detectChip', async function () {
    await this.transport.connect();
    await this.transport.write(Uint8Array.of(1));
  });
  await assert.rejects(connect(), /拔出/);
  assert.equal(port.writable.locked, false);
  assert.equal(closed, true);
});

test('Android 没有串口输入时也能关闭连接，取消挂起的 USB 读取', async t => {
  const { connect } = await import('../public/flash-core/flash.mjs');
  const { ESPLoader } = await import('../public/vendor/esptool-0.7.0.js');
  const device = usbDevice();
  const pendingRead = Promise.withResolvers();
  let reads = 0;
  device.transferIn = () => { reads++; return pendingRead.promise; };
  device.close = async () => {
    device.opened = false;
    pendingRead.reject(Error('已关闭'));
  };
  setGlobal(t, 'isSecureContext', true);
  setGlobal(t, 'navigator', { userAgent: 'Android', usb: { async requestDevice() { return device; } } });
  let loop;
  t.mock.method(ESPLoader.prototype, 'detectChip', async function () {
    await this.transport.connect();
    loop = this.transport.readLoop();
    this.chip = {};
  });
  t.mock.method(ESPLoader.prototype, 'runStub', async function () { this.IS_STUB = true; });
  t.mock.method(ESPLoader.prototype, 'usesUsbOtg', async () => false);
  t.mock.method(ESPLoader.prototype, 'after', async () => {});
  const session = await connect();
  assert.equal(reads, 1);
  await session.close();
  await loop;
  assert.equal(device.opened, false);
});

test('谷仓同一 USB 会话导出并恢复 32 MiB 高地址存档，每段校验后再重启', async t => {
  const {connect,decodeBackup} = await import('../public/flash-core/flash.mjs');
  const {ESPLoader,Transport} = await import('../public/vendor/esptool-0.7.0.js');
  const entry = (label,type,subtype,offset,size) => ({label,type,subtype,offset,size});
  const userOffset = 0x1e20000;
  const partitions = new Map([
    [0x8000,table([entry('nvs',1,2,0x9000,0x6000),entry('ota_0',0,16,0x20000,0x300000),
      entry('resources',1,0x83,0x620000,0x1800000),entry('userdata',1,0x83,userOffset,0x1c0000)])],
    [0x9000,require('./helpers/device-backup-fixtures').nvs()],
    [userOffset,new Uint8Array(0x1c0000).fill(42)]
  ]);
  const port = {getInfo(){return {};}, async setSignals() {}};
  setGlobal(t,'isSecureContext',true);
  setGlobal(t,'navigator',{serial:{async requestPort(){return port;}}});
  let pendingMd5, resets=0;
  const writes=[];
  t.mock.method(ESPLoader.prototype,'detectChip',async function(){
    this.chip = {CHIP_NAME:'ESP32-S3',readMac:async()=> '12:34:56:78:9a:bc'};
  });
  t.mock.method(ESPLoader.prototype,'runStub',async function(){this.IS_STUB=true;});
  t.mock.method(ESPLoader.prototype,'usesUsbOtg',async()=>false);
  t.mock.method(ESPLoader.prototype,'detectFlashSize',async()=>'32MB');
  t.mock.method(ESPLoader.prototype,'getSecurityInfo',async()=>({flashCryptCnt:0,parsedFlags:{SECURE_BOOT_EN:false,SECURE_DOWNLOAD_ENABLE:false}}));
  t.mock.method(ESPLoader.prototype,'readFlash',async (address,size)=>{
    assert.equal(pendingMd5,undefined);
    assert.ok(size<=65536);
    const [base,bytes]=[...partitions].find(([base,bytes])=>address>=base && address+size<=base+bytes.length);
    const data=bytes.slice(address-base,address-base+size);
    pendingMd5=Buffer.from(md5(data),'hex');
    return data;
  });
  t.mock.method(Transport.prototype,'read',async()=>{
    const digest=pendingMd5;
    pendingMd5=undefined;
    return digest;
  });
  t.mock.method(ESPLoader.prototype,'writeFlash',async options=>{
    assert.equal(options.eraseAll,false);
    const {address,data}=options.fileArray[0];
    writes.push(address);
    partitions.set(address,data.slice());
  });
  t.mock.method(ESPLoader.prototype,'after',async()=>{resets++;});
  const session=await connect();
  const backup=await session.capture('sdgoods',()=>{});
  const decoded=await decodeBackup(new Blob([JSON.stringify(backup)]),'sdgoods');
  partitions.get(userOffset).fill(0);
  await session.checkRestore(decoded);
  await session.restore(decoded,()=>{});
  await session.close();
  assert.deepEqual(writes,[userOffset,0x9000]);
  assert.equal(partitions.get(userOffset)[0],42);
  assert.equal(resets,1);
});

test('微雪导出在 USB 缓冲受限时读完整个相册，中断则定位分区地址并停止', async t => {
  const {connect} = await import('../public/flash-core/flash.mjs');
  const {ESPLoader, Transport} = await import('../public/vendor/esptool-0.7.0.js');
  const entry = (label,type,subtype,offset,size) => ({label,type,subtype,offset,size});
  const photos = 0xf20000, size = 0xd0000, stalled = photos + 0x40000;
  const areas = new Map([
    [0x8000, table([entry('nvs',1,2,0x9000,0x6000),entry('ota_0',0,16,0x20000,0x300000),
      entry('resources',1,0x82,0x620000,0x900000),entry('photos',1,0x81,photos,size)])],
    [0x9000,require('./helpers/device-backup-fixtures').nvs()],
    [photos,new Uint8Array(size).fill(0xc0)],
  ]);
  const port = {getInfo:()=>({}),setSignals:async()=>{}};
  setGlobal(t,'isSecureContext',true);
  setGlobal(t,'navigator',{serial:{requestPort:async()=>port}});
  t.mock.method(ESPLoader.prototype,'detectChip',async function(){
    this.chip = {CHIP_NAME:'ESP32-S3',readMac:async()=> '12:34:56:78:9a:bc'};
  });
  t.mock.method(ESPLoader.prototype,'runStub',async function(){this.IS_STUB=true;});
  t.mock.method(ESPLoader.prototype,'usesUsbOtg',async()=>false);
  t.mock.method(ESPLoader.prototype,'detectFlashSize',async()=>'16MB');
  t.mock.method(ESPLoader.prototype,'getSecurityInfo',async()=>({flashCryptCnt:0,parsedFlags:{}}));
  t.mock.method(ESPLoader.prototype,'writeFlash',assert.fail);
  t.mock.method(ESPLoader.prototype,'after',async()=>{});
  let digest, interrupt = true;
  t.mock.method(ESPLoader.prototype,'readFlash',async function(at, length) {
    if ((interrupt && at === stalled) || (at >= photos && length > 4096)) {
      throw Error('Serial data stream stopped: Possible serial noise or corruption.');
    }
    const [base,bytes] = [...areas].find(([start,buf])=>at>=start && at+length<=start+buf.length);
    const block = bytes.subarray(at-base,at-base+length);
    digest = Buffer.from(md5(block),'hex');
    return block;
  });
  t.mock.method(Transport.prototype,'read',async()=>digest);
  const journal = {phase:async()=>undefined};
  const first = await connect(undefined,journal);
  await assert.rejects(first.capture('waveshare-v2'), /0xf60000.*重新连接/);
  await first.close();
  interrupt = false;
  const second = await connect(undefined,journal);
  const file = await second.capture('waveshare-v2');
  assert.deepEqual(Buffer.from(file.partitions.photos,'base64'),Buffer.from(areas.get(photos)));
  await second.close();
});

async function migrationBoard(t) {
  const {connect} = await import('../public/flash-core/flash.mjs');
  const {ESPLoader,Transport} = await import('../public/vendor/esptool-0.7.0.js');
  const board = {
    memory:new Uint8Array(16 * 1024 * 1024).fill(255), writes:[], resets:0,
    mac:'02:11:22:33:44:50', journal:{
      async get() { return this.original; },
      async phase() { return this.stage; },
    },
  };
  const port = {getInfo:()=>({}),setSignals:async()=>{}};
  setGlobal(t,'isSecureContext',true);
  setGlobal(t,'location',new URL('https://example.test/recovery/'));
  setGlobal(t,'navigator',{serial:{requestPort:async()=>port}});
  t.mock.method(ESPLoader.prototype,'detectChip',async function() {
    this.chip = {CHIP_NAME:'ESP32-S3',readMac:async()=>board.mac};
  });
  t.mock.method(ESPLoader.prototype,'runStub',async function(){ this.IS_STUB = true; });
  t.mock.method(ESPLoader.prototype,'usesUsbOtg',async()=>false);
  t.mock.method(ESPLoader.prototype,'detectFlashSize',async()=>'16MB');
  t.mock.method(ESPLoader.prototype,'getSecurityInfo',async()=>({flashCryptCnt:0,parsedFlags:{}}));
  let digest;
  t.mock.method(ESPLoader.prototype,'readFlash',async(at,size)=>{
    const data = board.memory.slice(at,at+size);
    digest = Buffer.from(md5(data),'hex');
    return data;
  });
  t.mock.method(Transport.prototype,'read',async()=>digest);
  t.mock.method(ESPLoader.prototype,'flashMd5sum',async(at,size)=>md5(board.memory.subarray(at,at+size)));
  t.mock.method(ESPLoader.prototype,'after',async()=>{ board.resets++; });
  t.mock.method(ESPLoader.prototype,'writeFlash',async({fileArray,eraseAll})=>{
    assert.equal(eraseAll,false);
    assert.equal(fileArray.length,1);
    const {address,data} = fileArray[0];
    board.writes.push(address);
    board.memory.set(data,address);
  });
  board.connect = (log=()=>{}) => connect(log,board.journal);
  return board;
}

test('分区表已擦除且仍有存档，单独操作和错误的恢复包均保持下载模式', async t => {
  const board = await migrationBoard(t);
  board.memory.set(require('./helpers/device-backup-fixtures').nvs(),0x9000);
  const fresh = await board.connect();
  await fresh.close();
  assert.equal(board.resets,0);

  const session = await board.connect();
  assert.equal((await session.migrationStatus()).state,'uncertain');
  await assert.rejects(session.capture('sdgoods'),/迁移/);
  await assert.rejects(session.checkRestore({device:'waveshare-v2'}),/迁移/);
  await assert.rejects(session.restore({device:'waveshare-v2'}),/迁移/);
  const selection = {project:'stickmon',device:'waveshare-v2'};
  await assert.rejects(session.flash('manifest.json',undefined,selection),/迁移前原件/);
  for (const recoveryFile of [new Blob(), new Blob(['null']), new Blob(['{']), new Blob([new Uint8Array(9*1024*1024+1)])]) {
    await assert.rejects(session.flash('manifest.json',undefined,{...selection,recoveryFile}),/迁移原件/);
  }
  const recoveryFile = new Blob(['{}']);
  await assert.rejects(session.flash('manifest.json',undefined,{...selection,project:'other',recoveryFile}),/StickMon/);
  setGlobal(t,'fetch',async()=>Response.json({schema:0}));
  await assert.rejects(session.flash('manifest.json',undefined,{...selection,recoveryFile}),/调试包版本/);
  await session.close();
  assert.equal(board.resets,0);
  assert.deepEqual(board.writes,[]);
});

test('迁移原件可单独下载，即使其中的 NVS 不能用于普通恢复', async t => {
  const {rehash,liteEntries} = require('./helpers/device-backup-fixtures');
  const {decodeBackup} = await import('../public/flash-core/flash.mjs');
  const board = await migrationBoard(t);
  const file = await rehash({
    format:'stickmon-device-backup',version:2,game:'stickmon',device:'waveshare-v2',
    createdAt:'2026-12-05T00:00:00Z',chip:{mac:board.mac,flashSize:board.memory.length,family:'ESP32-S3'},
    table:Buffer.from(table(liteEntries('old'))).toString('base64'),
    partitions:{photos:Buffer.alloc(0xd0000,255).toString('base64'),nvs:Buffer.alloc(0x6000).toString('base64')},
  });
  await assert.rejects(decodeBackup(new Blob([JSON.stringify(file)]),'waveshare-v2'),/存档分区格式/);
  board.journal.original = file;
  board.journal.latest = async(mac,sha)=>{
    assert.equal(mac,board.mac);
    assert.equal(sha,file.sha256);
    return file;
  };
  const session = await board.connect();
  assert.equal(await session.migrationBackup(),file);
  board.journal.original = undefined;
  await assert.rejects(session.migrationBackup(),/没有可验证的本次迁移备份/);
  board.journal.original = {format:'stickmon-blank-install'};
  assert.equal(await session.migrationBackup(),null);
  await session.close();
  assert.deepEqual(board.writes,[]);
});

test('旧表仅备份未写入时允许普通恢复，首个写入前核对并解除原件指针', async t => {
  const {liteEntries,nvs} = require('./helpers/device-backup-fixtures');
  const {decodeBackup} = await import('../public/flash-core/flash.mjs');
  const board = await migrationBoard(t);
  board.memory.set(table(liteEntries('old')),0x8000);
  board.memory.set(nvs(),0x9000);
  board.memory.fill(37,0xf20000,0xff0000);
  // 生成旧资源镜像每个 SPIFFS 块的签名，模拟仍在使用的旧布局。
  const view = new DataView(board.memory.buffer);
  const blocks = 0x900000 / 0x1000;
  for (let i = 0; i < blocks; i++) view.setUint16(0x620000+i*0x1000+252,0x0529^256^(blocks-i),true);
  const session = await board.connect();
  const file = await session.capture('waveshare-v2');
  const backup = await decodeBackup(new Blob([JSON.stringify(file)]),'waveshare-v2');
  board.journal.original = file;
  board.journal.stage = 'backed-up';
  const tested = [];
  board.journal.finish = async(mac,sha,expected)=>{
    assert.deepEqual([mac,sha,expected],[board.mac,file.sha256,'backed-up']);
    assert.deepEqual(board.writes,[]);
    tested.push(expected);
    delete board.journal.original;
    delete board.journal.stage;
  };
  assert.equal((await session.migrationStatus()).state,'backed-up');
  await session.checkRestore(backup);
  await assert.rejects(session.restore({...backup,data:[]}),/分区大小/);
  assert.deepEqual(tested,[]);
  await session.restore(backup);
  await session.close();
  assert.deepEqual(tested,['backed-up']);
  assert.deepEqual(board.writes,[0xf20000,0x9000]);
  assert.equal(board.resets,1);
});

function serveLitePackage(t,resourceByte=17) {
  const {liteEntries} = require('./helpers/device-backup-fixtures');
  const files = [
    ['loader.bin','@bootloader',Uint8Array.of(1,2,3,4)],
    ['table.bin','@partitions',table(liteEntries('new')).slice(0,0xc00)],
    ['ota.bin','otadata',Uint8Array.of(3,2,4,1)],
    ['app.bin','ota_0',Uint8Array.of(3,2,4,2)],
    ['resource.bin','resources',new Uint8Array(0x8e0000).fill(resourceByte)],
  ];
  const manifest = {schema:2,flashMB:16,bootloaderOffset:0,partitionsOffset:0x8000,
    saveMigration:'v2-lite-1',saveSchema:1,saveVersion:1,
    files:files.map(([name,target,data])=>({name,targets:[target],size:data.length,
      sha256:createHash('sha256').update(data).digest('hex')}))};
  setGlobal(t,'fetch',async url=>{
    const name = url.pathname.split('/').pop();
    return name === 'manifest.json' ? Response.json(manifest) : new Response(files.find(f=>f[0] === name)[2]);
  });
  return {partitions:files[1][2],resource:files.at(-1)[2]};
}

test('微雪增量刷入后核对完整资源，已跳过的区域损坏时禁止复位', async t => {
  const board = await migrationBoard(t);
  const {partitions,resource} = serveLitePackage(t);
  board.memory.set(partitions,0x8000);
  board.memory.set(resource,0x710000);
  board.memory[0x750000] ^= 1;
  const logs = [];
  const session = await board.connect(line=>logs.push(line));
  const progress = event => {
    if (event.stage === 'boot-check') assert.fail('完整校验通过前不应启动');
    if (event.stage === 'write-prepare' && event.address === 0x750000) {
      assert.equal(event.size,0x40000);
      board.memory[0x710000] ^= 1;
    }
  };
  await assert.rejects(session.flash('manifest.json',progress,
    {device:'waveshare-v2',project:'stickmon'}),/资源包校验失败/);
  await session.close();
  assert.deepEqual(board.writes,[0,0xf000,0x20000,0x750000]);
  assert.ok(logs.includes('分区表校验通过，准备写入 4 个镜像'));
  assert.equal(board.resets,0);
});

test('整包写入等待持久阶段和每个镜像的校验，提交表中断后重连不复位', async t => {
  const {ESPLoader} = await import('../public/vendor/esptool-0.7.0.js');
  const board = await migrationBoard(t);
  serveLitePackage(t);
  const {journal} = board;
  journal.create = async(mac,file,phase)=>{
    assert.equal(mac,board.mac);
    journal.original = file;
    journal.stage = phase;
  };
  const events = [];
  journal.mark = async(mac,sha,phase)=>{
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(mac,board.mac);
    assert.equal(sha,journal.original.sha256);
    journal.stage = phase;
    events.push(phase);
  };
  journal.finish = assert.fail;
  t.mock.method(ESPLoader.prototype,'writeFlash',async function({fileArray}) {
    assert.equal(fileArray.length,1);
    const {address,data} = fileArray[0];
    assert.equal(journal.stage,address === 0x8000 ? 'writing-table' : 'writing-firmware');
    events.push(address);
    this.terminal.writeLine('File  md5: '+md5(data));
    if (address === 0x8000) throw Error('分区表校验中断');
    board.memory.set(data,address);
    this.terminal.writeLine('Hash of data verified.');
  });
  const session = await board.connect();
  const progress = [];
  await assert.rejects(session.flash('manifest.json',e=>progress.push([e.stage,e.address]),
    {device:'waveshare-v2',project:'stickmon'}),/分区表校验中断/);
  assert.deepEqual(events,['writing-firmware',0,0xf000,0x20000,0x710000,'firmware-verified','writing-table',0x8000]);
  assert.deepEqual(progress.filter(e=>e[0] === 'device-verified').map(e=>e[1]),[0,0xf000,0x20000,0x710000]);
  assert.deepEqual(progress.at(-1),['device-verify',0x8000]);
  await session.close();
  const reconnect = await board.connect();
  assert.equal((await reconnect.migrationStatus()).state,'pending');
  await assert.rejects(reconnect.flash('manifest.json',undefined,{project:'other',device:'waveshare-v2'}),/StickMon/);
  await reconnect.close();
  assert.equal(board.resets,0);
});

test('微雪首次安装：USB 会话先核对全部镜像，取消不写入，坏包不显示确认框',async t=>{
  const board=await migrationBoard(t);
  board.memory.set(table([
    {label:'nvsfactory',type:1,subtype:2,offset:0x9000,size:200*1024,flags:2},
    {label:'nvs',type:1,subtype:2,offset:0x3b000,size:840*1024},
    {label:'factory',type:0,subtype:0,offset:0x200000,size:0x800000},
  ]),0x8000);
  board.memory[0x200000]=0xe9;
  // 使用独立的资源摘要，避免命中前一个用例的完好缓存而跳过损坏的下载。
  const {resource}=serveLitePackage(t,18);
  const session=await board.connect();
  const verified=new Set();
  const progress=e=>{ if(e.stage==='verify') verified.add(e.file); };
  let prompts=0;
  const selection={project:'stickmon',device:'waveshare-v2',confirmInstall:async({backup})=>{
    assert.equal(typeof backup,'function');
    assert.ok(verified.has('resource.bin'));
    prompts++;
    return false;
  }};
  resource[0]^=1;
  await assert.rejects(session.flash('manifest.json',progress,selection),/SHA-256/);
  assert.equal(prompts,0);
  resource[0]^=1;
  verified.clear();
  await assert.rejects(session.flash('manifest.json',progress,selection),{name:'InstallCancelled'});
  assert.equal(prompts,1);
  await session.close();
  assert.deepEqual(board.writes,[]);
  assert.equal(board.resets,1);
});
