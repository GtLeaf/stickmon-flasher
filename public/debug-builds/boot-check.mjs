import {CdcPort} from './cdc.mjs';

// 只接受固件本次启动输出的完整日志行，串口原始内容可能包含玩家数据，不转录到页面。
function bootLog(report) {
  const decoder = new TextDecoder();
  let partial = '';
  return bytes => {
    const lines = (partial + decoder.decode(bytes, {stream:true})).split(/\r\n|[\r\n]/);
    partial = lines.pop();
    if (partial.length > 1024) partial = '\0' + partial.slice(-512);
    for (const colored of lines) {
      const line = colored.replace(/\x1b\[[0-9;]*m/g, '');
      if (/^I \(\d+\) StickMon: Game save partition verified$/.test(line)) {
        report({bootVerified:true, manualResetRequired:false});
      } else if (/^E \(\d+\) StickMon: Game save unavailable\./.test(line)) {
        report({bootVerified:false, manualResetRequired:false, bootFailure:'设备报告存档不可用，请保留迁移备份。'});
      } else if (/^E \(\d+\) StickMon: (Invalid map\/menu resources|OTA boot health check failed)/.test(line) ||
                 /^Guru Meditation Error:/.test(line)) {
        report({bootVerified:false, manualResetRequired:false, bootFailure:'设备报告启动错误，请保留迁移备份。'});
      }
    }
  };
}

// Web Serial 未提供硬件序列号，只能复用原先授权的端口。WebUSB 还可用 USB 序列号核对重枚举后的设备。
function reconnectPort(original, event) {
  if (!(original instanceof CdcPort)) {
    if ((event.port || event.target) === original) return original;
    return;
  }
  const device = event.device;
  const old = original.device;
  if (device && (device === old || (old.serialNumber && device.serialNumber === old.serialNumber &&
      device.vendorId === old.vendorId && device.productId === old.productId))) return new CdcPort(device);
}

// 重枚举可能错过首条日志。只向重新打开的谷仓应用端口请求重发启动结果。
function requestBootStatus(port) {
  let writer;
  try {
    writer = port.writable.getWriter();
    writer.write(new TextEncoder().encode('SMON-HELLO\n')).catch(() => {});
  } catch { /* 接口不可写时仍可接收固件主动输出。 */ }
  finally { writer?.releaseLock(); }
}

export async function verifyFirstBoot(transport, reset, {querySdgoods = false, timeoutMs = querySdgoods ? 120000 : 30000, pollMs = 50} = {}) {
  let result;
  const report = value => { result ??= value; };
  const feed = bootLog(report);
  let stopped = false;
  let opening = false;
  let resetStarted = false;
  let consoleReader;
  const original = transport.device;
  const bus = original instanceof CdcPort ? globalThis.navigator?.usb : globalThis.navigator?.serial;
  async function connected(event) {
    const port = reconnectPort(original, event);
    if (!port || opening || stopped || !resetStarted) return;
    opening = true;
    try {
      // 重枚举会终止旧的 esptool 读取循环，重新打开同一串口，不再次触发复位。
      try { await transport.disconnect(); } catch { /* 旧设备已断开 */ }
      if (stopped) return;
      await port.open({baudRate:115200, bufferSize:65536});
      try {
        if (stopped) return;
        consoleReader = port.readable.getReader();
        const readLog = bootLog(report);
        if (querySdgoods) requestBootStatus(port);
        while (!stopped && !result) {
          const {done, value} = await consoleReader.read();
          if (done) break;
          readLog(value);
        }
      } finally {
        consoleReader?.releaseLock();
        consoleReader = undefined;
        await port.close();
      }
    } catch { /* 原端口不可用时，保留未确认状态，等待下一次连接或到期。 */ }
    finally { opening = false; }
  }
  // 固定版本的 ESPLoader 已经启动 readLoop 并持有 reader，SLIP read() 无法读取启动文本。
  transport.flushInput();
  bus?.addEventListener?.('connect', connected);
  const deadline = performance.now() + timeoutMs;
  let resetCompleted = false;
  try {
    Promise.resolve().then(() => { resetStarted = true; return reset(); }).then(() => { resetCompleted = true; }, () => {});
    while (!result) {
      const chunk = transport.peek();
      if (chunk.length) {
        transport.flushInput();
        feed(chunk);
      }
      const remaining = deadline - performance.now();
      if (result || remaining <= 0) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(remaining, pollMs)));
    }
    return result || {bootVerified:false, manualResetRequired:!resetCompleted,
      bootFailure:resetCompleted ? '未收到设备的首次启动存档校验结果，请检查设备画面并保留迁移备份。'
        : '未确认设备重启，请按 RESET 键并检查设备画面，保留迁移备份。'};
  } finally {
    stopped = true;
    bus?.removeEventListener?.('connect', connected);
    consoleReader?.cancel().catch(() => {});
  }
}
