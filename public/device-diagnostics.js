'use strict';
(() => {
  const byId = id => document.getElementById(id);
  const menu = byId('tools-menu'), dialog = byId('detect-dialog'), retry = byId('detect-retry');
  const result = byId('detect-result'), close = byId('detect-close'), T = window.FLASHER_I18N.diagnostics;
  let active = false, last = null;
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
    const known = policy?.allowsFeature && (policy.features?.().includes('serial') || serial);
    return {name,os,secure:window.isSecureContext,serial,policy:known ? policy.allowsFeature('serial') : null};
  }
  async function send(report) {
    const response = await fetch('/api/device-diagnostics', {method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify(report), signal:window.AbortSignal?.timeout?.(12000)});
    if (!response.ok) throw Error('upload');
    return response.json();
  }
  async function finish() {
    retry.classList.add('hidden');
    result.textContent = T.sending;
    try {
      const ack = await send(last);
      result.textContent = T[ack.status]+' '+T.sent+' · '+ack.id+(last.resetWarning ? ' · '+T.manualReset : '');
    } catch {
      result.textContent = T[last.status]+' '+T.uploadFailed;
      retry.classList.remove('hidden');
    } finally { active = false; close.disabled = false; }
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
      report.table = window.DeviceBackupCore.toBase64(bytes.subarray(0,0xc00));
      report.status = 'read';
    } finally {
      try { if ((await driver.close()).resetFailed) report.resetWarning = true; }
      catch { report.resetWarning = true; }
    }
  }
  byId('detect-entry').onclick = async () => {
    if (active) return;
    menu.open = false;
    active = true; close.disabled = true; retry.classList.add('hidden');
    result.textContent = T.pending;
    dialog.showModal();
    const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2,'0')).join('');
    const browser = browserInfo();
    const report = {key,browser,stage:'browser',status:'pending'};
    last = report;
    if (!browser.secure) report.status = 'insecure';
    else if (browser.policy === false) report.status = 'policy';
    else if (!browser.serial) report.status = 'unsupported';
    else if (window.StickMonDeviceBackup?.serialInUse() || document.querySelector('ewt-install-dialog')) report.status = 'busy';
    else {
      report.stage = 'select';
      void send(report).catch(() => {}); // Final submission also creates the row if this one was lost.
      try {
        const port = await navigator.serial.requestPort();
        if (navigator.locks) {
          await navigator.locks.request('stickmon-device-backup-serial',{ifAvailable:true},async lock => {
            if (!lock) { report.status='busy'; return; }
            await inspect(port, report);
          });
        } else await inspect(port, report);
      } catch (error) {
        report.status = report.stage === 'select' && error.name === 'NotFoundError' ? 'cancelled' : 'failed';
        if (report.status === 'failed') {
          report.error = (error.name+' · '+error.message)
            .replace(/https?:\/\/\S+/gi, '[URL]')
            .replace(/\b(?:[\da-f]{2}:){5}[\da-f]{2}\b/gi, '[MAC]').slice(0,240);
        }
      }
    }
    await finish();
  };
  retry.onclick = () => { if (!active && last) {active=true;close.disabled=true;void finish();} };
  close.onclick = () => dialog.close();
  dialog.addEventListener('cancel', event => { if (active) event.preventDefault(); });
  document.addEventListener('click', event => { if (!menu.contains(event.target)) menu.open = false; });
  menu.addEventListener('keydown', event => {
    if (event.key === 'Escape') { menu.open=false; menu.querySelector('summary').focus(); }
  });
})();
