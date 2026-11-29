// 调试包的 USB 烧录入口。下载与布局校验全部完成后才开始擦写已声明的地址。
import { ESPLoader, Transport } from '../vendor/esptool-0.7.0.js';
import * as spark from '../vendor/spark-md5-3.0.2.js';
import { validateManifest, resolveParts } from './package.mjs';
import { CdcPort } from './cdc.mjs';

const SparkMD5 = spark.default || globalThis.SparkMD5;

function md5(bytes) {
  const buffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  return SparkMD5.ArrayBuffer.hash(buffer);
}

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

async function download(url) {
  const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(120000) });
  if (!response.ok) throw Error(`无法下载 ${url.pathname.split('/').pop()}（HTTP ${response.status}）。`);
  return response;
}

async function loadPackage(manifestUrl, progress, log) {
  progress({ stage: 'validate', percent: 0 });
  const url = new URL(manifestUrl, location.href);
  const manifest = validateManifest(await (await download(url)).json());
  const files = new Map();
  const totalSize = manifest.files.reduce((total, file) => total + file.size, 0);
  let loaded = 0;
  for (const file of manifest.files) {
    progress({ stage: 'validate', percent: Math.floor(100 * loaded / totalSize), file: file.name });
    const response = await download(new URL(file.name, url));
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== file.size) throw Error(`${file.name} 的文件大小与清单不符。`);
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const hex = Array.from(hash, b => b.toString(16).padStart(2, '0')).join('');
    if (hex !== file.sha256) throw Error(`${file.name} 未通过 SHA-256 校验。`);
    log(file.name + ' SHA-256 校验通过');
    files.set(file.name, bytes);
    loaded += file.size;
  }
  const table = manifest.files.find(file => file.targets.includes('@partitions'));
  const parts = resolveParts(manifest, files.get(table.name), md5);
  log('分区表校验通过，准备写入 ' + parts.length + ' 个镜像');
  progress({ stage: 'validate', percent: 100 });
  return parts.map(({ file, address }) => ({ file, address, data: files.get(file) }));
}

export async function connect(log = () => {}) {
  if (!isSupported()) throw Error('请在 HTTPS 页面使用支持 USB 串口的浏览器。');
  // 必须直接在点击事件中打开授权框；Android 即使提供蓝牙 Web Serial 也使用 USB 选择器。
  const port = useWebUSB()
    ? new CdcPort(await navigator.usb.requestDevice({ filters: [{ classCode: 2, subclassCode: 2 }] }))
    : await navigator.serial.requestPort();
  const transport = new FlashTransport(port, false);
  let partial = '';
  function terminalWrite(chunk) {
    const lines = (partial + chunk).split(/\r\n|[\r\n]/);
    partial = lines.pop();
    for (const line of lines) {
      // 每块的地址和百分比已由 reportProgress 汇总到当前镜像的一行。
      if (line.trim() && !/^Writing at 0x[0-9a-f]+\.\.\. \(\d+%\)$/i.test(line.trim())) log(line);
    }
  }
  const loader = new ESPLoader({ transport, baudrate: 115200, romBaudrate: 115200,
    terminal: { clean() { partial = ''; }, write: terminalWrite, writeLine(line) { terminalWrite(line + '\n'); } } });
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
  let active;
  let closing;
  async function flash(manifestUrl, progress) {
    const images = await loadPackage(manifestUrl, progress, log);
    const starts = [0];
    for (const image of images) starts.push(starts.at(-1) + image.data.length);
    // 写入中断时保留下载模式，重连后可重新刷入整个调试包。
    used = true;
    progress({ stage: 'write', percent: 0 });
    await loader.writeFlash({
      fileArray: images, flashSize: 'keep', flashMode: 'keep', flashFreq: 'keep',
      eraseAll: false, compress: true, calculateMD5Hash: md5,
      reportProgress(index, done, total) {
        const loaded = starts[index] + images[index].data.length * done / total;
        progress({ stage: 'write', percent: Math.min(99, Math.floor(100 * loaded / starts.at(-1))), file: images[index].file,
          address: images[index].address, filePercent: Math.floor(100 * done / total) });
      },
    });
    progress({ stage: 'write', percent: 100 });
    progress({ stage: 'reset' });
    try { await reset(); }
    catch { return { manualResetRequired: true }; }
    return { manualResetRequired: false };
  }
  return {
    async flash(url, onProgress = () => {}) {
      if (closing || used || active) throw Error('请重新连接设备后再开始烧录。');
      active = flash(url, onProgress);
      try { return await active; }
      finally { active = null; }
    },
    close() {
      closing ??= (async () => {
        try {
          await active?.catch(() => {});
          if (!used) await reset();
        } finally {
          await transport.disconnect();
        }
      })();
      return closing;
    },
  };
}
