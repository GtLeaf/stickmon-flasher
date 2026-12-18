// 串口选择和访问互斥。检查首页入口时不加载 esptool，也不请求用户授权。
import { CdcPort } from './cdc.mjs';

export function portApi() {
  const android = navigator.userAgentData?.platform === 'Android' || /Android/i.test(navigator.userAgent);
  const serial = typeof navigator.serial?.requestPort === 'function';
  // Android 的 Web Serial 可能仅支持蓝牙，优先选择 USB CDC-ACM。
  if (typeof navigator.usb?.requestDevice === 'function' && (android || !serial)) return 'usb';
  return serial ? 'serial' : null;
}

export function isSupported() {
  return !!(globalThis.isSecureContext && globalThis.crypto?.subtle && portApi());
}

export async function selectPort() {
  if (!isSupported()) throw Error('请在 HTTPS 页面使用支持 USB 串口的浏览器。');
  // 保持在点击事件中直接打开授权框，不能先等待网络请求或跨标签页锁。
  if (portApi() === 'usb') {
    const device = await navigator.usb.requestDevice({filters:[{classCode:2, subclassCode:2}]});
    return new CdcPort(device);
  }
  return navigator.serial.requestPort();
}

// 与刷机、存档共用跨标签页的串口锁，直到读完并关闭设备才释放。
export async function withPortLock(use) {
  if (!navigator.locks) {
    await use();
    return true;
  }
  return navigator.locks.request('stickmon-device-backup-serial', {ifAvailable:true}, async lock => {
    if (!lock) return false;
    await use();
    return true;
  });
}
