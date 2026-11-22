'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {connect} = require('../public/device-backup-driver');
const {md5,nvs,table} = require('./helpers/device-backup-fixtures');
const C = require('../public/device-backup-core');

function tools() {
  const state={closed:false,reset:false,stub:false,reads:[],writes:[],security:{flashCryptCnt:0,parsedFlags:{SECURE_BOOT_EN:false,SECURE_DOWNLOAD_ENABLE:false}},data:nvs()};
  class Transport {
    constructor() {state.transport=this;}
    async read() {return Buffer.from(state.badDigest ? '00'.repeat(16) : md5(state.data),'hex');}
    async disconnect() {state.closed=true;}
    getInfo() {return '合成设备';}
    async setDTR(value) {state.dtr=value;}
    async setRTS(value) {state.rts=value;}
  }
  class ESPLoader {
    constructor(options) {
      state.options=options;
      this.chip={CHIP_NAME:'ESP32-S3',readMac:async()=> '12:34:56:78:9a:bc'};
      this.IS_STUB=false;
    }
    async detectChip() {state.detected=true;if(state.badChip)this.chip.CHIP_NAME='ESP32';}
    async getSecurityInfo() {return state.security;}
    async runStub() {state.stub=true;this.IS_STUB=true;}
    async detectFlashSize() {return '16MB';}
    flashSizeBytes() {return 16*1024*1024;}
    async readFlash(offset,size,callback) {state.reads.push({offset,size});callback(new Uint8Array(0),size,size);return state.data.slice();}
    async writeFlash(options) {state.writes.push(options);}
    async after() {state.reset=true;}
    isUsbJtagSerialPort() {return true;}
  }
  return {state,ESPLoader,Transport};
}
test('驱动检查安全配置后加载 RAM stub，并核对真实身份',async()=>{
  const t=tools(),driver=await connect({},t,md5);
  assert.equal(t.state.stub,true);assert.equal((await driver.identity()).flashSize,16*1024*1024);
  assert.equal(t.state.options.baudrate,115200);
  await driver.close();assert.equal(t.state.dtr,false);assert.equal(t.state.rts,true);assert.equal(t.state.reset,true);assert.equal(t.state.closed,true);
});
test('安全启动、加密或错误芯片在加载 stub 和写入前拒绝',async()=>{
  for(const configure of [t=>t.state.security.flashCryptCnt=1,t=>t.state.security.parsedFlags.SECURE_BOOT_EN=true,t=>t.state.security.parsedFlags.SECURE_DOWNLOAD_ENABLE=true,t=>t.state.badChip=true]) {
    const t=tools();configure(t);
    await assert.rejects(connect({},t,md5));
    assert.equal(t.state.stub,false);assert.equal(t.state.closed,true);assert.deepEqual(t.state.writes,[]);
  }
});
test('读取消费并校验 stub MD5，不接受传输损坏',async()=>{
  const t=tools(),driver=await connect({},t,md5);
  assert.deepEqual(await driver.read(0x9000,0x6000),t.state.data);
  t.state.badDigest=true;await assert.rejects(driver.read(0x9000,0x6000),/校验失败/);
});
test('驱动独立限制写入地址和长度，永不全片擦除',async()=>{
  const t=tools(),driver=await connect({},t,md5);
  await assert.rejects(driver.write(0,t.state.data,()=>{}),/阻止/);
  await assert.rejects(driver.write(0x9000,new Uint8Array(4096),()=>{}),/阻止/);
  await assert.rejects(driver.write(0x9000,'x'.repeat(0x6000),()=>{}),/阻止/);
  assert.equal(driver.writeStarted,false);
  await driver.write(0x9000,t.state.data,()=>{});
  const options=t.state.writes[0];assert.equal(options.eraseAll,false);assert.equal(options.fileArray.length,1);
  assert.equal(options.fileArray[0].address,0x9000);
  assert.ok(options.fileArray[0].data instanceof Uint8Array);assert.deepEqual(options.fileArray[0].data,t.state.data);
  assert.equal(options.flashSize,'keep');assert.equal(options.calculateMD5Hash(options.fileArray[0].data),md5(t.state.data));
});
test('写入失败后的关闭可保留下载模式，不自动启动损坏数据',async()=>{
  const t=tools(),driver=await connect({},t,md5);
  await driver.close(false);assert.equal(t.state.reset,false);assert.equal(t.state.closed,true);
});
test('实际 esptool-js 发行包接受存档字节并完成压缩写入与 MD5 校验',async()=>{
  const {ESPLoader:PublishedLoader}=await import('esptool-js/bundle.js');
  const {inflateSync}=require('node:zlib');
  const t=tools(),chunks=[],progress=[];
  let begin=null,finished=false,checked=false;
  // 只替代硬件命令；保留实际发行包的 writeFlash、压缩、类型检查与 MD5 流程。
  class Loader extends PublishedLoader {
    constructor(options) {super(options);this.chip={CHIP_NAME:'ESP32-S3',BOOTLOADER_FLASH_OFFSET:0};}
    async detectChip() {}
    async getSecurityInfo() {return t.state.security;}
    async runStub() {this.IS_STUB=true;}
    async flashDeflBegin(size,compressedSize,address) {
      begin={size,address};return Math.ceil(compressedSize/this.FLASH_WRITE_SIZE);
    }
    async flashDeflBlock(bytes) {chunks.push(Buffer.from(bytes));}
    async flashDeflFinish(reboot) {assert.equal(reboot,false);finished=true;}
    async flashMd5sum(address,size) {
      assert.deepEqual({address,size},{address:0x9000,size:0x6000});
      checked=true;return md5(inflateSync(Buffer.concat(chunks)));
    }
    async eraseFlash() {assert.fail('禁止全片擦除');}
  }
  const driver=await connect({}, {ESPLoader:Loader,Transport:t.Transport},md5);
  await driver.write(0x9000,t.state.data,value=>progress.push(value));
  assert.deepEqual(begin,{size:0x6000,address:0x9000});
  assert.deepEqual(inflateSync(Buffer.concat(chunks)),Buffer.from(t.state.data));
  assert.equal(finished,true);assert.equal(checked,true);assert.equal(progress.at(-1),100);
});

