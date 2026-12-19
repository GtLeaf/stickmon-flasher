// 仅模拟 ESP 串口和闪存。主站实际执行包校验、分区判断、确认、写入和首次启动检查。
import '../vendor/spark-md5-3.0.2.js';

const board = window.testBoard;
const memory = new Uint8Array(board.flashMB * 1048576).fill(255);
memory.set(board.source,0x8000);
memory[0x9000] = 0xfe;
// 其他固件的配置里包含同名网络，不能据此跳过确认或拒绝安装。
memory.set(new TextEncoder().encode('MyStickMonHome'),0x9080);
memory[board.flashMB===32 ? 0x10000 : 0x200000] = 0xe9;
if (board.flashMB===32) {
  if (board.layout!=='fixed') memory.set(board.source,0xff0000);
  if (board.layout!=='factory') memory[0x320000]=0xe9;
  memory[0x1000000] = 42;
}
const md5 = bytes => window.SparkMD5.ArrayBuffer.hash(bytes.buffer);
export class Transport {
  constructor(device) { this.device=device; this.boot=new Uint8Array(); }
  async read() { return this.digest; }
  async setDTR() {}
  async setRTS() {}
  async disconnect() {}
  peek() { return this.boot; }
  flushInput() { this.boot=new Uint8Array(); }
}

export class ESPLoader {
  constructor({transport}) { this.transport=transport; }
  async detectChip() { this.chip={CHIP_NAME:'ESP32-S3',readMac:async()=>'02:11:22:33:44:55'}; }
  async runStub() { this.IS_STUB=true; }
  async usesUsbOtg() { return false; }
  async getSecurityInfo() { return {flashCryptCnt:0,parsedFlags:{}}; }
  async detectFlashSize() { return board.flashMB+'MB'; }
  flashSizeBytes() { return memory.length; }
  async readFlash(at,size) {
    const data=memory.slice(at,at+size);
    this.transport.digest=Uint8Array.from(md5(data).match(/../g),hex=>parseInt(hex,16));
    return data;
  }
  async flashMd5sum(at,size) { return md5(memory.slice(at,at+size)); }
  async writeFlash({fileArray,eraseAll}) {
    if (eraseAll) throw Error('测试设备不允许整片擦除');
    for (const {address,data} of fileArray) {
      board.writes.push(address);
      memory.set(data,address);
    }
  }
  async after() {
    if (board.writes.length && board.target.every((byte,i)=>memory[0x8000+i]===byte)) {
      this.transport.boot=new TextEncoder().encode('I (123) StickMon: Game save partition verified\n');
    }
  }
}
