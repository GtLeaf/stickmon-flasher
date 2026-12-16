// 主站只处理入口、交互和统计，所有设备读写交给与测试站相同的会话。
import * as driver from './flash-core/flash.mjs';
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
  let running = false, original, phase, started;
  function button(text,click,primary=true) {
    const b = document.createElement('button');
    b.className = 'btn small'+(primary ? '' : ' secondary');
    b.textContent = text;
    b.onclick = click;
    footer.append(b);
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
    if (stage === 'download') return show(T.download+label,100*event.loaded/event.total);
    if (stage === 'write') return show(T.write+label+' · '+event.filePercent+'%',event.filePercent);
    const verbs = T.verbs;
    show(stage === 'reset' ? T.reset : (verbs[stage] || '')+(label || ''),percent);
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
    title.textContent = pending ? T.pending : T.uncertain;
    show(pending ? T.sameVersion :
      T.needBackup);
    button(T.cancel,()=>panel.close(),false);
    if (pending) button(T.resume,()=>run(true));
    else {
      if (device === 'sdgoods') button(T.blank,()=>run(true,true),false);
      button(T.pickBackup,chooseOriginal);
    }
  }
  async function run(continuing=false,finishBlankInstall=false) {
    if (running) return;
    running = true;
    footer.inert = true;
    setBusy(true);
    footer.replaceChildren();
    bar.hidden = false;
    phase = 'serial_initializing';
    title.textContent = T.flashing;
    if (!continuing) {
      if (link.href) URL.revokeObjectURL(link.href);
      link.removeAttribute('href');
      link.hidden = true;
      warning.textContent = '';
      started = Date.now();
      track('install_started',{});
    }
    let hold = false;
    try {
      if (!fw.usbManifestUrl) throw Error(T.noManifest);
      show(T.connecting);
      const io = await connect(device === 'sdgoods' && fw.migration === 'sdgoods-lite-1');
      if (!continuing) {
        show(T.checking);
        const state = await io.migrationStatus();
        if (['pending','uncertain'].includes(state.state)) {
          await recovery(io,state);
          hold = true;
          return;
        }
      }
      const result = await io.flash(fw.usbManifestUrl,progress,
        {project:'stickmon',device,recoveryFile:original,finishBlankInstall});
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
  panel.oncancel = event=>{ if (running) event.preventDefault(); };
  panel.onclose = async()=>{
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
