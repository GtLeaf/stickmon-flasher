// 调试包的 USB 烧录入口。下载与布局校验全部完成后才开始擦写已声明的地址。
import {migrationProtocol} from './migration-protocol.mjs';
import { ESPLoader, Transport } from '../vendor/esptool-0.7.0.js';
import * as spark from '../vendor/spark-md5-3.0.2.js';
import { validateManifest, resolveParts } from './package-v2.mjs';
import * as saves from './save-core.mjs';
import { readDownload, readImage, packageFileUrl } from './firmware-download.mjs';
import { openMigrationJournal } from './migration-journal.mjs';
import { inspectMigrationState } from './migration-state.mjs';
import { prepareFlash } from './migration.mjs';
import { verifyFirstBoot } from './boot-check.mjs';
import { queryResourceIdentity, targetResourceIdentity } from './sdgoods-resources.mjs';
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
    files.set(file.name,await readImage(packageFileUrl(file.name,url),file,label,progress,log));
  }
  const table = manifest.files.find(file => file.targets.includes('@partitions'));
  progress({stage:'layout',file:table.name,label:'分区布局'});
  const parts = resolveParts(manifest,files.get(table.name),md5);
  return {manifest, url, images:parts.map(({file,address}) => ({file,address,data:files.get(file),label:labels.get(file)}))};
}

async function readRecoveryFile(blob) {
  if (blob == null) return undefined;
  if (!(blob instanceof Blob) || !blob.size || blob.size > 9 * 1024 * 1024) {
    throw Error('迁移原件的文件大小无效。');
  }
  let file;
  try { file = JSON.parse(await blob.text()); }
  catch { throw Error('无法读取迁移原件，请选择原机的备份文件。'); }
  if (!file || typeof file !== 'object' || Array.isArray(file)) throw Error('迁移原件格式无效。');
  return file;
}

export async function selectPort() {
  if (!isSupported()) throw Error('请在 HTTPS 页面使用支持 USB 串口的浏览器。');
  // 必须直接在点击事件中打开授权框；Android 即使提供蓝牙 Web Serial 也使用 USB 选择器。
  return useWebUSB()
    ? new CdcPort(await navigator.usb.requestDevice({ filters: [{ classCode: 2, subclassCode: 2 }] }))
    : await navigator.serial.requestPort();
}

