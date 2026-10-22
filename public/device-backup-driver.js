'use strict';
// 只供实体设备备份使用。数据与日志均不上传。
(function(root,factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else {
    const api = factory();
    const md5 = bytes => root.SparkMD5.ArrayBuffer.hash(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    root.DeviceBackupMd5 = md5;
    root.connectDeviceBackup = async port => api.connect(port,await import('/assets/vendor/esptool-0.7.0.js'),md5);
  }
})(typeof globalThis === 'object' ? globalThis : this,function() {
  async function connect(port,{ESPLoader,Transport},md5) {
    const transport = new Transport(port, false);
    const loader = new ESPLoader({transport, baudrate:115200, romBaudrate:115200,
      terminal:{clean(){},writeLine(){},write(){}}, debugLogging:false, enableTracing:false});
    let connected = false;
    const driver = {
      writeStarted:false,
      async identity() {
        const size = await loader.detectFlashSize();
        return {family:loader.chip.CHIP_NAME,mac:(await loader.chip.readMac(loader)).toLowerCase(),flashSize:loader.flashSizeBytes(size || '')};
      },
      async read(offset, size, progress = () => {}) {
        const bytes = await loader.readFlash(offset, size, (_packet, done, total) => progress(Math.min(100,Math.floor(done * 100 / total))));
        // 官方 RAM stub 最后发送独立的 16 字节 MD5；消费并检查，避免遗留包污染下一条命令。
        const digest = await transport.read(10000);
        const expected = Array.from(digest || [], v => v.toString(16).padStart(2,'0')).join('');
        if (bytes.length !== size || expected.length !== 32 || md5(bytes) !== expected) throw new Error('USB 读取校验失败，请重新连接并重试。');
        return bytes;
      },
      async write(offset, bytes, progress) {
        // 即使调用方有误，也不允许这个驱动写固件、分区表或全片擦除。
        if (offset !== 0x9000 || !(bytes instanceof Uint8Array) || bytes.length !== 0x6000) throw new Error('已阻止超出存档分区的写入。');
        driver.writeStarted = true;
        await loader.writeFlash({fileArray:[{address:offset,data:bytes}],flashSize:'keep',flashMode:'keep',flashFreq:'keep',eraseAll:false,compress:true,
          calculateMD5Hash:md5,
          reportProgress:(_index,done,total) => progress(Math.min(100,Math.floor(done * 100 / total)))});
      },
      async close(reboot = true) {
        let resetFailed = false;
        try {
          if (connected && reboot) {
            // 先确保 IO0 释放、EN 拉低；固定版 HardReset 负责延时后释放 RTS。
            await transport.setDTR(false);
            await transport.setRTS(true);
            await loader.after('hard_reset',false);
          }
        }
        catch { resetFailed = true; }
        finally { await transport.disconnect(); }
        return {resetFailed};
      },
    };
    try {
      await loader.detectChip();
      connected = true;
      if (loader.chip?.CHIP_NAME !== 'ESP32-S3' || loader.secureDownloadMode) throw new Error('此设备或安全下载模式暂不支持存档备份。');
      const security = await loader.getSecurityInfo();
      // 加密计数按置位数奇偶决定是否启用，但第一版保守拒绝任何非零计数。
      if (security.flashCryptCnt !== 0 || security.parsedFlags.SECURE_BOOT_EN || security.parsedFlags.SECURE_DOWNLOAD_ENABLE) throw new Error('暂不支持启用加密或安全启动的设备。');
      if (loader.chip.postConnect) await loader.chip.postConnect(loader);
      await loader.runStub();
      if (!loader.IS_STUB) throw new Error('设备未能进入存档读取模式。');
      return driver;
    } catch (error) {
      try { await driver.close(); } catch { /* 原连接错误优先显示；没有写入设备。 */ }
      throw error;
    }
  }
  return {connect};
});
