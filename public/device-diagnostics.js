'use strict';
import {portApi, isSupported, selectPort, withPortLock} from './flash-core/usb-port.mjs';

export const openDiagnostics = (() => {
  const byId = id => document.getElementById(id);
  const menu = byId('tools-menu'), dialog = byId('detect-dialog'), retry = byId('detect-retry');
  const result = byId('detect-result'), close = byId('detect-close'), T = window.FLASHER_I18N.diagnostics;
  const select = byId('detect-select'), upload = byId('detect-upload'), partitions = byId('detect-partitions');
  let current = null;
  function browserInfo() {
    const ua = navigator.userAgent;
    const match = ua.match(/(Edg(?:A|iOS)?|OPR|Firefox|FxiOS|CriOS|Chrome|Version)\/([\d.]+)/);
    // Chrome also appears earlier in Edge and Opera user agents.
    const product = ua.match(/(Edg(?:A|iOS)?|OPR)\/([\d.]+)/) || match;
    const names = {Edg:'Edge',EdgA:'Edge',EdgiOS:'Edge',OPR:'Opera',FxiOS:'Firefox',CriOS:'Chrome',Version:'Safari'};
    const name = product ? (names[product[1]] || product[1])+' '+product[2] : '未知浏览器';
    const os = /iPhone|iPad|iPod/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' :
      /Windows/.test(ua) ? 'Windows' : /Macintosh/.test(ua) ? 'macOS' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux/.test(ua) ? 'Linux' : '未知系统';
    const policy = document.permissionsPolicy || document.featurePolicy;
    const serial = typeof navigator.serial?.requestPort === 'function';
    const transport = portApi();
    const known = transport && policy?.allowsFeature && (!policy.features || policy.features().includes(transport));
    return {name,os,secure:window.isSecureContext,serial,transport,policy:known ? policy.allowsFeature(transport) : null};
  }
  async function send(report) {
    const response = await fetch('/api/device-diagnostics', {method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify(report), signal:window.AbortSignal?.timeout?.(12000)});
    if (!response.ok) throw Error('upload');
    return response.json();
  }
  function line(id, value) {
    const node = byId(id);
    node.textContent = value || '';
    node.hidden = !value;
  }
  function clearDetails() {
    line('detect-device', '');
    line('detect-browser', '');
    line('detect-warning', '');
    partitions.open = false;
    partitions.hidden = true;
    byId('detect-rows').replaceChildren();
    upload.textContent = '';
    retry.hidden = true;
  }
  async function submit(report) {
    if (current === report) {
      retry.hidden = true;
      upload.textContent = T.sending;
    }
    try {
      const ack = await send(report);
      if (current === report) upload.textContent = T.sent+' · '+ack.id;
    } catch {
      if (current !== report) return;
      upload.textContent = T.uploadFailed;
      retry.hidden = false;
    }
  }
  function finish(report, entries) {
    if (current !== report) return;
    close.disabled = false;
    if (entries) {
      result.textContent = window.UsbPartitionTable.describe(entries);
      const rows = byId('detect-rows');
      for (const entry of entries) {
        const tr = rows.insertRow();
        for (const value of [entry.label, '0x'+entry.offset.toString(16).toUpperCase(), entry.size/1024+' KiB'])
          tr.insertCell().textContent = value;
      }
      partitions.hidden = false;
    } else if (report.status === 'failed') {
      result.textContent = ['select','connect'].includes(report.stage) ? T.connectFailed : T.failed+'：'+report.error;
    } else result.textContent = T[report.status];
    line('detect-device', [report.chip, report.bytes && report.bytes/1048576+' MiB Flash'].filter(Boolean).join(' · '));
    line('detect-browser', report.browser.name+' · '+report.browser.os);
    line('detect-warning', report.resetWarning && T.manualReset);
    select.textContent = T.reselect;
    select.hidden = !['failed','busy','cancelled'].includes(report.status);
    // 选择、授权或连接失败时没有实机信息，不上报，也不生成空编号。
    if (report.status === 'read' || (report.status === 'failed' && ['identity','table'].includes(report.stage))) {
      void submit(report);
    }
  }
  async function inspect(port, report) {
    report.stage = 'connect';
    const driver = await window.connectDeviceDiagnostics(port);
    try {
      report.chip = driver.chip;
      report.stage = 'identity';
      report.bytes = await driver.capacity();
      if (!(report.bytes>0)) { delete report.bytes; throw Error(T.noCapacity); }
      report.stage = 'table';
      const bytes = await driver.readTable();
      if (bytes[0] !== 0xaa || bytes[1] !== 0x50) throw Error(T.denied);
      const table = bytes.subarray(0,0xc00);
      const entries = window.UsbPartitionTable.parse(table, report.bytes/1048576, 0x8000, window.DeviceBackupMd5);
      report.table = window.DeviceBackupCore.toBase64(table);
      report.status = 'read';
      return entries;
    } finally {
      try { if ((await driver.close()).resetFailed) report.resetWarning = true; }
      catch { report.resetWarning = true; }
    }
  }
  const open = () => {
    if (dialog.open) return;
    menu.open = false;
    clearDetails();
    close.disabled = false;
    select.hidden = false;
    select.textContent = T.choose;
    result.textContent = T.guide;
    const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2,'0')).join('');
    const browser = browserInfo();
    current = {key,browser,attempt:0,stage:'browser',status:'pending'};
    dialog.showModal();
    if (!browser.secure) current.status = 'insecure';
    else if (browser.policy === false) current.status = 'policy';
    else if (!isSupported()) current.status = 'unsupported';
    if (current.status !== 'pending') finish(current);
    else select.focus();
  };
  select.onclick = async () => {
    if (!current || select.hidden) return;
    const {key,browser,attempt} = current;
    const report = {key,browser,attempt:attempt+1,stage:'select',status:'pending'};
    current = report;
    clearDetails();
    select.hidden = true;
    close.disabled = true;
    result.textContent = T.selecting;
    let entries;
    try {
      if (window.StickMonDeviceBackup?.serialInUse() || document.querySelector('ewt-install-dialog')) {
        report.status = 'busy';
      } else {
        // 直接在点击事件中请求串口，保留浏览器要求的用户激活状态。
        const port = await selectPort();
        if (!port) report.status = 'cancelled';
        else {
          result.textContent = T.pending;
          const acquired = await withPortLock(async () => { entries = await inspect(port, report); });
          if (!acquired) report.status = 'busy';
        }
      }
    } catch (error) {
      report.status = report.stage === 'select' && ['NotFoundError','AbortError'].includes(error.name) ? 'cancelled' : 'failed';
      if (report.status === 'failed') {
        report.error = String(error.message || error.name).replace(/^partitions\.bin\s*/, '').replace(/，请重新上传.*$/, '')
          .replace(/https?:\/\/\S+/gi, '[URL]').replace(/\b(?:[\da-f]{2}:){5}[\da-f]{2}\b/gi, '[MAC]').slice(0,240);
      }
    }
    finish(report, entries);
  };
  retry.onclick = () => { if (current && !retry.hidden) void submit(current); };
  close.onclick = () => {
    if (close.disabled) return;
    current = null;
    dialog.close();
  };
  dialog.addEventListener('cancel', event => event.preventDefault());
  return open;
})();