export async function connect(log = () => {}, journal = openMigrationJournal(), selectedPort, probeSdgoods = false) {
  const port = selectedPort || await selectPort();
  const runningResources = probeSdgoods ? await queryResourceIdentity(port) : undefined;
  if (probeSdgoods) log(runningResources ? '已收到谷仓资源版本，待核对固件包。' : '设备未提供资源版本，将从闪存核对。');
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
  let safeToReset;
  async function migrationStatus() {
    safeToReset = false;
    const status = await inspectMigrationState(storage,md5,journal);
    safeToReset = status.state === 'normal' || status.state === 'backed-up';
    return status;
  }
  let active;
  let closing;
  async function flash(manifestUrl, progress, selection) {
    const report = (label, percent) => {
      if (percent === undefined || percent === 0) log(label);
      progress({stage:'migration',label,percent});
    };
    report('正在检查设备分区');
    const status = await migrationStatus();
    const recoveryFile = await readRecoveryFile(selection.recoveryFile);
    const recovery = status.state === 'pending' || status.state === 'uncertain' || recoveryFile !== undefined;
    if (recovery && (selection.project !== 'stickmon' || !migrationProtocol(selection.device))) {
      throw Error('请为这台设备选择 StickMon 对应设备的迁移固件。');
    }
    if (status.state === 'uncertain' && !recoveryFile && !selection.finishBlankInstall) throw Error('迁移状态无法确认，请选择这台设备的迁移前原件。');
    const pkg = await loadPackage(manifestUrl, progress, log);
    report('正在核对固件和存档分区');
    if (recovery && pkg.manifest.saveMigration !== migrationProtocol(selection.device)) throw Error('请选择支持存档迁移的对应设备的新版固件。');
    // 准备期间可能先更新迁移记录。若在首次擦写之前失败，关闭时重新判断能否复位。
    safeToReset = undefined;
    const plan = await prepareFlash({
      io:storage, device:selection.device, project:selection.project, images:pkg.images, md5, report, journal, recoveryFile, finishBlankInstall:selection.finishBlankInstall,
      runningResources, targetResources:runningResources && await targetResourceIdentity(pkg),
      packageId:[pkg.url.pathname,...pkg.manifest.files.map(file => file.sha256)].join('/'),
      onBackup:blob => progress({stage:'backup-ready',blob}),
      async validateSource(nvs, photos, backupOnly) {
        const { validatePlayerSource, loadPackagePreflight } = await import('./preflight.mjs');
        const {photoWarning} = await validatePlayerSource(nvs, photos, pkg.manifest.saveSchema, pkg.manifest.saveVersion,
          selection.device === 'sdgoods' ? 'sg_stickmon' : 'stickmon',
          () => loadPackagePreflight(pkg.manifest,pkg.url,progress,log));
        if (backupOnly) progress({stage:'photo-warning', label:'照片和游戏存档将迁移。旧助手等其他文件只保留在迁移前备份中，请下载留存。'});
        else if (photoWarning) progress({stage:'photo-warning', label:photoWarning});
      },
    });
    log('分区表校验通过，准备写入 '+plan.images.length+' 个镜像');
    for (const image of plan.images) {
      const {file,label,address,data} = image;
      const part = {file,label,address,size:data.length};
      progress({stage:'write-prepare', ...part});
      await plan.beforeImage?.(image);
      // 每个镜像由 esptool 独立写入并核验设备 MD5，之后才能推进迁移阶段。
      onFlashLine = line => {
        if (/^File\s+md5: [0-9a-f]{32}$/i.test(line)) progress({stage:'device-verify', ...part});
        if (line === 'Hash of data verified.') progress({stage:'device-verified', ...part});
      };
      used = true;
      try {
        await loader.writeFlash({
          fileArray:[image], flashSize:'keep', flashMode:'keep', flashFreq:'keep',
          eraseAll:false, compress:true, calculateMD5Hash:md5,
          reportProgress(_index,sent,total) {
            progress({stage:'write', ...part, sent, total, filePercent:Math.floor(100 * sent / total)});
            if (sent === total) progress({stage:'write-finish', ...part});
          },
        });
      } finally {
        onFlashLine = undefined;
      }
      await plan.afterImage?.(image);
    }
    await plan.finish();
    if (['v2-lite-1','sdgoods-lite-1'].includes(pkg.manifest.saveMigration)) {
      progress({stage:'boot-check',label:'等待设备确认存档'});
      const result = await verifyFirstBoot(transport, reset, {querySdgoods:pkg.manifest.saveMigration === 'sdgoods-lite-1'});
      if (result.bootVerified) await plan.confirmBoot?.();
      return {...result, migrated:plan.migrated};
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
  async function checkStandalone() {
    const status = await migrationStatus();
    if (!safeToReset) throw Error('无法确认存档分区完整，请先用对应设备的新版固件 完成迁移或恢复。');
    return status;
  }
  async function exclusive(operation) {
    if (closing || used || active) throw Error('USB 正忙或需要重新连接。');
    active = operation();
    try { return await active; }
    finally { active = null; }
  }
  return {
    migrationStatus: () => exclusive(migrationStatus),
    checkConnection: () => exclusive(()=>loader.readReg(loader.CHIP_DETECT_MAGIC_REG_ADDR,1500)),
    flash: (url,progress = () => {},selection = {}) => exclusive(()=>flash(url,progress,selection)),
    capture: (device,progress) => exclusive(async () => {
      await checkStandalone();
      return saves.capture(storage,device,md5,progress);
    }),
    migrationBackup: () => exclusive(async () => {
      const chip = await storage.identity();
      const pending = await journal.get(chip.mac);
      if (pending?.format === 'stickmon-blank-install') return null;
      const file = pending && await journal.latest(chip.mac,pending.sha256);
      if (!file) throw Error('此浏览器没有可验证的本次迁移备份。');
      return file;
    }),
    checkRestore: backup => exclusive(async () => {
      await checkStandalone();
      return saves.checkRestore(storage,backup,md5);
    }),
    restore: (backup,progress) => exclusive(async () => {
      const status = await checkStandalone();
      let invalidateBackup = status.state === 'backed-up';
      await saves.restore({...storage, async write(...args) {
        // restore 已核对设备、布局和全部数据长度，开始写入时才释放旧原件的指针。
        if (invalidateBackup) {
          safeToReset = undefined;
          await journal.finish(status.mac,status.sha256,'backed-up');
          invalidateBackup = false;
        }
        return storage.write(...args);
      }},backup,md5,progress);
      try { await reset(); return {manualResetRequired:false}; }
      catch { return {manualResetRequired:true}; }
    }),
    close() {
      closing ??= (async () => {
        try {
          await active?.catch(() => {});
          if (!used && safeToReset === undefined) {
            try { await migrationStatus(); }
            catch { /* 无法核对设备状态时，断开 USB 并保留下载模式。 */ }
          }
          if (!used && safeToReset) await reset();
        } finally {
          await transport.disconnect();
        }
      })();
      return closing;
    },
  };
}
