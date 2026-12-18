'use strict';
// 实体设备备份与首批照片存储修复共用串口驱动。
(function(root,factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./device-backup-core'), require('./photo-storage-repair'));
  else {
    const api = factory(root.DeviceBackupCore, root.PhotoStorageRepair);
    const md5 = bytes => {
      // SparkMD5 未加载（缓存损坏/网络失败）时给出可操作的中文提示，而非裸 TypeError。
      if (!root.SparkMD5?.ArrayBuffer) throw new Error('MD5 校验组件未加载，请强制刷新页面（Ctrl+Shift+R）后重试。');
      return root.SparkMD5.ArrayBuffer.hash(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    };
    root.DeviceBackupMd5 = md5;
    root.connectDeviceBackup = async port => api.connect(port,await import('/assets/vendor/esptool-0.7.0.js'),md5);
    root.connectDeviceDiagnostics = async port => api.connect(port,await import('/assets/flash-core/esp-transport.mjs'),md5,'diagnostics');
    root.connectDevicePhotoRepair = async port => api.connect(port,await import('/assets/vendor/esptool-0.7.0.js'),md5,'repair');
  }
})(typeof globalThis === 'object' ? globalThis : this,function(C, R) {
  async function connect(port, {ESPLoader,Transport}, md5, mode = 'backup') {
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
        // NVS 恢复只允许写存档分区。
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
    if (mode === 'repair' || mode === true) {
      let firmwareTable;
      driver.flashRepairPackage = async (images, progress) => {
        await R.validateImages(images);
        C.checkIdentity(await driver.identity());
        const originalTable = await driver.read(C.TABLE_OFFSET, C.TABLE_SIZE);
        R.validateDeviceTable(originalTable, md5);
        const tableImage = images.find(image => image.address === C.TABLE_OFFSET).data;
        const totalBytes = images.reduce((total, image) => total + image.data.length, 0);
        const completedBytes = [0];
        for (const image of images) completedBytes.push(completedBytes.at(-1) + image.data.length);
        driver.writeStarted = true;
        await loader.writeFlash({
          fileArray: images, flashSize:'keep', flashMode:'keep', flashFreq:'keep', eraseAll:false, compress:true,
          calculateMD5Hash:md5,
          reportProgress: (index, done, total) => {
            const written = completedBytes[index] + images[index].data.length * done / total;
            progress(Math.min(99, Math.floor(100 * written / totalBytes)));
          },
        });
        firmwareTable = tableImage;
      };
      driver.initializePhotoStorage = async () => {
        if (!firmwareTable) throw new Error('请先刷入已校验的修复固件。');
        const deviceTable = await driver.read(C.TABLE_OFFSET, C.TABLE_SIZE);
        R.validateDeviceTable(deviceTable, md5, true);
        if (!C.equal(firmwareTable, deviceTable.subarray(0, firmwareTable.length))) {
          throw new Error('刷入后的分区表校验失败。');
        }
        const range = new Uint8Array(8);
        const view = new DataView(range.buffer);
        view.setUint32(0, R.photoOffset, true);
        view.setUint32(4, R.photoSize, true);
        firmwareTable = undefined;
        // 固定版 RAM stub 的区域擦除命令，参数为小端起始地址和长度。
        await loader.checkCommand('erase photo storage', loader.ESP_ERASE_REGION, range, 0, 0, 30000);
        const erased = new Uint8Array(R.photoSize).fill(0xff);
        if (await loader.flashMd5sum(R.photoOffset, R.photoSize) !== md5(erased)) {
          throw new Error('照片区擦除后的校验失败。');
        }
      };
    }
    try {
      await loader.detectChip();
      connected = true;
      if ((mode !== 'diagnostics' && loader.chip?.CHIP_NAME !== 'ESP32-S3') || loader.secureDownloadMode) throw new Error('此设备或安全下载模式暂不支持存档备份。');
      const security = await loader.getSecurityInfo();
      // 加密计数按置位数奇偶决定是否启用，但第一版保守拒绝任何非零计数。
      if (security.flashCryptCnt !== 0 || security.parsedFlags.SECURE_BOOT_EN || security.parsedFlags.SECURE_DOWNLOAD_ENABLE) throw new Error('暂不支持启用加密或安全启动的设备。');
      if (loader.chip.postConnect) await loader.chip.postConnect(loader);
      await loader.runStub();
      if (!loader.IS_STUB) throw new Error('设备未能进入存档读取模式。');
      if (mode === 'diagnostics') return {
        chip: loader.chip.CHIP_NAME,
        async capacity() {
          const size = await loader.detectFlashSize();
          return size ? loader.flashSizeBytes(size) : 0;
        },
        readTable: () => driver.read(C.TABLE_OFFSET, C.TABLE_SIZE),
        close: () => driver.close(),
      };
      return driver;
    } catch (error) {
      try { await driver.close(); } catch { /* 原连接错误优先显示；没有写入设备。 */ }
      throw error;
    }
  }
  return {connect};
});
