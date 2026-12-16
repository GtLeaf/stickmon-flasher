import './save.mjs';
export {openDiagnostics} from './device-diagnostics.js';

// ---- 串口调试弹窗（替代 esp-web-tools 的 Logs & Console，文案见 FLASHER_I18N.debug）----
export const openDebug = (function initDebugConsole() {
  if (!('serial' in navigator)) { document.getElementById('dbg-entry').disabled = true; return; }
  const T = window.FLASHER_I18N.debug;
  const A = window.StickMonAnalytics || {track() {}};
  const entry = document.getElementById('dbg-entry');
  const overlay = document.getElementById('dbg-overlay');
  const logEl = document.getElementById('dbg-log');
  const statusEl = document.getElementById('dbg-status');
  const connBtn = document.getElementById('dbg-conn');

  document.getElementById('dbg-title').textContent = T.title;
  entry.textContent = T.entry;
  connBtn.textContent = T.connect;
  document.getElementById('dbg-clear').textContent = T.clear;
  document.getElementById('dbg-close').textContent = T.close;
  statusEl.textContent = T.statusIdle;
  entry.classList.remove('hidden');

  let port = null, reader = null;

  function append(text) {
    logEl.textContent += text;
    // 限制长度，避免长时间挂机撑爆内存
    if (logEl.textContent.length > 200000) {
      logEl.textContent = logEl.textContent.slice(-100000);
    }
    logEl.scrollTop = logEl.scrollHeight;
  }

  async function disconnect() {
    const r = reader; reader = null;
    if (r) await r.cancel().catch(() => {});
    if (port) { await port.close().catch(() => {}); port = null; }
    window.StickMonDeviceBackup?.setDebugConnected(false);
    connBtn.textContent = T.connect;
    statusEl.textContent = T.statusIdle;
  }

  async function connect() {
    if (window.StickMonDeviceBackup?.isBusy()) { append('设备正在备份或恢复，请结束后再连接调试。\n'); return; }
    try {
      port = await navigator.serial.requestPort();
    } catch { port = null; return; } // 用户取消选择，静默返回
    try {
      await port.open({ baudRate: 115200 });
    } catch (e) {
      append(T.connectFailed + e.message + '\n');
      A.track('serial_connect_failed', { error_code: 'open_failed' });
      port = null;
      return;
    }
    A.track('serial_connected', { debug_source: 'debug_console' });
    window.StickMonDeviceBackup?.setDebugConnected(true);
    connBtn.textContent = T.disconnect;
    statusEl.textContent = T.statusConnected;
    const decoder = new TextDecoder();
    try {
      while (port && port.readable) {
        reader = port.readable.getReader();
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            append(decoder.decode(value, { stream: true }));
          }
        } finally {
          reader.releaseLock();
          reader = null;
        }
        if (!port) break; // 主动断开
        append('\n' + T.disconnected + '\n');
        break;
      }
    } catch (e) {
      append('\n' + T.connectFailed + e.message + '\n');
    }
    await disconnect();
  }

  const open = () => {
    document.getElementById('tools-menu').open = false;
    overlay.classList.remove('hidden');
    A.track('debug_opened', { debug_source: 'serial_console' });
  };
  document.getElementById('dbg-close').onclick = async () => {
    overlay.classList.add('hidden');
    await disconnect();
  };
  document.getElementById('dbg-clear').onclick = () => { logEl.textContent = ''; };
  connBtn.onclick = () => (port ? disconnect() : connect());
  return open;
})();
