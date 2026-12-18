// 刷机和只读诊断共用同一版 esptool 及断线清理逻辑。
import { Transport as BaseTransport } from '../vendor/esptool-0.7.0.js';
export { ESPLoader } from '../vendor/esptool-0.7.0.js';

export class Transport extends BaseTransport {
  async connect(...args) {
    await super.connect(...args);
    this.opened = true;
  }

  async write(data) {
    // 固定版 Transport.write 在拔线异常时会遗留 writer 锁，使下一次连接永久等待。
    const writer = this.device.writable?.getWriter();
    if (!writer) throw Error('USB 串口已断开。');
    try { await writer.write(this.slipWriter(data)); }
    finally { writer.releaseLock(); }
  }

  async disconnect() {
    if (!this.opened) return;
    // 读取失败时 cancel() 可能拒绝，但仍需等待 readLoop 的 finally 释放锁并关闭串口。
    if (this.device.readable?.locked) {
      try { await this.reader?.cancel(); } catch { /* 拔线或读取器已释放 */ }
    }
    await this.waitForUnlock(20);
    await this.device.close();
    this.opened = false;
    this.reader = undefined;
  }
}
