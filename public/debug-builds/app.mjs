// GitHub Pages 调试固件目录。所有文件链接均相对于本站当前页面。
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
function buildMeta(build) {
  return dates.format(new Date(build.createdAt)) + ' · ' + build.commit.slice(0, 8);
}

async function start() {
  const view = document.querySelector('#view');
  const log = createFlashLog();
  let projects;
  let driver;
  let driverFailed = false;
  let updateDriverControls;
  let session;
  let busy = false;
  const picker = document.querySelector('#picker');
  const projectsPanel = document.querySelector('#projects-panel');
  const devicesPanel = document.querySelector('#devices-panel');
  const selectorKey = 'debug-firmware-selection';
  let current;
  let pending;
  let selector;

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
    if (session) {
      busy = true;
      updateDriverControls();
      try {
        await closeSession();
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
    view.replaceChildren();
    updateDriverControls = undefined;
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
    let retry = false;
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
    const fileLabel = element('p', '', 'build-meta');
    const meter = element('div', null, 'flash-meter');
    meter.hidden = true;
    meter.append(progress, percentLabel, fileLabel);
    const controls = element('div', null, 'actions');
    const primary = button('', 'action primary', run);
    const disconnect = button('断开连接', 'action', releaseConnection);
    const download = element('a', '下载固件包', 'action');
    download.download = '';
    controls.append(primary, download, disconnect);
    const logButton = document.querySelector('#log-entry').content.firstElementChild.cloneNode(true);
    logButton.addEventListener('click', log.open);
    const statusRow = element('div', null, 'flash-status');
    statusRow.append(status, logButton);
    install.append(versionTitle, meta, hint, controls, statusRow, meter);
    view.append(install, sectionTitle('版本历史', releases.length + ' 个版本'), list);
    for (const item of releases) {
      const label = element('label', null, 'release');
      const radio = element('input');
      radio.type = 'radio';
      radio.name = 'version';
      radio.checked = item === selected;
      radio.addEventListener('change', () => {
        selected = item;
        retry = false;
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
      status.classList.toggle('error', error);
    }
    function update() {
      const supported = driver?.isSupported();
      logButton.hidden = !log.started;
      primary.disabled = busy || !supported;
      primary.textContent = session ? '刷入' + selected.device.name + ' · ' + selected.build.commit.slice(0, 8)
        : retry ? '重新连接 USB' : '连接 USB';
      disconnect.hidden = !session || busy;
      download.href = selected.device.download;
      for (const input of list.querySelectorAll('input')) input.disabled = busy;
      selector.disabled = busy;
      versionTitle.textContent = selected.build.summary;
      meta.textContent = buildMeta(selected.build);
      if (supported) {
        hint.textContent = session ? '已连接 USB。请核对设备型号和所选版本，再开始刷入。'
          : '用 OTG 数据线连接手机与设备。安卓 USB 模式支持标准 CDC-ACM 串口。';
      } else if (driverFailed) {
        hint.textContent = 'USB 组件加载失败。请刷新页面重试，或下载固件包。';
      } else {
        hint.textContent = driver ? '请在支持 USB 的安卓 Chrome 中打开此 HTTPS 页面，或下载固件包。' : '正在加载 USB 组件…';
      }
    }
    async function releaseConnection() {
      if (busy) return;
      busy = true;
      update();
      try {
        await closeSession();
        feedback('已断开连接。');
      } catch (error) {
        feedback('关闭 USB 连接失败。' + error.message, true);
      } finally {
        busy = false;
        update();
      }
    }
    async function run() {
      if (busy || !driver?.isSupported()) return;
      let phase = session ? 'validate' : 'connect';
      busy = true;
      progress.hidden = true;
      update();
      try {
        if (!session) {
          log.begin(selected.device.name, selected.build.commit);
          logButton.hidden = false;
          feedback('请选择要连接的 USB 设备。');
          session = await driver.connect(log.append);
          retry = false;
          feedback('连接成功，可以刷入所选版本。');
        } else {
          log.setTarget(selected.device.name, selected.build.commit);
          log.append('开始刷入 ' + selected.device.name + ' · ' + selected.build.commit.slice(0, 8));
          feedback('正在准备固件…');
          controls.hidden = hint.hidden = true;
          const result = await session.flash(new URL(selected.device.manifest, document.baseURI).href, ({ stage, percent, file, address, filePercent }) => {
            phase = stage;
            const stages = { validate: '正在校验固件', write: '正在写入', reset: '正在重启设备' };
            const known = Number.isFinite(percent);
            meter.hidden = progress.hidden = false;
            if (known) progress.value = percent;
            else progress.removeAttribute('value');
            if (stage === 'write' && file) {
              const offset = address == null ? '' : ' → 0x' + address.toString(16);
              const amount = filePercent == null ? '' : ' · ' + filePercent + '%';
              log.append('写入 ' + file + offset + amount, { key: 'write-' + file + offset });
            } else if (stage === 'reset') {
              log.append('写入校验通过，正在重启设备。');
            }
            showStatus(stages[stage]);
            percentLabel.textContent = known ? Math.round(percent) + '%' : '';
            fileLabel.textContent = file || '';
          });
          let message = result.manualResetRequired ? '固件已写入且校验通过，请按设备 RESET 键重启。' : '刷入完成。可以拔下 USB 线。';
          try { await closeSession(); } catch (error) { message += ' 关闭 USB 连接时出现错误：' + error.message; }
          feedback(message);
          retry = false;
        }
      } catch (error) {
        let message = error.name === 'NotFoundError' ? '未选择设备。' : error.message || 'USB 连接失败。';
        if (error.message && error.message !== message) log.append(error.message, { error: true });
        try { await closeSession(); } catch (closeError) { message += ' ' + closeError.message; }
        if (phase === 'connect' && error.name !== 'NotFoundError') {
          message += ' 检查 OTG 数据线。如果设备未出现，可按住 BOOT 并点按 RESET，再重新连接。';
        } else if (phase === 'write') {
          message += ' 请重新连接设备后重试。';
        }
        feedback(message, true);
        retry = true;
      } finally {
        meter.hidden = progress.hidden = true;
        hint.hidden = controls.hidden = false;
        busy = false;
        update();
      }
    }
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

  // 目录与下载仍可在浏览器缺少 USB 能力或驱动资源加载失败时使用。
  const prepareDriver = import('./flash.mjs').then(module => { driver = module; }).catch(() => { driverFailed = true; });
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
  addEventListener('pagehide', () => { if (!busy) closeSession().catch(() => {}); });
  addEventListener('pageshow', event => { if (event.persisted && projects) { render(); renderPicker(); } });
  await loadCatalog();
}

if (typeof document !== 'undefined') start();
