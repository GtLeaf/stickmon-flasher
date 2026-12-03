// 调试包的 USB 烧录入口。下载与布局校验全部完成后才开始擦写已声明的地址。
import { ESPLoader, Transport } from '../vendor/esptool-0.7.0.js';
import * as spark from '../vendor/spark-md5-3.0.2.js';
import { validateManifest, resolveParts } from './package-v2.mjs';
import * as saves from './save-core.mjs';
import { readDownload, readImage } from './firmware-download.mjs';
import { openMigrationJournal } from './migration-journal.mjs';
import { prepareFlash } from './migration.mjs';
import { verifyFirstBoot } from './boot-check.mjs';
import { CdcPort } from './cdc.mjs';

// 每条读命令只请求一个 stub 数据包，等摘要核对完才请求下一包。
const READ_BLOCK = 4096;
const READ_IDLE_TIMEOUT = 10000;
const SparkMD5 = spark.default || globalThis.SparkMD5;

function md5(bytes) {
  const buffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  return SparkMD5.ArrayBuffer.hash(buffer);
}

export const decodeBackup = (file, device) => saves.decodeBackup(file, device, md5);

function useWebUSB() {
  const android = navigator.userAgentData?.platform === 'Android' || /Android/i.test(navigator.userAgent);
  return !!navigator.usb?.requestDevice && (android || !navigator.serial?.requestPort);
}

export function isSupported() {
  return !!(globalThis.isSecureContext && globalThis.crypto?.subtle &&
    (navigator.serial?.requestPort || navigator.usb?.requestDevice));
}

