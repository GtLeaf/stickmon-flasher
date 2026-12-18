'use strict';
// 手机端只切换现有面板的可见性，版本、自测、编辑共用桌面端的数据和操作。
const adminMobile = (() => {
  const el = id => document.getElementById(id);
  const media = matchMedia('(max-width: 768px)');
  const dash = el('dash'), drawer = el('admin-drawer');
  const game = el('filter-game'), device = el('filter-device');
  const nav = el('mobile-nav'), action = el('mobile-action');
  const sections = [
    ['固件管理', ['firmware','ota','diagnostics']],
    ['作品管理', ['games','devices','sims']],
    ['网站管理', ['battle','slides','ads']],
  ];
  const tabs = new Map([...el('tabs').children].map(btn => [btn.dataset.tab, btn]));
  const forms = {
    games: ['新增游戏', resetGameForm], devices: ['新增设备', resetDeviceForm],
    ads: ['新增广告', resetAdForm],
  };
  const storageKey = 'admin.firmware.filters';
  let tab = 'firmware', page = 'list', editTitle = '', initialized = false;
  let filter = {};
  try { filter = JSON.parse(localStorage.getItem(storageKey)) || {}; } catch {}

  function setOptions(select, rows, label, value) {
    select.replaceChildren(new Option(label, ''), ...rows.map(row => new Option(row.name, row.id)));
    select.value = rows.some(row => row.id === value) ? value : '';
  }
  function refreshFilters() {
    setOptions(game, gamesCache, '全部游戏', filter.game);
    const ids = new Set(gamesCache.find(g => g.id === game.value)?.combos?.map(c => c.deviceId));
    setOptions(device, devicesCache.filter(d => !game.value || ids.has(d.id)), '全部设备', filter.device);
    filter = {game:game.value, device:device.value};
  }
  function matches(fw) {
    return !media.matches || ((!game.value || fw.gameId === game.value) && (!device.value || fw.deviceId === device.value));
  }
  function saveFilter(values) {
    filter = values;
    refreshFilters();
    try { localStorage.setItem(storageKey, JSON.stringify(filter)); } catch {}
  }
  function include(fw) {
    if (!matches(fw)) saveFilter({game:fw.gameId, device:fw.deviceId});
  }
  function changeFilter() {
    saveFilter({ game: game.value, device: device.value });
    releaseSelectedId = releaseFirmwares.find(releaseVisible)?.id;
    renderReleaseList();
  }
  game.onchange = device.onchange = changeFilter;

  function updateBar() {
    dash.dataset.view = page;
    const root = page === 'list';
    nav.textContent = root ? '☰' : '‹';
    nav.setAttribute('aria-label', root ? '打开菜单' : '返回列表');
    nav.setAttribute('aria-controls',root ? 'admin-drawer' : 'tab-'+tab);
    el('mobile-title').textContent = {
      list: tab === 'firmware' ? '固件管理' : tabs.get(tab).textContent,
      detail: '版本详情', upload: '上传固件', edit: editTitle,
    }[page];
    action.classList.toggle('hidden', !(page === 'detail' || (root && (tab === 'firmware' || forms[tab]))));
    action.textContent = page === 'detail' ? '•••' : tab === 'firmware' ? '＋ 上传' : '＋ 新增';
    action.setAttribute('aria-label', page === 'detail' ? '更多操作' : tab === 'firmware' ? '上传固件' : '新增');
    for (const button of drawer.querySelectorAll('[data-section]')) {
      button.setAttribute('aria-current',button.dataset.section === tab ? 'page' : 'false');
    }
  }
  function apply(view, y = 0) {
    page = view;
    el('release-message').textContent = '';
    toggleFirmwareUpload(view === 'upload');
    updateBar();
    if (media.matches) window.scrollTo(0,y);
  }
  function open(view) {
    if (!media.matches) return;
    const state = {admin:true, tab, view};
    if (view === 'detail') state.firmware = releaseSelectedId;
    if (page === 'list') {
      history.replaceState({admin:true, tab, y:scrollY}, '');
      history.pushState(state, '');
    } else {
      history.replaceState(state, '');
    }
    apply(view);
  }
  function back() {
    if (history.state?.view) history.back();
    else apply('list');
  }
  function tabChanged(next) {
    tab = next;
    if (media.matches) {
      history.replaceState({admin:true, tab}, '');
      apply('list');
    } else updateBar();
  }
  function edit(title) {
    if (!media.matches) return;
    editTitle = title;
    if (tab === 'devices') el('device-advanced').open = false;
    open('edit');
  }
  function finishEdit() {
    if (media.matches && page === 'edit') back();
  }
  function detail() { open('detail'); }
  function openUpload() {
    // 返回列表后再次打开，优先保留未完成的上传，避免替换手填的版本号或文件。
    if (el('upload-btn').disabled || el('f-notes').value || el('f-image').files.length ||
        UPLOAD_KEYS.some(key => el('file-'+key).files.length)) return open('upload');
    const target = el('f-game');
    const selected = gamesCache.find(g => g.id === game.value) ||
      gamesCache.find(g => g.enabled && g.combos.some(c => c.enabled && c.deviceId === device.value));
    if (selected?.enabled) target.value = selected.id;
    onUploadGameChange(device.value);
    open('upload');
  }
  nav.onclick = () => {
    if (page === 'list') drawer.showModal();
    else back();
  };
  action.onclick = () => {
    if (page === 'detail') return showReleaseMenu(releaseSelected());
    if (tab === 'firmware') return openUpload();
    const [title, reset] = forms[tab];
    reset();
    edit(title);
  };
  function init() {
    if (initialized) return;
    initialized = true;
    const menu = drawer.querySelector('nav');
    for (const [name, keys] of sections) {
      const heading = document.createElement('h2');
      heading.textContent = name;
      menu.append(heading);
      for (const key of keys) {
        const button = document.createElement('button');
        button.textContent = tabs.get(key).textContent;
        button.dataset.section = key;
        button.onclick = () => { drawer.close(); tabs.get(key).click(); };
        menu.append(button);
      }
    }
    drawer.onclick = e => {
      if (e.target === drawer && e.clientX > drawer.getBoundingClientRect().right) drawer.close();
    };
    el('legacy-files').open = !media.matches;
    if (media.matches) {
      history.scrollRestoration = 'manual';
      history.replaceState({admin:true,tab},'');
      el('device-advanced').open = false;
    }
    updateBar();
  }
  window.addEventListener('popstate', event => {
    const state = event.state;
    if (!media.matches || !state?.admin) return;
    drawer.close();
    if (releaseDialog.open && !releaseDialogBusy) releaseDialog.close();
    if (tab !== state.tab) tabs.get(state.tab).click();
    const view = state.view || 'list';
    if (view === 'detail') {
      const fw = releaseFirmwares.find(f => f.id === state.firmware);
      if (!fw) return apply('list');
      include(fw);
      releaseSelectedId = fw.id;
      releaseFilter = ['draft','beta'].includes(fw.releaseStatus) ? 'pending' : fw.releaseStatus;
      renderReleaseList();
    }
    apply(view, state.y);
  });
  media.addEventListener('change', () => {
    if (!initialized) return;
    drawer.close();
    if (!media.matches) el('legacy-files').open = true;
    else if (!BIN_KEYS.some(k => el('file-'+k).files.length)) el('legacy-files').open = false;
    history.scrollRestoration = media.matches ? 'manual' : 'auto';
    el('device-advanced').open = !media.matches;
    if (media.matches) {
      history.replaceState({admin:true,tab}, '');
      if (!el('firmware-upload-panel').classList.contains('hidden') && tab === 'firmware') open('upload');
      else if (forms[tab] && el(({games:'g',devices:'d',ads:'ad'})[tab]+'-edit-id').value) edit('编辑'+tabs.get(tab).textContent);
      else apply('list');
    } else {
      page = 'list';
      updateBar();
    }
    if (!releaseSelected() || !releaseVisible(releaseSelected())) releaseSelectedId = releaseFirmwares.find(releaseVisible)?.id;
    renderReleaseList();
  });
  return {init, tabChanged, edit, finishEdit, detail, matches, include, refreshFilters,
    get active() { return media.matches; }, get uploading() { return media.matches && page === 'upload'; }, get showingDetail() { return media.matches && page === 'detail'; }, back};
})();
