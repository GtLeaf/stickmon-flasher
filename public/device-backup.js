'use strict';
// 实体设备操作入口。与模拟器存档完全独立，不向服务器发送文件。
(function() {
  const C = window.DeviceBackupCore;
  const Z = window.DeviceBackupZip;
  const T = window.FLASHER_I18N.backup;
  const P = window.FLASHER_I18N.photoStorageRepair;
  const section = document.getElementById('device-backup');
  const dialog = document.getElementById('backup-dialog');
  const title = document.getElementById('backup-title');
  const note = document.getElementById('backup-note');
  const detail = document.getElementById('backup-detail');
  const progress = document.getElementById('backup-progress');
  const status = document.getElementById('backup-status');
  const actions = document.getElementById('backup-actions');
  const close = document.getElementById('backup-close');
  const fileInput = document.getElementById('backup-file');
  const supported = 'serial' in navigator && window.isSecureContext && Boolean(navigator.locks);
  let target = null, busy = false, debugConnected = false, pendingCancel = null, returnFocus = null, resetWarning = '';
  let fileRequest = 0;
  const approvedFlash = new WeakSet();

  function message(text, error = false) {
    status.textContent = text;
    status.classList.toggle('error', error);
  }
  function buttons(items) {
    actions.replaceChildren();
    for (const item of items) {
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'btn small ' + (item.style || 'secondary');
      button.textContent = item.text;
      button.disabled = Boolean(item.disabled);
      // run 在点击栈内调用，保留串口选择、文件保存的浏览器用户激活。
      button.onclick = () => {
        try { Promise.resolve(item.run()).catch(error => message(friendlyError(error), true)); }
        catch (error) { message(friendlyError(error), true); }
      };
      actions.appendChild(button);
    }
  }
  function check(text, onChange) {
    const label = document.createElement('label'); label.className = 'backup-check';
    const input = document.createElement('input'); input.type = 'checkbox';
    label.append(input,document.createTextNode(text));
    input.onchange = () => onChange(input.checked);
    detail.appendChild(label);
  }
  function display(heading, description) {
    title.textContent = heading; note.textContent = description;
    detail.replaceChildren(); progress.hidden = true; message(''); actions.replaceChildren();
  }
  function setBusy(value) {
    busy = value;
    section.setAttribute('aria-busy',String(value));
    document.querySelectorAll('.device-card, .game-tab, .flash-btn, #dbg-conn, #backup-export, #backup-import').forEach(button => {
      if (value) { button.dataset.backupWasDisabled = String(button.disabled); button.disabled = true; }
      else if ('backupWasDisabled' in button.dataset) { button.disabled = button.dataset.backupWasDisabled === 'true'; delete button.dataset.backupWasDisabled; }
    });
    close.disabled = value && !pendingCancel;
  }
  function open() {
    if (busy || document.querySelector('ewt-install-dialog') || debugConnected) {
      document.getElementById('backup-inline-status').textContent = T.operationActive;
      return false;
    }
    returnFocus = document.activeElement;
    if (!dialog.open) dialog.showModal();
    return true;
  }
  function dismiss() {
    if (pendingCancel) { pendingCancel(false); return; }
    if (busy) return;
    dialog.close(); returnFocus?.focus();
  }
  close.onclick = dismiss;
  dialog.addEventListener('cancel', event => {event.preventDefault();dismiss();});
  dialog.addEventListener('close', () => {fileRequest++;});
  function friendlyError(error) {
    if (error.name === 'NotFoundError' || error.name === 'AbortError') return T.cancelled;
    if (/port|serial|open|network|timeout|timed out|disconnect/i.test(error.message)) return T.connectionFailed;
    return error.message || T.failed;
  }
  function filename(file, prefix = 'stickmon-v2', extension = 'stickmon-backup') {
    return `${prefix}-${file.createdAt.replace(/[:.]/g,'-')}.${extension}`;
  }
  async function download(file, prefix) {
    const blob = new Blob([JSON.stringify(file)],{type:'application/json'});
    downloadBlob(blob, filename(file, prefix));
  }
  function downloadBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url; link.download = name; link.hidden = true;
    // 使用浏览器普通下载，避免文件选择器对自定义扩展名的限制。
    dialog.appendChild(link);
    try { link.click(); }
    finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url),60000); }
  }
  function moveProgress(text, value) {
    progress.hidden = false; progress.value = value;
    message(`${text} ${value}%`);
  }
  async function exclusive(run) {
    return navigator.locks.request('stickmon-device-backup-serial',{ifAvailable:true},async lock => {
      if (!lock) throw new Error(T.otherPage);
      return run();
    });
  }
  async function withDevice(run, connect = window.connectDeviceBackup) {
    if (busy) return;
    setBusy(true); close.disabled = true;
    resetWarning = '';
    let driver = null, success = false;
    try {
      // 必须在点击栈内弹出设备选择，再加载串口库。
      const port = await navigator.serial.requestPort();
      return await exclusive(async () => {
        message(T.connecting);
        driver = await connect(port);
        try {
          const result = await run(driver);
          success = true;
          return result;
        } finally {
          pendingCancel = null;
          try {
            const result = await driver.close(success || !driver.writeStarted);
            if (result.resetFailed) resetWarning = T.manualReset;
          } catch { resetWarning = T.disconnectedReset; }
        }
      });
    } finally {
      pendingCancel = null;
      setBusy(false); close.disabled = false;
    }
  }
  function continueFlash(button) {
    dismiss(); approvedFlash.add(button); button.click();
  }
  function offerBackup(flashButton = null) {
    display(T.backupTitle,T.backupNote + ' ' + T.zipNote);
    let confirmed = false;
    const exportBackup = async includePhotos => {
      buttons([]);
      try {
        const file = await withDevice(driver => includePhotos
          ? Z.captureZip(driver, window.DeviceBackupMd5, (part, value) => moveProgress(part === 'photos' ? T.readingPhotos : T.readingNvs, value))
          : C.capture(driver, window.DeviceBackupMd5, value => moveProgress(T.reading, value)));
        const save = includePhotos
          ? () => downloadBlob(new Blob([file.bytes], {type:'application/zip'}), filename(file, 'stickmon-v2-full', 'zip'))
          : () => download(file);
        display(T.readComplete,(includePhotos ? T.zipSaveNote : T.saveNote) + resetWarning);
        buttons([{text:includePhotos ? T.saveZip : T.saveFile,style:'backup-primary',run:async () => {
          await save(); message(T.saveConfirm);
          if (flashButton) buttons([{text:T.continueFlash,style:'backup-primary',run:()=>continueFlash(flashButton)},{text:T.saveAgain,run:save}]);
        }}]);
      } catch (error) {
        display(T.backupFailed,T.backupFailedNote);message(friendlyError(error),true);
        buttons([{text:T.retryBackup,run:()=>offerBackup(flashButton)}]);
      }
    };
    const render = () => buttons([
      {text:T.connectReadZip,style:'backup-primary',disabled:!confirmed,run:()=>exportBackup(true)},
      {text:T.connectRead,disabled:!confirmed,run:()=>exportBackup(false)},
    ]);
    check(T.confirmBoard, value => {confirmed=value;render();});
    render();
  }
  function showFlashOptions(button, repairManifest) {
    display(repairManifest ? P.preflightTitle : T.preflightTitle,
      repairManifest ? P.preflightNote : T.preflightNote);
    buttons([
      {text:T.backupFirst,style:'backup-primary',run:()=>offerBackup(button)},
      {text:T.flashDirect,run:()=>continueFlash(button)},
    ]);
    if (repairManifest) {
      const link = document.createElement('button');
      link.type = 'button';
      link.className = 'backup-repair-link';
      link.textContent = P.entry;
      link.onclick = () => confirmPhotoRepair(button, repairManifest);
      actions.appendChild(link);
    }
  }
  function confirmPhotoRepair(button, manifestUrl) {
    display(P.confirmTitle, P.confirmNote);
    const warning = document.createElement('p');
    warning.className = 'backup-repair-warning';
    warning.textContent = P.clearAlbum;
    detail.appendChild(warning);
    buttons([
      {text:P.back,run:()=>showFlashOptions(button, manifestUrl)},
      {text:P.confirm,style:'flash-btn',run:()=>runPhotoRepair(button, manifestUrl)},
    ]);
    actions.querySelector('button').focus();
  }
  async function runPhotoRepair(button, manifestUrl) {
    display(P.working, P.keepConnected);
    try {
      const initializationError = await withDevice(async driver => {
        message(P.downloading);
        const images = await window.PhotoStorageRepair.downloadPackage(manifestUrl, window.fetch);
        moveProgress(P.flashing, 0);
        await driver.flashRepairPackage(images, value => moveProgress(P.flashing, value));
        progress.hidden = true;
        message(P.initializing);
        try {
          await driver.initializePhotoStorage();
        } catch (error) {
          return error;
        }
        return null;
      }, window.connectDevicePhotoRepair);
      if (initializationError) {
        display(P.partialFailure, P.failedNote + resetWarning);
        message(friendlyError(initializationError), true);
      } else {
        display(P.complete, P.tryCamera + resetWarning);
      }
    } catch (error) {
      display(P.failed, P.failedNote + resetWarning);
      message(friendlyError(error), true);
      buttons([{text:P.retry,run:()=>confirmPhotoRepair(button, manifestUrl)}]);
    }
  }
  function describeFile(backup) {
    const text = document.createElement('p');
    text.textContent = T.fileSummary.replace('{time}',new Date(backup.file.createdAt).toLocaleString('zh-CN')).replace('{mac}',backup.file.chip.mac);
    detail.appendChild(text);
  }
  async function offerRestore(backup) {
    display(T.restoreTitle,T.restoreNote);
    describeFile(backup);
    let confirmed = false;
    const render = () => buttons([{text:T.connectOriginal,disabled:!confirmed,run:async () => {
      let rollback = null, writing = false;
      buttons([]);
      try {
        const restored = await withDevice(async driver => {
          message(T.preparingRestore);
          rollback = await C.prepareRestore(driver,backup,window.DeviceBackupMd5);
          display(T.confirmRestore,T.restoreConfirmNote);
          describeFile(backup);
          const confirmedRestore = await new Promise(resolve => {
            pendingCancel = resolve; close.disabled = false;
            buttons([
              {text:T.confirmRestore,style:'danger',run:()=>resolve(true)},
              {text:T.saveRollback,run:async () => {await download(rollback,'stickmon-v2-before-restore');message(T.rollbackConfirm);}},
              {text:T.cancel,run:()=>resolve(false)},
            ]);
          });
          pendingCancel = null; close.disabled = true;
          if (!confirmedRestore) return false;
          buttons([]);detail.replaceChildren();message(T.rechecking);
          try { await C.restore(driver,backup,rollback,window.DeviceBackupMd5,value=>moveProgress(T.restoring,value)); }
          finally { writing = driver.writeStarted; }
          return true;
        });
        display(restored ? T.restoreComplete : T.restoreCancelled,(restored ? T.restoreCompleteNote : T.notWritten) + resetWarning);
      } catch (error) {
        display(T.restoreFailed,writing ? T.restoreFailedNote : T.checkFailedNote);
        message(friendlyError(error),true);
        buttons([{text:T.retryCheck,run:()=>offerRestore(backup)},...(rollback ? [{text:T.saveRollback,run:()=>download(rollback,'stickmon-v2-before-restore')}] : [])]);
      }
    }}]);
    check(T.confirmOriginal,value=>{confirmed=value;render();});render();
  }
  fileInput.onchange = async () => {
    const file = fileInput.files[0];fileInput.value='';
    if (!file) return;
    const request = ++fileRequest;
    display(T.checkFile,T.checkingFile);
    try {
      if (file.size > C.MAX_FILE_SIZE) throw new Error(T.fileTooLarge);
      const backup = await C.decode(await file.text(),window.DeviceBackupMd5);
      if (request === fileRequest && dialog.open) await offerRestore(backup);
    } catch (error) {
      if (request !== fileRequest || !dialog.open) return;
      display(T.fileRejected,T.notConnected);message(friendlyError(error),true);
      buttons([{text:T.chooseAgain,run:()=>fileInput.click()}]);
    }
  };
  document.getElementById('backup-export').onclick = () => {if(open()) offerBackup();};
  document.getElementById('backup-import').onclick = () => {
    if (!open()) return;
    display(T.importTitle,T.importNote);
    buttons([{text:T.chooseFile,style:'backup-primary',run:()=>fileInput.click()}]);
    fileInput.click();
  };
  window.addEventListener('beforeunload',event=>{if(busy){event.preventDefault();event.returnValue='';}});
  window.StickMonDeviceBackup = {
    isBusy:()=>busy,
    setUsbBusy: value=>{ if (busy !== value) setBusy(value); },
    serialInUse:()=>busy || debugConnected,
    setDebugConnected(value) {debugConnected=value;},
    setTarget(combo) {
      target = combo;
      section.classList.toggle('hidden',!C.supportsCombo(combo));
      document.getElementById('backup-inline-status').textContent = supported ? '' : T.browserRequired;
      for (const id of ['backup-export','backup-import']) document.getElementById(id).disabled = !supported;
    },
    guardFlash(event, button, repairManifest) {
      if (approvedFlash.has(button)) {approvedFlash.delete(button);return;}
      if (busy) {event.preventDefault();event.stopImmediatePropagation();return;}
      if (!supported || !C.supportsCombo(target)) return;
      event.preventDefault();event.stopImmediatePropagation();
      if (!open()) return;
      showFlashOptions(button, repairManifest);
    },
  };
})();
