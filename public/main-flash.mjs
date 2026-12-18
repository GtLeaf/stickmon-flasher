// 主站只处理入口、交互和统计，所有设备读写交给与测试站相同的会话。
import * as driver from './flash-core/flash.mjs';
import {partitionSummary} from './flash-core/first-install.mjs';
import {openSavePanel} from './flash-core/save-panel.mjs';

const T = window.FLASHER_I18N.usb;
const byId = id=>document.getElementById(id);
let session, unlock, busy = false;
const inUse = () => busy || window.StickMonDeviceBackup?.serialInUse() ||
  document.querySelector('ewt-install-dialog, #detect-dialog[open]');

async function connect(probe = false) {
  if (session) return session;
  // 选择器必须在原始点击中打开；授权后再争用与设备诊断相同的跨标签页锁。
  const port = await driver.selectPort();
  if (navigator.locks) {
    await new Promise((resolve,reject)=>{
      navigator.locks.request('stickmon-device-backup-serial',{ifAvailable:true},lock=>{
        if (!lock) throw Error(T.locked);
        return new Promise(done=>{ unlock = done; resolve(); });
      }).catch(reject);
    });
  }
  try {
    session = await driver.connect(undefined,undefined,port,probe);
    return session;
  } catch (error) { await release(); throw error; }
}

async function release() {
  try { await session?.close(); }
  finally {
    session = undefined;
    unlock?.();
    unlock = undefined;
  }
}

function setBusy(value) {
  busy = value;
  window.StickMonDeviceBackup?.setUsbBusy(value);
}

function saves(combo,operation) {
  if (inUse()) {
    byId('backup-inline-status').textContent = T.busy;
    return;
  }
  byId('backup-inline-status').textContent = '';
  openSavePanel({
    device:combo.capabilities.usbDevice, name:combo.device.name, operation,
    getSession:()=>connect(), connected:()=>Boolean(session), decode:driver.decodeBackup, release, setBusy,
    async onClose() {
      if (!session) return;
      setBusy(true);
      try { await release(); }
      catch { byId('backup-inline-status').textContent = T.replug; }
      finally { setBusy(false); }
    },
  });
}

export const isSupported = driver.isSupported;

export function bindSaves(combo) {
  const supported = driver.isSupported();
  byId('no-webserial').classList.toggle('hidden', supported || 'serial' in navigator);
  byId('device-backup').classList.remove('hidden');
  byId('backup-inline-status').textContent = supported ? '' : T.unsupported;
  for (const operation of ['export','import']) {
    const button = byId('backup-'+operation);
    button.disabled = !supported;
    button.onclick = ()=>saves(combo,operation === 'export' ? 'export' : 'restore');
  }
}