test('照片修复只在重新刷机并回读新版分区表后擦除照片区', async t => {
  const mock = tools();
  const stock = C.parsePartitions(table(), md5);
  const current = table([...stock, {label:'brainfs', type:1, subtype:0x81, offset:0xa30000, size:0x5d0000}]);
  const updated = table([
    ...stock.map(entry => entry.label === 'resources' ? {...entry, size:0x900000} : entry),
    {label:'photos', type:1, subtype:0x81, offset:0xf20000, size:0xd0000},
  ]);
  const files = [
    [0x0, 20016, '8513ec906010f5481c59fdbb8b9eb68e5cdd38a43e5e323b6ef2c880dca977d2'],
    [0x8000, 3072, '301e744404a8595729c1064b30ee88520b1f6e254aaa28978908000061d18fa2'],
    [0xf000, 8192, '7d2c7ac4888bfd75cd5f56e8d61f69595121183afc81556c876732fd3782c62f'],
    [0x20000, 1929456, 'a380b2f7005b8097d94b7d61fc46ba79f7c99c36d243127dcdb3b993c215ccc8'],
    [0x620000, 9437184, 'ec06408863770d4e94dfe7cb23e58506286a353ae1cf641481f779343459646d'],
  ];
  const images = files.map(([address, size]) =>
    ({address, data:address === 0x8000 ? updated.slice(0, size) : new Uint8Array(size)}));
  const digests = new Map(images.map(({data}, index) => [data, files[index][2]]));
  t.mock.method(C, 'sha256', async bytes => digests.get(bytes));

  const commands = [];
  class RepairLoader extends mock.ESPLoader {
    ESP_ERASE_REGION = 0xd1;
    async checkCommand(_name, operation, payload) {
      const view = new DataView(payload.buffer);
      commands.push([operation, view.getUint32(0, true), view.getUint32(4, true)]);
    }
    async flashMd5sum(offset, size) {
      assert.equal(offset, 0xf20000);
      assert.equal(size, 0xd0000);
      return md5(new Uint8Array(size).fill(0xff));
    }
  }
  mock.state.data = current;
  const driver = await connect({}, {...mock, ESPLoader:RepairLoader}, md5, true);
  await assert.rejects(driver.initializePhotoStorage(), /先刷入/);
  await assert.rejects(driver.flashRepairPackage([...images.slice(0, 4), {...images[4], address:0xf20000}]), /文件校验失败/);
  await assert.rejects(driver.flashRepairPackage([...images.slice(0, 4), {...images[4], data:images[4].data.slice()}]), /文件校验失败/);
  assert.deepEqual(mock.state.writes, []);
  await driver.flashRepairPackage(images, () => {});
  assert.deepEqual(mock.state.writes[0].fileArray.map(image => image.address), [0, 0x8000, 0xf000, 0x20000, 0x620000]);
  assert.equal(mock.state.writes[0].eraseAll, false);
  await assert.rejects(driver.initializePhotoStorage(), /分区表/);
  assert.deepEqual(commands, []);
  mock.state.data = updated;
  await driver.initializePhotoStorage();
  assert.deepEqual(commands, [[0xd1, 0xf20000, 0xd0000]]);
  await assert.rejects(driver.initializePhotoStorage(), /先刷入/);
  assert.equal(commands.length, 1);
});

test('设备检测只读分区表，释放串口并重启设备',async()=>{
  const t=tools();
  t.state.data=table();
  const driver=await connect({},t,md5,'diagnostics');
  assert.equal(driver.chip,'ESP32-S3');
  assert.equal(await driver.capacity(),16*1024*1024);
  assert.deepEqual(await driver.readTable(),t.state.data);
  assert.deepEqual(t.state.reads,[{offset:0x8000,size:4096}]);
  assert.deepEqual(t.state.writes,[]);
  assert.equal(driver.write,undefined);
  await driver.close();
  assert.ok(t.state.closed && t.state.reset);
});
