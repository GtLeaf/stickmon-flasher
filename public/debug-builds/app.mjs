// GitHub Pages 调试固件目录。所有文件链接均相对于本站当前页面。
import {migrationProtocol} from './migration-protocol.mjs';
import { openSavePanel } from './save-panel.mjs';
import { createMonitorPanel } from './serial-monitor.mjs';
import { createFlashLog } from './flash-log.mjs';

export function indexCatalog(catalog) {
  if (catalog?.schema !== 1 || !Array.isArray(catalog.builds)) throw new Error('固件目录格式错误');
  const projects = new Map();
  for (const build of catalog.builds) {
    let project = projects.get(build.project);
    if (!project) {
      project = { name: build.projectName, devices: new Map() };
      projects.set(build.project, project);
    }
    for (const device of build.devices) {
      if (!project.devices.has(device.id)) project.devices.set(device.id, []);
      project.devices.get(device.id).push({ build, device });
    }
  }
  return projects;
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(label, className, click) {
  const node = element('button', label, className);
  node.type = 'button';
  node.addEventListener('click', click);
  return node;
}

function sectionTitle(title, count) {
  const header = element('div', null, 'section-head');
  header.append(element('h2', title), element('span', count, 'count'));
  return header;
}

const dates = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
function byteSize(bytes) {
  if (bytes < 1024) return bytes+' B';
  if (bytes < 1048576) return Number((bytes/1024).toFixed(1))+' KiB';
  return Number((bytes/1048576).toFixed(2))+' MiB';
}

function buildMeta(build) {
  return dates.format(new Date(build.createdAt)) + ' · ' + build.commit.slice(0, 8);
}

async function start() {
  const view = document.querySelector('#view');
  const log = createFlashLog();
  const logButton = document.querySelector('#log-entry');
  const logDialog = document.querySelector('#flash-log');
  const switchLog = document.querySelector('#switch-log');
  let projects;
  let driver;
  let driverFailed = false;
  let updateDriverControls, deviceLost;
  let session, port, monitor;
  let busy = false;
  let monitorClosing = Promise.resolve();
  logButton.addEventListener('click', async () => {
    log.open();
    await monitorClosing;
    if (logDialog.open && port && !busy && !session && !monitor.visible) {
      monitor.show(port);
      updateDriverControls();
    }
  });
  const picker = document.querySelector('#picker');
  const projectsPanel = document.querySelector('#projects-panel');
  const devicesPanel = document.querySelector('#devices-panel');
  const selectorKey = 'debug-firmware-selection';
  let current;
  let pending;
  let selector;
  let backupUrl;

  async function closeSession() {
    const opened = session;
    session = undefined;
    if (opened) await opened.close();
  }

  function chooseInitial() {
    const url = new URL(location.href);
    let saved;
    try { saved = JSON.parse(localStorage.getItem(selectorKey)); } catch { /* 部分浏览器关闭本地存储 */ }
    const query = { project: url.searchParams.get('g'), device: url.searchParams.get('d') };
    for (const choice of [query, saved]) {
      if (projects.get(choice?.project)?.devices.has(choice.device)) return choice;
    }
    for (const [project, game] of projects) {
      for (const device of game.devices.keys()) return { project, device };
    }
  }

  function remember(choice) {
    current = choice;
    const url = new URL(location.href);
    url.searchParams.set('g', choice.project);
    url.searchParams.set('d', choice.device);
    history.replaceState(null, '', url);
    try { localStorage.setItem(selectorKey, JSON.stringify(choice)); } catch { /* 仍可在本页切换 */ }
  }

  function choiceRow(label, marker, isSelected, click) {
    const node = button(null, 'choice', click);
    node.append(element('span', label));
    const icon = element('span', marker, isSelected ? 'check' : 'chevron');
    icon.ariaHidden = 'true';
    node.append(icon);
    if (isSelected) {
      node.classList.add('selected');
      node.setAttribute('aria-current', 'true');
    }
    return node;
  }

  function renderPicker() {
    const state = history.state;
    const project = projects.get(state?.project);
    const devices = state?.debugPicker === 'devices' && project;
    if (!state?.debugPicker || !current || busy) {
      if (picker.open) picker.close();
      return;
    }
    if (!picker.open) {
      document.querySelector('#project-choices').replaceChildren(...Array.from(projects, ([id, game]) =>
        choiceRow(game.name, '›', false, () => {
          history.pushState({ debugPicker: 'devices', project: id }, '');
          renderPicker();
        })));
      picker.showModal();
    }
    if (devices) {
      document.querySelector('#devices-title').textContent = project.name;
      document.querySelector('#device-choices').replaceChildren(...Array.from(project.devices, ([id, releases]) => {
        const checked = current.project === state.project && current.device === id;
        return choiceRow(releases[0].device.name, checked ? '✓' : '', checked, () => {
          if (pending) return;
          pending = { project: state.project, device: id };
          history.go(-2);
        });
      }));
    }
    picker.classList.toggle('device-step', Boolean(devices));
    devicesPanel.inert = !devices;
    projectsPanel.inert = Boolean(devices);
    const titleId = devices ? 'devices-title' : 'projects-title';
    picker.setAttribute('aria-labelledby', titleId);
    document.getElementById(titleId).focus({ preventScroll: true });
  }

  async function openPicker() {
    if (busy) return;
    if (port || session || monitor?.visible) {
      busy = true;
      updateDriverControls();
      try {
        await monitor?.stop();
        await closeSession();
        port = undefined;
      } catch (error) {
        const status = view.querySelector('[role="status"]');
        status.classList.add('error');
        status.textContent = '关闭 USB 连接失败。' + error.message;
        return;
      } finally {
        busy = false;
        updateDriverControls();
      }
    }
    history.pushState({ debugPicker: 'projects' }, '');
    renderPicker();
  }

  function render() {
    if (backupUrl) URL.revokeObjectURL(backupUrl);
    backupUrl = undefined;
    view.replaceChildren();
    updateDriverControls = deviceLost = undefined;
    selector = undefined;
    if (!current) {
      const empty = element('section', null, 'notice');
      empty.append(element('h2', '暂无调试版本'), element('p', '首个构建发布后，项目和设备会显示在这里。'));
      view.append(empty);
      return;
    }
    const project = projects.get(current.project);
    const releases = project.devices.get(current.device);
    selector = button(null, 'selector', openPicker);
    selector.setAttribute('aria-haspopup', 'dialog');
    selector.setAttribute('aria-controls', 'picker');
    selector.append(element('strong', project.name), element('span', ' · ' + releases[0].device.name));
    const arrow = element('span', '⌄', 'drop');
    arrow.ariaHidden = 'true';
    selector.append(arrow);
    view.append(selector);
    showReleases(releases, element('div', null, 'stack'));
  }

  function showReleases(releases, list) {
    let selected = releases[0];
    let nextAction = '';
    let migrationState = 'normal';
    let recoveryFile;
    let liteTarget;
    const supportsMigration = current.project === 'stickmon' && Boolean(migrationProtocol(current.device));
    const install = element('section', null, 'install');
    const versionTitle = element('h2');
    const meta = element('span', null, 'build-meta');
    const hint = element('p', null, 'hint');
    const status = element('p', '', 'feedback');
    status.setAttribute('role', 'status');
    const progress = element('progress');
    progress.max = 100;
    progress.hidden = true;
    progress.setAttribute('aria-label', '刷入进度');
    const percentLabel = element('span', '', 'percent-label');
    const meter = element('div', null, 'flash-meter');
    meter.hidden = true;
    meter.append(progress, percentLabel);
    const controls = element('div', null, 'actions');
    const primary = button('', 'action primary', () => run());
    const finishBlank = button('校验并完成空板安装', 'action', () => run(true));
    const panel = document.querySelector('#monitor-template').content.firstElementChild.cloneNode(true);
    monitor = createMonitorPanel(panel, () => toggleTerminal(true), () => { port = undefined; deviceLost(); });
    document.querySelector('#monitor-host').replaceChildren(panel);
    switchLog.onclick = () => toggleTerminal();
    logDialog.onclose = async () => {
      if (!logDialog.open && monitor.visible) {
        monitorClosing = monitor.stop().catch(error => showStatus('关闭串口失败。' + error.message, true));
        await monitorClosing;
        update();
      }
    };
    async function toggleTerminal(reconnect = false) {
      if (busy || session) return;
      busy = true;
      update();
      try {
        if (monitor.visible && !reconnect) {
          await monitor.stop();
        } else {
          if (reconnect) {
            port = await driver.selectPort();
            nextAction = '';
            showStatus('已选择 USB 设备。');
          }
          if (logDialog.open) monitor.show(port);
        }
      } catch (error) {
        showStatus(error.name === 'NotFoundError' ? '未选择设备。' : error.message, true);
      } finally {
        busy = false;
        update();
      }
    }
    const disconnect = button('断开连接', 'action', releaseConnection);
    const supportsSave = current.project === 'stickmon' && ['sdgoods','waveshare-v2'].includes(current.device);
    const manage = button('存档管理','action',() => openSaves());
    manage.hidden = !supportsSave;
    const recoveryInput = element('input');
    recoveryInput.type = 'file';
    recoveryInput.hidden = true;
    recoveryInput.accept = '.stickmon-backup,application/octet-stream,application/json';
    recoveryInput.setAttribute('aria-label', '选择迁移前备份文件');
    recoveryInput.addEventListener('change', () => {
      if (busy || !session || !recoveryInput.files.length) return;
      recoveryFile = recoveryInput.files[0];
      nextAction = '';
      showStatus('');
      update();
    });
    const clearOriginal = button('取消选择备份', 'action', () => {
      clearRecoveryFile();
      nextAction = '';
      showStatus('');
      update();
    });
    controls.append(primary);
    if (supportsMigration) controls.append(clearOriginal, recoveryInput);
    if (current.device === 'sdgoods' && supportsMigration) controls.append(finishBlank);
    controls.append(manage, disconnect);
    function clearRecoveryFile() {
      recoveryFile = undefined;
      recoveryInput.value = '';
    }
    async function inspectTarget(item) {
      liteTarget = 'checking';
      let compatible, manifest;
      try {
        const response = await fetch(new URL(item.device.manifest, document.baseURI), {signal:AbortSignal.timeout(10000)});
        if (response.ok) {
          manifest = await response.json();
          compatible = manifest.schema === 2 && manifest.saveMigration === migrationProtocol(current.device);
        }
      } catch { /* 刷入时驱动会重新读取清单并强制校验实际目标。 */ }
      if (selected !== item || !install.isConnected) return;
      liteTarget = compatible;
      update();
      return compatible ? manifest : undefined;
    }
    async function connectSelected(forFlash = false) {
      if (session) return session;
      clearRecoveryFile();
      backupLink.hidden = true;
      migrationState = 'normal';
      const selectedPort = port || await driver.selectPort();
      await monitor.stop();
      port = selectedPort;
      const checkBeforeRom = forFlash === true && supportsMigration && current.device === 'sdgoods';
      const probeSdgoods = checkBeforeRom && Boolean((await inspectTarget(selected))?.resourceEnvelope);
      if (probeSdgoods) showStatus('正在查询谷仓资源版本…');
      session = await driver.connect(log.append, undefined, selectedPort, probeSdgoods);
      if (supportsMigration) {
        if (!checkBeforeRom) inspectTarget(selected);
        try {
          const status = await session.migrationStatus();
          migrationState = status.state;
          if (status.sha256) {
            try {
              const file = await session.migrationBackup();
              if (file) {
                if (file.sha256 !== status.sha256) throw Error('本次迁移记录已变化。');
                showBackup(new Blob([JSON.stringify(file)]), file.createdAt);
              }
            } catch (error) {
              if (migrationState === 'pending') migrationState = 'uncertain';
              log.append('无法读取迁移前备份。'+error.message);
            }
          }
        } catch (error) {
          migrationState = 'uncertain';
          log.append('读取迁移状态失败。'+error.message, {error:true});
        }
      }
      return session;
    }
    function openSaves() {
      if (busy || !supportsSave || !driver?.isSupported()) return;
      openSavePanel({
        device:current.device, name:selected.device.name,
        connected:()=>Boolean(port || session), decode:driver.decodeBackup,
        getSession:connectSelected,
        release:async () => { port = undefined; await closeSession(); }, setBusy(value) { busy = value; update(); },
      });
    }
    const statusRow = element('div', null, 'flash-status');
    statusRow.append(status);
    const detail = element('p', '', 'flash-detail build-meta');
    const photoWarning = element('p', '', 'build-meta');
    photoWarning.hidden = true;
    const backupLink = element('a','下载迁移前备份');
    backupLink.hidden = true;
    function showBackup(blob, createdAt = new Date().toISOString()) {
      if (backupUrl) URL.revokeObjectURL(backupUrl);
      backupLink.href = backupUrl = URL.createObjectURL(blob);
      backupLink.download = current.device+'-migration-'+createdAt.replace(/[:.]/g,'-')+'.stickmon-backup';
      backupLink.hidden = false;
    }
    install.append(versionTitle, meta, hint, statusRow, meter, detail, photoWarning, backupLink, controls);
    view.append(install, sectionTitle('版本历史', releases.length + ' 个版本'), list);
    for (const item of releases) {
      const label = element('label', null, 'release');
      const radio = element('input');
      radio.type = 'radio';
      radio.name = 'version';
      radio.checked = item === selected;
      radio.addEventListener('change', () => {
        photoWarning.hidden = true;
        clearRecoveryFile();
        selected = item;
        if (session && supportsMigration) inspectTarget(item);
        nextAction = '';
        progress.hidden = true;
        feedback('');
        update();
      });
      const body = element('span');
      body.append(element('strong', item.build.summary), element('span', buildMeta(item.build), 'build-meta'));
      label.append(radio, body);
      list.append(label);
    }
    function feedback(message, error = false) {
      if (message) log.append(message, { error });
      showStatus(message, error);
    }
    function showStatus(message, error = false) {
      status.textContent = message;
      detail.textContent = '';
      status.classList.remove('checking');
      status.classList.toggle('error', error);
    }
    function update() {
      const supported = driver?.isSupported();
      const pending = migrationState === 'pending';
      const uncertain = migrationState === 'uncertain';
      const recovering = supportsMigration && session && (pending || uncertain);
      const incompatible = liteTarget === 'checking' || liteTarget === false;
      primary.disabled = busy || !supported || Boolean(recovering && incompatible);
      const flashLabel = '刷入' + selected.device.name + ' · ' + selected.build.commit.slice(0, 8);
      primary.textContent = nextAction || (recovering ? '继续上次迁移' : port || session ? flashLabel : '连接 USB');
      clearOriginal.hidden = !session || !uncertain || !recoveryFile || Boolean(nextAction);
      clearOriginal.disabled = busy;
      finishBlank.hidden = !session || !uncertain || Boolean(recoveryFile || nextAction);
      finishBlank.disabled = busy || incompatible;
      hint.hidden = busy || Boolean(nextAction);
      switchLog.hidden = !port && !monitor.visible && !monitor.hasLog;
      switchLog.disabled = busy || Boolean(session);
      switchLog.textContent = monitor.visible ? '刷机日志' : '设备日志';
      logDialog.querySelector('#log-title').textContent = monitor.visible ? '设备日志' : '刷机日志';
      disconnect.hidden = (!port && !session) || busy || Boolean(nextAction);
      manage.hidden = !supportsSave || Boolean(nextAction);
      controls.classList.toggle('single-action', Boolean(nextAction));
      manage.disabled = busy || !supported;
      for (const input of list.querySelectorAll('input')) input.disabled = busy;
      selector.disabled = busy;
      versionTitle.textContent = selected.build.summary;
      meta.textContent = buildMeta(selected.build);
      if (recovering && liteTarget === false) {
        hint.textContent = '请在版本历史中选择支持本机存档迁移的新版固件。';
      } else if (session && recoveryFile) {
        hint.textContent = '已选择「'+recoveryFile.name+'」。继续后将校验原机备份并刷入所选新版固件。';
      } else if (session && pending) {
        hint.textContent = '检测到上次迁移中断。请核对所选新版固件，继续后将自动核对本次迁移记录。';
      } else if (session && uncertain && current.device === 'sdgoods') {
        hint.textContent = '旧机迁移请选择迁移前备份。如果是空板首次安装中断，请选择原固件版本，点击「校验并完成空板安装」。';
      } else if (session && uncertain) {
        hint.textContent = '无法确认上次迁移进度。点击「继续上次迁移」后请选择这台设备的迁移前备份。如果没有文件，请回到上次刷机的浏览器。';
      } else if (supported) {
        hint.textContent = port || session ? '已选择设备。可点右上角终端图标查看日志，或刷入所选版本。'
          : '用 OTG 数据线连接手机与设备。安卓 USB 模式支持标准 CDC-ACM 串口。';
      } else if (driverFailed) {
        hint.textContent = 'USB 组件加载失败。请刷新页面重试。';
      } else {
        hint.textContent = driver ? '请在支持 USB 的安卓 Chrome 中打开此 HTTPS 页面。' : '正在加载 USB 组件…';
      }
    }
    function setPercent(value) {
      meter.hidden = progress.hidden = false;
      progress.value = value;
      percentLabel.textContent = value+'%';
    }
    async function releaseConnection() {
      if (busy) return;
      busy = true;
      update();
      try {
        await monitor.stop();
        await closeSession();
        port = undefined;
        nextAction = '';
        feedback('已断开连接。');
      } catch (error) {
        feedback('关闭 USB 连接失败。' + error.message, true);
      } finally {
        busy = false;
        update();
      }
    }
    async function run(finishBlankInstall = false) {
      if (busy || !driver?.isSupported()) return;
      photoWarning.hidden = true;
      if (nextAction === '完成') {
        nextAction = '';
        showStatus('');
        update();
        return;
      }
      if (session && migrationState === 'uncertain' && !recoveryFile && !finishBlankInstall) {
        recoveryInput.click();
        return;
      }
      const retryDownload = session && ['重新下载','重试下载'].includes(nextAction);
      let phase = session ? 'connection-check' : 'connect';
      let label = '固件';
      let waitTimer;
      busy = true;
      progress.hidden = true;
      update();
      try {
        if (!port && !session) {
          log.begin(selected.device.name, selected.build.commit);
          feedback('请选择要连接的 USB 设备。');
          port = await driver.selectPort();
          nextAction = '';
          feedback('已选择 USB 设备。');
          if (monitor.visible) monitor.show(port);
        } else {
          if (!log.started) log.begin(selected.device.name, selected.build.commit);
          log.setTarget(selected.device.name, selected.build.commit);
          if (!session) {
            showStatus('正在连接刷机程序…');
            await connectSelected(true);
            if (['pending','uncertain'].includes(migrationState)) {
              nextAction = '';
              feedback('已连接 USB，迁移待完成。');
              return;
            }
          }
          if (retryDownload) await session.checkConnection();
          phase = 'preflight';
          nextAction = '';
          log.append('开始刷入 ' + selected.device.name + ' · ' + selected.build.commit.slice(0, 8));
          controls.hidden = hint.hidden = true;
          const result = await session.flash(new URL(selected.device.manifest, document.baseURI).href, event => {
            if (event.stage === 'photo-warning') {
              photoWarning.textContent = event.label;
              photoWarning.hidden = false;
              log.append(event.label);
              return;
            }
            clearInterval(waitTimer);
            phase = event.stage;
            label = event.label || event.file || '固件';
            meter.hidden = progress.hidden = true;
            if (phase === 'backup-ready') {
              showBackup(event.blob);
            } else if (phase === 'migration' || phase === 'boot-check') {
              showStatus(label);
              detail.textContent = '请保持 USB 连接。';
              if (Number.isFinite(event.percent)) setPercent(Math.floor(event.percent));
            } else if (phase === 'manifest') {
              showStatus('正在获取固件清单');
              detail.textContent = '等待服务器响应…';
            } else if (phase === 'download') {
              showStatus('正在下载'+label);
              detail.textContent = event.loaded ? '已下载 '+byteSize(event.loaded)+' / '+byteSize(event.total) : '等待服务器响应…';
              if (event.loaded) setPercent(Math.floor(100 * event.loaded / event.total));
            } else if (phase === 'verify' || phase === 'layout') {
              showStatus('正在校验'+label);
              status.classList.add('checking');
              if (event.cached) detail.textContent = '正在检查本地缓存。';
              else detail.textContent = phase === 'layout' ? '正在检查写入地址。' : '正在检查文件完整性。';
            } else if (phase === 'write-prepare') {
              showStatus('准备写入'+label);
              detail.textContent = '请保持 USB 连接。';
            } else if (phase === 'write') {
              showStatus('正在写入'+label);
              detail.textContent = '已传输 '+byteSize(event.sent)+' / '+byteSize(event.total)+'（压缩后）';
              setPercent(event.filePercent);
              if (event.file) {
                const offset = event.address == null ? '' : ' → 0x'+event.address.toString(16);
                log.append('写入 '+event.file+offset+' · '+event.filePercent+'%', {key:'write-'+event.file+offset});
              }
            } else if (phase === 'write-finish') {
              showStatus('正在完成'+label+'写入');
              detail.textContent = '数据已传输，正在等待设备完成写入。';
              status.classList.add('checking');
            } else if (phase === 'device-verify') {
              const message = '正在校验设备中的'+label;
              showStatus(message);
              status.classList.add('checking');
              log.append(message+' · '+event.file+' → 0x'+event.address.toString(16));
              const started = performance.now();
              const size = byteSize(event.size);
              const updateWait = () => {
                const seconds = Math.floor((performance.now() - started) / 1000);
                detail.textContent = size+' · 已等待 '+seconds+' 秒，请保持 USB 连接。';
              };
              updateWait();
              waitTimer = setInterval(updateWait, 1000);
            } else if (phase === 'device-verified') {
              feedback(label+'校验通过');
            } else if (phase === 'reset') {
              log.append('写入校验通过，正在重启设备。');
              showStatus('正在重启设备');
            }
          }, {project:current.project,device:current.device,...(finishBlankInstall ? {finishBlankInstall:true} : {}),...(recoveryFile ? {recoveryFile} : {})});
          try { await closeSession(); } catch (err) { log.append('关闭 USB 连接失败。'+err.message,{error:true}); }
          if (result.bootVerified === true) {
            feedback(result.migrated ? '刷入完成，设备已确认存档迁移成功' : '刷入完成，设备已确认存档可读');
          } else if (result.bootVerified === false) {
            feedback('固件已写入，存档待确认');
            detail.textContent = result.bootFailure;
          } else {
            feedback(result.manualResetRequired ? '刷入完成，请手动重启' : '刷入完成');
            detail.textContent = result.manualResetRequired ? '请按设备的 RESET 键。' : '设备已执行重启。';
          }
          port = undefined;
          nextAction = '完成';
        }
      } catch (error) {
        clearInterval(waitTimer);
        log.append(error.name+' · '+error.message,{error:true});
        const preparing = ['manifest','download','verify','layout'].includes(phase);
        if (preparing) {
          const verifying = phase === 'verify' || phase === 'layout';
          const timedOut = error.name === 'TimeoutError';
          feedback(label+(verifying ? '校验失败' : timedOut ? '下载超时' : '下载失败'),true);
          detail.textContent = verifying ? '尚未写入设备，请重新下载。' : '尚未写入设备，存档未受影响。请检查网络后重试。';
          nextAction = verifying ? '重新下载' : '重试下载';
        } else {
          try { await closeSession(); } catch (err) { log.append('关闭 USB 连接失败。'+err.message,{error:true}); }
          port = undefined;
          nextAction = '重新连接 USB';
          if (['preflight','migration','backup-ready','device-verified','boot-check'].includes(phase)) {
            feedback('刷入已停止',true);
            detail.textContent = error.message;
          } else if (phase.startsWith('write') || phase === 'device-verify') {
            const failure = phase === 'device-verify'
              ? (/MD5 of file does not match/i.test(error.message) ? '校验不一致' : '设备端校验中断')
              : '写入中断';
            feedback(label+failure,true);
            detail.textContent = supportsMigration && liteTarget === true ?
              '请重新连接 USB 检查迁移状态，按提示继续刷入所选新版固件。' :
              '设备可能无法启动。请重新连接 USB，再完整刷入。';
          } else if (phase === 'connect' && error.name === 'NotFoundError') {
            feedback('未选择设备。');
            nextAction = '选择 USB 设备';
          } else {
            feedback(phase === 'connection-check' ? 'USB 连接已失效' : 'USB 连接失败',true);
            detail.textContent = '检查数据线后重新连接。如果找不到设备，可按住 BOOT 并点按 RESET。';
          }
        }
      } finally {
        clearInterval(waitTimer);
        meter.hidden = progress.hidden = true;
        hint.hidden = controls.hidden = false;
        busy = false;
        update();
      }
    }
    deviceLost = () => { nextAction = ''; showStatus('设备已断开'); update(); };
    updateDriverControls = update;
    update();
  }

  async function loadCatalog() {
    try {
      const result = await fetch('./catalog.json', { cache: 'no-store' });
      if (!result.ok) throw new Error('HTTP ' + result.status);
      projects = indexCatalog(await result.json());
      current = chooseInitial();
      render();
      renderPicker();
    } catch (error) {
      projects = undefined;
      view.replaceChildren(element('p', '无法读取固件目录。' + error.message, 'subtitle'));
      view.append(button('重新加载', 'action primary', loadCatalog));
    }
  }

  // 目录仍可在浏览器缺少 USB 能力或驱动资源加载失败时使用。
  const prepareDriver = import('./flash.mjs' + new URL(import.meta.url).search).then(module => { driver = module; }).catch(() => { driverFailed = true; });
  prepareDriver.then(() => updateDriverControls?.());
  addEventListener('popstate', () => {
    if (!projects) return;
    if (busy && history.state?.debugPicker) history.replaceState(null, '');
    if (pending && !history.state?.debugPicker) {
      remember(pending);
      pending = undefined;
      renderPicker();
      render();
      selector.focus({ preventScroll: true });
    } else {
      renderPicker();
    }
  });
  function dismissPicker() {
    if (!pending) history.go(history.state?.debugPicker === 'devices' ? -2 : -1);
  }
  picker.addEventListener('cancel', event => { event.preventDefault(); dismissPicker(); });
  picker.addEventListener('click', event => {
    if (event.target === picker && event.clientY < picker.getBoundingClientRect().top) dismissPicker();
  });
  document.querySelector('.previous').addEventListener('click', () => history.back());
  let touch;
  picker.addEventListener('touchstart', event => {
    touch = event.touches.length === 1 ? event.touches[0] : null;
  }, { passive: true });
  picker.addEventListener('touchend', event => {
    if (touch && event.changedTouches.length === 1 && !pending) {
      const end = event.changedTouches[0];
      const dx = end.clientX - touch.clientX;
      const dy = end.clientY - touch.clientY;
      if (touch.clientY < picker.getBoundingClientRect().top + 36 && dy > 60 && Math.abs(dx) < 40) dismissPicker();
      else if (history.state?.debugPicker === 'devices' && touch.clientX > 26 && dx > 85 && Math.abs(dy) < 45) history.back();
    }
    touch = null;
  }, { passive: true });
  addEventListener('beforeunload', event => {
    if (busy) { event.preventDefault(); event.returnValue = ''; }
  });
  async function disconnected(event) {
    const device = event.port || event.device || event.target;
    if (!port || session || busy || (device !== port && device !== port.device)) return;
    port = undefined;
    busy = true;
    updateDriverControls?.();
    try { await monitor?.unplug(); }
    catch { /* 拔线时浏览器可能已释放端口。 */ }
    finally { busy = false; deviceLost?.(); }
  }
  navigator.serial?.addEventListener('disconnect', disconnected);
  navigator.usb?.addEventListener('disconnect', disconnected);
  addEventListener('pagehide', () => {
    monitor?.stop().catch(() => {});
    if (!busy) { port = undefined; closeSession().catch(() => {}); }
  });
  addEventListener('pageshow', event => { if (event.persisted && projects) { render(); renderPicker(); } });
  await loadCatalog();
}

if (typeof document !== 'undefined') start();