export function install(fw,device,track) {
  if (inUse()) {
    byId('backup-inline-status').textContent = T.busy;
    return;
  }
  const panel = document.createElement('dialog');
  panel.className = 'backup-dialog usb-panel';
  panel.setAttribute('aria-labelledby','usb-title');
  panel.innerHTML = '<h2 id="usb-title"></h2><p class="hint"></p><p role="status"></p>'+
    '<progress max="100" ></progress><p class="warning"></p>'+
    '<a hidden></a><footer></footer>';
  const [title,subtitle,status,bar,warning,link,footer] = panel.children;
  link.textContent = T.downloadBackup;
  bar.setAttribute('aria-label',T.current);
  subtitle.textContent = fw.name+' · v'+fw.version;
  let running = false, original, phase, started, cancelPrompt, initializing;
  function button(text,click,primary=true) {
    const b = document.createElement('button');
    b.className = 'btn small'+(primary ? '' : ' secondary');
    b.textContent = text;
    b.onclick = click;
    footer.append(b);
    return b;
  }
  function backup(blob) {
    if (link.href) URL.revokeObjectURL(link.href);
    link.href = URL.createObjectURL(blob);
    link.download = device+'-migration-'+new Date().toISOString().replace(/[:.]/g,'-')+'.stickmon-backup';
    link.hidden = false;
  }
  function show(text,percent) {
    status.textContent = text;
    if (Number.isFinite(percent)) bar.value = percent;
    else bar.removeAttribute('value');
  }
  function progress(event) {
    const {stage,label,percent} = event;
    if (stage === 'backup-ready') return backup(event.blob);
    if (stage === 'photo-warning') { warning.textContent = label; return; }
    if (stage !== phase) {
      phase = stage;
      track('install_phase_changed',{phase});
    }
    if (stage === 'download') {
      title.textContent = T.preparing;
      return show(T.download+label,100*event.loaded/event.total);
    }
    if (stage === 'write-prepare' || stage === 'migration') title.textContent = initializing ? T.installing : T.flashing;
    if (stage === 'write') return show(T.write+label+' · '+event.filePercent+'%',event.filePercent);
    const verbs = T.verbs;
    show(stage === 'reset' ? T.reset : (verbs[stage] || '')+(label || ''),percent);
  }
  function showTable(summary) {
    const details = document.createElement('details');
    const heading = document.createElement('summary');
    heading.textContent = T.showTable;
    const body = document.createElement('pre');
    body.textContent = summary || T.invalidTable;
    details.append(heading,body);
    panel.insertBefore(details,footer);
  }
  // 仍由同一刷机会话持有 USB 锁。确认只对这次连接和已校验的固件生效。
  function confirmInstall({backup:readImage,resuming}) {
    return new Promise((resolve,reject)=>{
      title.textContent = T.firstInstall;
      const sdgoods = device === 'sdgoods';
      show(resuming ? T.repeatInit : (sdgoods ? T.foreignSdgoods : T.foreign));
      warning.textContent = sdgoods ? T.clearSdgoods : T.clearWarning;
      bar.hidden = true;
      const options = document.createElement('div');
      options.className = 'usb-options';
      const check = document.createElement('label');
      check.className = 'backup-check';
      const input = document.createElement('input');
      input.type = 'checkbox';
      check.append(input,T.agree);
      options.append(check);
      panel.insertBefore(options,footer);
      footer.inert = false;
      let reading = false, stop = false;
      function finish(approved,error) {
        if (reading || !cancelPrompt) return;
        cancelPrompt = undefined;
        options.remove();
        footer.replaceChildren();
        footer.inert = true;
        warning.textContent = '';
        bar.hidden = false;
        initializing = approved;
        if (approved) {
          title.textContent = T.installing;
          show(T.checking);
        }
        if (error) reject(error);
        else resolve(approved);
      }
      cancelPrompt = ()=>{
        if (reading) stop = true;
        else finish(false);
      };
      const cancel = button(T.cancel,cancelPrompt,false);
      const start = button(T.initialize,()=>{ if (input.checked) finish(true); });
      start.disabled = true;
      input.onchange = ()=>{ start.disabled = !input.checked; };
      if (readImage) {
        const save = document.createElement('button');
        save.className = 'usb-backup';
        save.textContent = T.backupDevice.replace('{size}',sdgoods ? '32' : '16');
        const note = document.createElement('small');
        note.textContent = T.rawNote;
        options.prepend(save,note);
        save.onclick = async()=>{
          if (reading) return;
          reading = input.disabled = save.disabled = start.disabled = true;
          bar.hidden = false;
          show(T.readingImage,0);
          try {
            const blob = await readImage(p=>{
              if (stop) throw new DOMException(T.cancelled,'InstallCancelled');
              show(T.readingImage+' · '+Math.floor(p)+'%',p);
            });
            link.href = URL.createObjectURL(blob);
            link.download = device+'-flash-'+Date.now()+'.bin';
            link.textContent = T.downloadImage;
            link.hidden = false;
            link.click();
            save.remove();
            show(T.imageReady);
            bar.hidden = true;
            reading = input.disabled = false;
            start.disabled = !input.checked;
          } catch (error) {
            reading = false;
            finish(false,error);
          }
        };
      }
      cancel.focus();
    });
  }
  function chooseOriginal() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.stickmon-backup,application/json,application/octet-stream';
    input.onchange = ()=>{
      if (!input.files[0]) return;
      original = input.files[0];
      status.textContent = T.selected.replace('{name}',()=>original.name);
      footer.replaceChildren();
      button(T.cancel,()=>panel.close(),false);
      button(T.resume,()=>run(true));
    };
    input.click();
  }
  async function recovery(io,state) {
    let pending = state.state === 'pending';
    if (state.sha256) {
      try {
        const file = await io.migrationBackup();
        if (file) {
          if (file.sha256 !== state.sha256) throw Error();
          backup(new Blob([JSON.stringify(file)]));
        }
      } catch { pending = false; }
    }
    title.textContent = pending ? (state.firstInstall ? T.pendingInstall : T.pending) : T.uncertain;
    if (!pending && state.table && device === 'waveshare-v2') {
      title.textContent = T.protected;
      warning.textContent = T.protectedDetail;
      showTable(partitionSummary(state.table));
    }
    show(pending ? T.sameVersion :
      T.needBackup);
    button(T.cancel,()=>panel.close(),false);
    if (pending) button(state.firstInstall ? T.resumeInstall : T.resume,()=>run(true));
    else {
      if (device === 'sdgoods') button(T.blank,()=>run(true,true),false);
      button(T.pickBackup,chooseOriginal);
    }
  }
  async function run(continuing=false,finishBlankInstall=false) {
    if (running) return;
    running = true;
    initializing = false;
    panel.querySelector('details')?.remove();
    warning.textContent = '';
    footer.inert = true;
    setBusy(true);
    footer.replaceChildren();
    bar.hidden = false;
    phase = 'serial_initializing';
    title.textContent = T.flashing;
    if (!continuing) {
      if (link.href) URL.revokeObjectURL(link.href);
      link.removeAttribute('href');
      link.textContent = T.downloadBackup;
      link.hidden = true;
      started = Date.now();
      track('install_started',{});
    }
    let hold = false;
    try {
      if (!fw.usbManifestUrl) throw Error(T.noManifest);
      show(T.connecting);
      const io = await connect(device === 'sdgoods' && fw.migration === 'sdgoods-lite-1');
      if (!continuing) {
        title.textContent = T.inspect;
        show(T.readOnly);
        let cancelled = false;
        footer.inert = false;
        const cancel = button(T.cancelCheck,()=>{ cancelled = cancel.disabled = true; },false);
        const state = await io.migrationStatus();
        footer.replaceChildren();
        footer.inert = true;
        if (cancelled) throw new DOMException(T.cancelled,'InstallCancelled');
        if (['pending','uncertain'].includes(state.state)) {
          await recovery(io,state);
          hold = true;
          return;
        }
      }
      title.textContent = T.preparing;
      const result = await io.flash(fw.usbManifestUrl,progress,
        {project:'stickmon',device,recoveryFile:original,finishBlankInstall,
          confirmInstall:['waveshare-v2','sdgoods'].includes(device) ? confirmInstall : undefined});
      if (result.bootVerified === false) {
        title.textContent = T.unverified;
        show(result.bootFailure);
        track('install_failed',{phase:'boot-check',error_code:'verify_failed',total_ms:Date.now()-started});
      } else {
        title.textContent = T.success;
        show(result.bootVerified ? (result.migrated ? T.migrated : T.verified)
          : result.manualResetRequired ? T.manual : T.restarted);
        track('install_succeeded',{total_ms:Date.now()-started});
      }
      button(T.done,()=>panel.close());
    } catch (error) {
      footer.replaceChildren();
      if (error.name === 'InstallCancelled') {
        title.textContent = T.notInstalled;
        show(T.cancelled);
        track('install_cancelled',{phase,total_ms:Date.now()-started,error_code:'user_cancelled'});
        button(T.close,()=>panel.close());
        return;
      }
      if (error.partitions !== undefined) {
        title.textContent = T.protected;
        show(T.protectedDetail);
        showTable(error.partitions);
        button(T.close,()=>panel.close(),false);
        return;
      }
      const cancelled = error.name === 'NotFoundError' && phase === 'serial_initializing';
      title.textContent = cancelled ? T.notSelected : T.failed;
      show(cancelled ? T.tryAgain : error.message);
      track(cancelled ? 'install_cancelled' : 'install_failed',
        {phase,total_ms:Date.now()-started,error_code:cancelled ? 'user_cancelled' : 'unknown'});
      button(T.close,()=>panel.close(),false);
      button(T.retry,()=>{ original = undefined; run(); });
    } finally {
      if (!hold) {
        try { await release(); } catch { warning.textContent += T.replug; }
        setBusy(false);
      }
      footer.inert = false;
      running = false;
      bar.hidden = true;
    }
  }
  panel.oncancel = event=>{ if (running) { event.preventDefault(); cancelPrompt?.(); } };
  panel.onclose = async()=>{
    cancelPrompt?.();
    if (link.href) URL.revokeObjectURL(link.href);
    panel.remove();
    if (session) {
      try { await release(); }
      catch { byId('backup-inline-status').textContent = T.replug; }
      finally { setBusy(false); }
    }
  };
  document.body.append(panel);
  panel.showModal();
  run();
}
