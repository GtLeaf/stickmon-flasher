'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {connect} = require('../public/device-backup-driver');
const {md5,nvs} = require('./helpers/device-backup-fixtures');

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
