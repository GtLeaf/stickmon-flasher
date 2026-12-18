import './save.mjs';
import {selectPort, withPortLock} from './flash-core/usb-port.mjs';
import {createSerialReader} from './debug-builds/serial-monitor.mjs';
export {openDiagnostics} from './device-diagnostics.js';

// 只读应用日志，不启动刷机程序，也不切换设备的复位信号。
export const openDebug = (function initDebugConsole() {
  const T = window.FLASHER_I18N.debug;
  const A = window.StickMonAnalytics || {track() {}};
  const byId = id => document.getElementById(id);
  const overlay = byId('dbg-overlay');
  const logEl = byId('dbg-log');
  const statusEl = byId('dbg-status');
  const connBtn = byId('dbg-conn');

  byId('dbg-title').textContent = T.title;
  byId('dbg-entry').textContent = T.entry;
  connBtn.textContent = T.connect;
  byId('dbg-clear').textContent = T.clear;
  byId('dbg-close').textContent = T.close;
  statusEl.textContent = T.statusIdle;

  let session, text = '', timer;
  function draw() {
    clearTimeout(timer);
    timer = undefined;
    const follow = logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 24;
    logEl.textContent = text;
    if (follow) logEl.scrollTop = logEl.scrollHeight;
  }
  function append(chunk) {
    // 手机的 CDC 可能每 64 字节回调一次，合并显示，保留有限长度。
    text += chunk;
    if (text.length > 200000) text = text.slice(-100000);
    if (!timer) timer = setTimeout(draw, 80);
  }
  const reader = createSerialReader(append, (message, lost) => {
    if (lost) append('\n' + message + '\n');
  }, () => {
    statusEl.textContent = T.statusConnected;
    connBtn.textContent = T.disconnect;
    connBtn.disabled = false;
    A.track('serial_connected', {debug_source:'debug_console'});
  });

  async function connect() {
    if (session) return;
    if (window.StickMonDeviceBackup?.serialInUse() || document.querySelector('ewt-install-dialog, #detect-dialog[open]')) {
      append(T.busy + '\n');
      return;
    }
    const job = session = {stopping:false};
    connBtn.disabled = true;
    statusEl.textContent = T.selecting;
    window.StickMonDeviceBackup?.setDebugConnected(true);
    try {
      const port = await selectPort();
      if (!port || job.stopping) return;
      job.port = port;
      statusEl.textContent = T.connecting;
      const acquired = await withPortLock(() => {
        if (!job.stopping) return reader.start(port);
      });
      if (!acquired) append(T.busy + '\n');
    } catch (error) {
      if (!job.stopping && !['NotFoundError','AbortError'].includes(error.name)) {
        append(T.connectFailed + error.message + '\n');
      }
    } finally {
      session = undefined;
      window.StickMonDeviceBackup?.setDebugConnected(false);
      connBtn.disabled = false;
      connBtn.textContent = T.connect;
      statusEl.textContent = T.statusIdle;
      draw();
    }
  }

  async function disconnect() {
    if (!session || session.stopping) return;
    session.stopping = true;
    connBtn.disabled = true;
    statusEl.textContent = T.closing;
    try { await reader.stop(); }
    catch { append(T.disconnected + '\n'); }
  }
  function unplug(event) {
    const device = event.port || event.device || event.target;
    const port = session?.port;
    if (!port || session.stopping || (device !== port && device !== port.device)) return;
    append(T.disconnected + '\n');
    void disconnect();
  }
  navigator.serial?.addEventListener?.('disconnect', unplug);
  navigator.usb?.addEventListener?.('disconnect', unplug);
  window.addEventListener('pagehide', disconnect);
  byId('dbg-close').onclick = () => {
    overlay.classList.add('hidden');
    return disconnect();
  };
  byId('dbg-clear').onclick = () => { text = ''; draw(); };
  connBtn.onclick = () => session ? disconnect() : connect();
  return () => {
    byId('tools-menu').open = false;
    overlay.classList.remove('hidden');
    A.track('debug_opened', {debug_source:'serial_console'});
  };
})();