class FlashTransport extends Transport {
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

function imageLabel(file) {
  const names = {'@bootloader':'引导程序','@partitions':'分区表',otadata:'启动配置',
    resmeta:'资源信息',resources:'资源包',littlefs:'资源包',spiffs:'资源包'};
  for (const target of file.targets) {
    if (Object.hasOwn(names,target)) return names[target];
    if (/^(ota_\d+|app|factory)$/.test(target)) return '主程序';
  }
  return file.name;
}

async function loadPackage(manifestUrl, progress, log) {
  const url = new URL(manifestUrl, location.href);
  progress({stage:'manifest',label:'固件清单'});
  const decoder = new TextDecoder();
  let text = '';
  await readDownload(url,chunk=>{ text += decoder.decode(chunk,{stream:true}); });
  text += decoder.decode();
  progress({stage:'verify',file:'manifest.json',label:'固件清单'});
  const manifest = validateManifest(JSON.parse(text));
  const files = new Map();
  const labels = new Map();
  for (const file of manifest.files) {
    const label = imageLabel(file);
    labels.set(file.name,label);
    files.set(file.name,await readImage(new URL(file.name,url),file,label,progress,log));
  }
  const table = manifest.files.find(file => file.targets.includes('@partitions'));
  progress({stage:'layout',file:table.name,label:'分区布局'});
  const parts = resolveParts(manifest,files.get(table.name),md5);
  log('分区表校验通过，准备写入 '+parts.length+' 个镜像');
  return {manifest, images:parts.map(({file,address}) => ({file,address,data:files.get(file),label:labels.get(file)}))};
}

export async function connect(log = () => {}) {
  if (!isSupported()) throw Error('请在 HTTPS 页面使用支持 USB 串口的浏览器。');
  // 必须直接在点击事件中打开授权框；Android 即使提供蓝牙 Web Serial 也使用 USB 选择器。
  const port = useWebUSB()
    ? new CdcPort(await navigator.usb.requestDevice({ filters: [{ classCode: 2, subclassCode: 2 }] }))
    : await navigator.serial.requestPort();
  const transport = new FlashTransport(port, false);
  let partial = '';
  let onFlashLine;
  function terminalWrite(chunk) {
    const lines = (partial + chunk).split(/\r\n|[\r\n]/);
    partial = lines.pop();
    for (const line of lines) {
      // 每块的地址和百分比已由 reportProgress 汇总到当前镜像的一行。
      const message = line.trim();
      if (!message || /^Writing at 0x[0-9a-f]+\.\.\. \(\d+%\)$/i.test(message)) continue;
      log(line);
      onFlashLine?.(message);
    }
  }
  const loader = new ESPLoader({ transport, baudrate: 115200, romBaudrate: 115200,
    serialOptions: {bufferSize: 64 * 1024},
    terminal: { clean() { partial = ''; }, write: terminalWrite, writeLine(line) { terminalWrite(line + '\n'); } } });
  loader.FLASH_READ_TIMEOUT = READ_IDLE_TIMEOUT;
  let usbOtg;
  try {
    await loader.detectChip();
    if (loader.secureDownloadMode) throw Error('安全下载模式不支持调试包烧录。');
    await loader.chip.postConnect?.(loader);
    await loader.runStub();
    if (!loader.IS_STUB) throw Error('无法启动 ESP 烧录程序。');
    usbOtg = await loader.usesUsbOtg();
  } catch (error) {
    terminalWrite('\n');
    try { await transport.disconnect(); } catch { /* 保留原始连接错误 */ }
    throw error;
  }

  async function reset() {
    await transport.setDTR(false);
    await transport.setRTS(true);
    await loader.after('hard_reset', usbOtg);
  }

  let used = false;
  let keepDownloadMode = false;
  let active;
  let closing;
  async function flash(manifestUrl, progress, selection) {
    const pkg = await loadPackage(manifestUrl, progress, log);
    const report = (label, percent) => progress({stage:'migration',label,percent});
    report('正在检查设备分区');
    // 一旦发现半途迁移的设备，关闭连接也不能把它重启到已被覆盖的旧布局。
    keepDownloadMode = true;
    const plan = await prepareFlash({
      io:storage, device:selection.device, project:selection.project, images:pkg.images, md5, report,
      onBackup:blob => progress({stage:'backup-ready',blob}),
      async validateSource(nvs, photos) {
        const { validatePlayerSource } = await import('./preflight.mjs');
        await validatePlayerSource(nvs, photos, pkg.manifest.saveSchema, pkg.manifest.saveVersion);
      },
    });
    const images = plan.images;
    const parts = images.map(({file, label, address, data}) => ({file, label, address, size:data.length}));
    let index = 0;
    // 固定版 esptool 只对传输块提供回调。这两行分别位于设备 MD5 命令前和比对成功后。
    onFlashLine = line => {
      if (/^File\s+md5: [0-9a-f]{32}$/i.test(line)) {
        progress({stage:'device-verify', ...parts[index]});
      } else if (line === 'Hash of data verified.') {
        progress({stage:'device-verified', ...parts[index]});
        if (index + 1 < parts.length) progress({stage:'write-prepare', ...parts[index + 1]});
      }
    };
    // 写入中断时保留下载模式，重连后可重新刷入整个调试包。
    used = true;
    try {
      progress({stage:'write-prepare', ...parts[0]});
      await loader.writeFlash({
        fileArray: images, flashSize: 'keep', flashMode: 'keep', flashFreq: 'keep',
        eraseAll: false, compress: true, calculateMD5Hash: md5,
        reportProgress(current, sent, total) {
          index = current;
          progress({stage:'write', ...parts[index], sent, total, filePercent:Math.floor(100 * sent / total)});
          if (sent === total) progress({stage:'write-finish', ...parts[index]});
        },
      });
    } finally {
      onFlashLine = undefined;
    }
    await plan.finish();
    if (pkg.manifest.saveMigration === 'v2-lite-1') {
      progress({stage:'boot-check',label:'等待设备确认存档'});
      return {...await verifyFirstBoot(transport, reset), migrated:plan.migrated};
    }
    progress({ stage: 'reset' });
    try { await reset(); }
    catch { return { manualResetRequired: true }; }
    return { manualResetRequired: false };
  }
  const storage = {
    async identity() {
      const security = await loader.getSecurityInfo();
      if (security.flashCryptCnt !== 0 || security.parsedFlags.SECURE_BOOT_EN ||
          security.parsedFlags.SECURE_DOWNLOAD_ENABLE) throw Error('此设备已启用加密或安全启动。');
      const size = await loader.detectFlashSize();
      return {family:loader.chip.CHIP_NAME, mac:(await loader.chip.readMac(loader)).toLowerCase(),
        flashSize:loader.flashSizeBytes(size || '')};
    },
    async read(offset, size, progress = () => {}) {
      const data = new Uint8Array(size);
      for (let pos = 0; pos < size; pos += READ_BLOCK) {
        const count = Math.min(READ_BLOCK, size - pos);
        const address = offset + pos;
        let step = '读取数据';
        try {
          const chunk = await loader.readFlash(address, count);
          step = '核对数据摘要';
          const digest = await transport.read(READ_IDLE_TIMEOUT);
          const hex = Array.from(digest || [], b => b.toString(16).padStart(2,'0')).join('');
          if (chunk.length !== count || md5(chunk) !== hex) throw Error('设备返回的数据校验失败');
          data.set(chunk,pos);
        } catch (error) {
          throw Error(`USB 在 0x${address.toString(16)} ${step}时中断，请重新连接后重试。（${error.message}）`, {cause:error});
        }
        progress((pos + count) * 100 / size);
      }
      return data;
    },
    digest: (offset, size) => loader.flashMd5sum(offset, size),
    async write(offset, data, progress = () => {}) {
      used = true;
      await loader.writeFlash({fileArray:[{address:offset,data}],flashSize:'keep',flashMode:'keep',
        flashFreq:'keep',eraseAll:false,compress:true,calculateMD5Hash:md5,
        reportProgress:(_i,done,total)=>progress(100 * done / total)});
    },
  };
  async function checkPending(device) {
    if (device !== 'waveshare-v2' || !globalThis.indexedDB) return;
    const chip = await storage.identity();
    if (await openMigrationJournal().get(chip.mac)) {
      keepDownloadMode = true;
      throw Error('上次分区迁移尚未完成，请先重新刷入新版微雪 V2 Lite。');
    }
  }
  async function exclusive(operation) {
    if (closing || used || active) throw Error('USB 正忙或需要重新连接。');
    active = operation();
    try { return await active; }
    finally { active = null; }
  }
  return {
    checkConnection: () => exclusive(()=>loader.readReg(loader.CHIP_DETECT_MAGIC_REG_ADDR,1500)),
    flash: (url,progress = () => {},selection = {}) => exclusive(()=>flash(url,progress,selection)),
    capture: (device,progress) => exclusive(async () => {
      await checkPending(device);
      return saves.capture(storage,device,md5,progress);
    }),
    migrationBackup: () => exclusive(async () => {
      const chip = await storage.identity();
      const journal = openMigrationJournal();
      if (await journal.get(chip.mac)) keepDownloadMode = true;
      const file = await journal.latest(chip.mac);
      if (!file) throw Error('此浏览器没有这台设备的迁移前备份。');
      await decodeBackup(new Blob([JSON.stringify(file)]),'waveshare-v2');
      return file;
    }),
    checkRestore: backup => exclusive(async () => {
      await checkPending(backup.device);
      return saves.checkRestore(storage,backup,md5);
    }),
    restore: (backup,progress) => exclusive(async () => {
      await checkPending(backup.device);
      await saves.restore(storage,backup,md5,progress);
      try { await reset(); return {manualResetRequired:false}; }
      catch { return {manualResetRequired:true}; }
    }),
    close() {
      closing ??= (async () => {
        try {
          await active?.catch(() => {});
          if (!used && !keepDownloadMode) await reset();
        } finally {
          await transport.disconnect();
        }
      })();
      return closing;
    },
  };
}
