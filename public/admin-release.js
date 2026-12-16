'use strict';
/** 固件工作区：上传为草稿，自测与邀请通过后再选择正式分发范围。 */
let releaseFirmwares = [];
let releaseOta = { releases: [], channels: [] };
let releaseFilter = 'pending';
let releaseSelectedId = new URLSearchParams(location.search).get('firmware');
let releaseDialogBusy = false;
const releaseStatusLabels = { draft: '草稿', beta: '内测中', published: '已上线', withdrawn: '已撤回' };
const releaseTestLabels = { none: '未记录', pass: '已通过', fail: '发现问题' };

async function releaseRequest(url, method = 'GET', body) {
  const response = await fetch(url, {
    method, headers: { ...H, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store',
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `请求失败（${response.status}）`);
  return data;
}
function releaseGameName(id) { return gamesCache.find(g => g.id === id)?.name || '未挂载游戏'; }
function releaseDeviceName(id) { return devicesCache.find(d => d.id === id)?.name || '未知设备'; }
function releaseSelected() { return releaseFirmwares.find(f => f.id === releaseSelectedId); }
function releaseBadge(fw) { return `<span class="release-badge ${escHtml(fw.releaseStatus)}">${releaseStatusLabels[fw.releaseStatus] || '草稿'}</span>`; }
function releaseVisible(fw) { return releaseFilter === 'pending' ? ['draft', 'beta'].includes(fw.releaseStatus) : fw.releaseStatus === releaseFilter; }
function releaseMessage(text, error = false) {
  const el = document.getElementById('release-message');
  el.textContent = text; el.className = 'msg ' + (error ? 'err' : 'ok');
}
function toggleFirmwareUpload(open) {
  const panel = document.getElementById('firmware-upload-panel');
  const expanded = open === undefined ? panel.classList.contains('hidden') : open;
  panel.classList.toggle('hidden', !expanded);
  document.getElementById('new-firmware-btn').setAttribute('aria-expanded', String(expanded));
  if (expanded) document.getElementById('f-name').focus();
}
async function loadList(selectId) {
  try {
    const [list, ota] = await Promise.all([
      releaseRequest('/api/admin/firmwares'), releaseRequest('/api/admin/ota'),
    ]);
    releaseFirmwares = list.firmwares || []; releaseOta = ota;
    if (selectId) releaseSelectedId = selectId;
    const selected = releaseSelected();
    if (selected && (selectId || new URLSearchParams(location.search).has('firmware'))) {
      releaseFilter = ['draft', 'beta'].includes(selected.releaseStatus) ? 'pending' : selected.releaseStatus;
      const url = new URL(location.href); url.searchParams.delete('firmware'); history.replaceState(null, '', url);
    }
    if (!releaseSelected() || !releaseVisible(releaseSelected())) releaseSelectedId = releaseFirmwares.find(releaseVisible)?.id;
    renderReleaseList();
  } catch (error) { releaseMessage(error.message, true); }
}
function renderReleaseList() {
  const box = document.getElementById('fw-groups'); box.replaceChildren();
  for (const button of document.querySelectorAll('#release-filters button')) {
    const key = button.dataset.state;
    const count = releaseFirmwares.filter(f => key === 'pending' ? ['draft', 'beta'].includes(f.releaseStatus) : f.releaseStatus === key).length;
    button.textContent = `${{ pending: '待发布', published: '已上线', withdrawn: '已撤回' }[key]} ${count}`;
    button.setAttribute('aria-pressed', String(key === releaseFilter));
  }
  const visible = releaseFirmwares.filter(releaseVisible);
  if (!visible.length) {
    const empty = document.createElement('p'); empty.className = 'release-empty';
    empty.textContent = releaseFilter === 'pending' ? '暂无待发布固件。上传新固件后可先自测。' : '暂无此状态的固件。';
    box.appendChild(empty);
  }
  const groups = new Map();
  for (const fw of visible) {
    const key = `${fw.gameId}/${fw.deviceId}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(fw);
  }
  for (const list of groups.values()) {
    const group = document.createElement('div'); group.className = 'release-group';
    group.textContent = `${releaseGameName(list[0].gameId)} / ${releaseDeviceName(list[0].deviceId)}`;
    box.appendChild(group);
    for (const fw of list) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'release-version';
      button.setAttribute('aria-pressed', String(fw.id === releaseSelectedId));
      button.innerHTML = `<span class="release-version-top"><span class="release-version-number">${escHtml(fw.version)}</span>${releaseBadge(fw)}</span>
        <span class="release-version-name">${escHtml(fw.name)}</span><span class="hint">${escHtml(fmtSize(fw.totalSize))} · ${escHtml(fmtDate(fw.createdAt))} · 自测${escHtml(releaseTestLabels[fw.testResult || 'none'])}</span>`;
      button.onclick = () => { releaseSelectedId = fw.id; renderReleaseList(); };
      box.appendChild(button);
    }
  }
  renderReleaseDetail();
}
function releaseAddButton(parent, text, run, style = 'secondary small') {
  const button = document.createElement('button'); button.type = 'button'; button.className = `btn ${style}`; button.textContent = text;
  button.onclick = async () => {
    button.disabled = true;
    try { await run(); } catch (error) { releaseMessage(error.message, true); }
    finally { button.disabled = false; }
  };
  parent.appendChild(button); return button;
}
function renderReleaseDetail() {
  const box = document.getElementById('firmware-detail'); const fw = releaseSelected(); box.replaceChildren();
  if (!fw) { box.innerHTML = '<p class="hint">选择一个版本查看详情。</p>'; return; }
  const releases = (releaseOta.releases || []).filter(r => r.firmwareId === fw.id);
  const channels = (releaseOta.channels || []).filter(c => releases.some(r => r.id === c.release_id));
  const usb = fw.files?.find(f=>f.key === 'partitions')?.usbManifest;
  const channelText = channel => channels.filter(c => c.channel === channel).map(c => c.flavor === 'lite' ? 'Lite 已推送' : 'Claw 已推送').join(' / ') || '未推送';
  box.innerHTML = `<div class="release-detail-top"><h3>版本 ${escHtml(fw.version)}</h3>${releaseBadge(fw)}</div>
    <p class="hint">${escHtml(releaseDeviceName(fw.deviceId))}</p>
    <div class="release-section"><div class="release-key-value"><span>固件文件</span><span>${fw.files?.length || 0} 个 · ${escHtml(fmtSize(fw.totalSize))}</span></div>
    ${usb?.preflight ? `<div class="release-key-value"><span>USB 存档迁移</span><span class="release-good">已校验 · ${escHtml(usb.saveMigration)} · ${Number(usb.saveSchema)} / ${Number(usb.saveVersion)}</span></div>` : ''}
    <div class="release-key-value"><span>OTA 签名</span><span class="${releases.length ? 'release-good' : ''}">${releases.length ? '已匹配' : '未导入'}</span></div>
    <div class="release-key-value"><span>清单请求 / 成功刷入</span><span>${Number(fw.downloads || 0)} / ${Number(fw.installCount || 0)}</span></div>
    <div class="release-key-value"><span>网页刷机</span><span>${fw.releaseStatus === 'published' ? '已公开' : '未公开'}</span></div>
    <div class="release-key-value"><span>内测 OTA</span><span>${escHtml(channelText('beta'))}</span></div>
    <div class="release-key-value"><span>正式 OTA</span><span>${escHtml(channelText('stable'))}</span></div></div>
    <div class="release-section"><div class="release-key-value"><span>自测结果</span><span class="${fw.testResult === 'pass' ? 'release-good' : ''}">${releaseTestLabels[fw.testResult || 'none']}</span></div>
    ${fw.testNotes ? `<p class="release-notes">${escHtml(fw.testNotes)}</p>` : ''}
    ${fw.notes ? `<p class="release-notes">${escHtml(fw.notes)}</p>` : ''}</div>`;
  const actions = document.createElement('div'); actions.className = 'release-actions';
  releaseAddButton(actions, fw.releaseStatus === 'withdrawn' ? '查看版本' : '进入自测', () => openReleasePreview(fw), fw.testResult === 'pass' ? 'secondary small' : 'small');
  if (fw.releaseStatus !== 'published') releaseAddButton(actions, '发布正式版', () => showReleasePublish(fw), fw.testResult === 'pass' ? 'small' : 'secondary small');
  else {
    const link = document.createElement('a'); link.className = 'btn small'; link.textContent = '查看公开页';
    const g = gamesCache.find(x => x.id === fw.gameId), d = devicesCache.find(x => x.id === fw.deviceId);
    if (g && d) {
      link.href = '/games/'+encodeURIComponent(g.slug)+'?' + new URLSearchParams({d:d.slug});
      actions.appendChild(link);
    }
  }
  box.appendChild(actions);
  const links = document.createElement('div'); links.className = 'release-links';
  if (['draft', 'beta'].includes(fw.releaseStatus)) releaseAddButton(links, '邀请内测', () => showReleaseInvites(fw), 'secondary small');
  releaseAddButton(links, '编辑信息', () => doEdit(fw), 'secondary small');
  if (fw.releaseStatus !== 'withdrawn') releaseAddButton(links, '撤回版本', () => showReleaseWithdraw(fw), 'secondary small');
  else releaseAddButton(links, '恢复为草稿', async () => {
    await releaseRequest(`/api/admin/firmwares/${fw.id}/state`, 'PUT', { releaseStatus: 'draft' });
    await loadList(fw.id); releaseMessage('已恢复为草稿。');
  }, 'secondary small');
  box.appendChild(links);
  const ota = document.createElement('div'); ota.className = 'release-section release-links';
  if (releases.length && fw.releaseStatus !== 'withdrawn') releaseAddButton(ota, '推送内测 OTA', () => showReleaseBeta(fw, releases), 'secondary small');
  else if (!releases.length && fw.releaseStatus !== 'withdrawn') releaseAddButton(ota, '导入 OTA 签名', async () => {
    document.querySelector('[data-tab="ota"]').click();
    await loadOta();
    document.getElementById('ota-firmware').value = fw.id;
  }, 'secondary small');
  releaseAddButton(ota, '删除文件', () => doDelete(fw), 'danger small');
  box.appendChild(ota);
}
async function openReleasePreview(fw) {
  if (fw.releaseStatus === 'draft') await releaseRequest(`/api/admin/firmwares/${fw.id}/state`, 'PUT', { releaseStatus: 'beta' });
  location.href = '/?' + new URLSearchParams({ preview: fw.id });
}
const releaseDialog = document.getElementById('release-dialog');
function closeReleaseDialog() { if (!releaseDialogBusy) releaseDialog.close(); }
document.getElementById('release-dialog-close').onclick = closeReleaseDialog;
releaseDialog.addEventListener('cancel', event => { if (releaseDialogBusy) event.preventDefault(); });
function showReleaseDialog(title, body, confirmText, run, danger = false) {
  document.getElementById('release-dialog-title').textContent = title;
  document.getElementById('release-dialog-body').innerHTML = body;
  document.getElementById('release-dialog-message').textContent = '';
  const actions = document.getElementById('release-dialog-actions'); actions.replaceChildren();
  releaseAddButton(actions, '取消', closeReleaseDialog);
  if (confirmText) releaseAddButton(actions, confirmText, async () => {
    releaseDialogBusy = true;
    const buttons = releaseDialog.querySelectorAll('button'); buttons.forEach(b => { b.disabled = true; });
    try { await run(); releaseDialog.close(); }
    catch (error) { document.getElementById('release-dialog-message').textContent = error.message; }
    finally { releaseDialogBusy = false; buttons.forEach(b => { b.disabled = false; }); }
  }, danger ? 'danger small' : 'small');
  if (!releaseDialog.open) releaseDialog.showModal();
}
function showReleasePublish(fw) {
  const releases = (releaseOta.releases || []).filter(r => r.firmwareId === fw.id);
  showReleaseDialog('发布正式版', `<div class="release-summary">${escHtml(fw.name)} ${escHtml(fw.version)}<p class="hint">${escHtml(releaseDeviceName(fw.deviceId))}</p></div>
    <div class="release-key-value"><span>自测结果</span><span>${releaseTestLabels[fw.testResult || 'none']}</span></div>
    <label class="release-check"><input type="checkbox" checked disabled><span>公开网页刷机<small class="hint">所有访客可在主页看到并刷入。</small></span></label>
    <label class="release-check"><input id="release-sync-ota" type="checkbox" ${releases.length ? '' : 'disabled'}><span>同步推送正式 OTA<small class="hint">${releases.length ? '替换所选正式通道，普通设备检查更新时可收到。' : '尚未导入匹配的 OTA 签名。'}</small></span></label>
    ${releases.length ? `<div class="field"><label for="release-ota-select">OTA 版本</label><select id="release-ota-select">${releases.map(r => `<option value="${escHtml(r.id)}">${escHtml(r.flavor)} · ${escHtml(r.version)} · build ${r.build}</option>`).join('')}</select></div>` : ''}`,
  '确认发布', async () => {
    const body = { releaseStatus: 'published' };
    if (document.getElementById('release-sync-ota').checked) body.otaReleaseId = document.getElementById('release-ota-select').value;
    await releaseRequest(`/api/admin/firmwares/${fw.id}/state`, 'PUT', body);
    await loadList(fw.id); loadOta(); releaseMessage('已正式发布。');
  });
}
function showReleaseWithdraw(fw) {
  showReleaseDialog('撤回版本', `<div class="release-summary">${escHtml(fw.name)} ${escHtml(fw.version)}</div><p>停止提供此版本的新刷机入口，撤回指向它的 OTA 更新及内测链接。</p><p class="hint">已经安装的设备保持当前版本。</p>`, '确认撤回', async () => {
    await releaseRequest(`/api/admin/firmwares/${fw.id}/state`, 'PUT', { releaseStatus: 'withdrawn' });
    await loadList(fw.id); loadOta(); releaseMessage('已撤回版本。');
  }, true);
}
function showReleaseBeta(fw, releases) {
  showReleaseDialog('推送内测 OTA', `<div class="release-summary">${escHtml(fw.name)} ${escHtml(fw.version)}</div>
    <p>仅更新内测通道，正式 OTA 保持原版本。</p><p class="hint">设备内测 OTA 暂未开放，请先通过网页连接 USB 自测。</p>
    <div class="field"><label for="release-beta-select">OTA 版本</label><select id="release-beta-select">${releases.map(r => `<option value="${escHtml(r.id)}">${escHtml(r.flavor)} · build ${r.build}</option>`).join('')}</select></div>`, '确认推送', async () => {
    const body = { releaseStatus: fw.releaseStatus === 'published' ? 'published' : 'beta' };
    // 正式版本的 beta 通道直接切换，不重复操作正式通道。
    const releaseId = document.getElementById('release-beta-select').value;
    if (fw.releaseStatus === 'published') {
      const r = releases.find(x => x.id === releaseId);
      await releaseRequest(`/api/admin/ota/channels/${r.flavor}/beta`, 'PUT', { releaseId });
    } else { body.otaReleaseId = releaseId; await releaseRequest(`/api/admin/firmwares/${fw.id}/state`, 'PUT', body); }
    await loadList(fw.id); loadOta(); releaseMessage('内测 OTA 已推送，正式通道保持原版本。');
  });
}
async function showReleaseInvites(fw, created) {
  const data = await releaseRequest(`/api/admin/firmwares/${fw.id}/test-links`);
  const links = data.links || data.testLinks || [];
  showReleaseDialog('邀请内测', `<div class="release-summary">${escHtml(fw.name)} ${escHtml(fw.version)}</div>
    ${created ? `<div class="field"><label for="release-link">内测链接（关闭后不再显示，请及时复制）</label><input class="release-token" id="release-link" readonly value="${escHtml(new URL(created.path, location.origin).href)}"></div><button type="button" id="release-copy" class="btn secondary small">复制链接</button>` : ''}
    <div class="field"><label for="release-expiry">新链接有效期</label><select id="release-expiry"><option value="1">1 天</option><option value="3">3 天</option><option value="7" selected>7 天</option></select></div>
    <div id="release-existing-links">${links.map(link => `<div class="release-link-row"><span>${link.revokedAt ? '已撤销' : link.expiresAt <= Date.now() ? '已到期' : '有效'} · ${escHtml(fmtDate(link.expiresAt))} 到期</span>${!link.revokedAt && link.expiresAt > Date.now() ? `<button type="button" class="release-text-btn danger" data-revoke-link="${escHtml(link.id)}">撤销</button>` : ''}</div>`).join('')}</div>`, null);
  const actions = document.getElementById('release-dialog-actions');
  releaseAddButton(actions, '生成新链接', async () => {
    try {
      if (fw.releaseStatus === 'draft') { await releaseRequest(`/api/admin/firmwares/${fw.id}/state`, 'PUT', { releaseStatus: 'beta' }); fw.releaseStatus = 'beta'; }
      const link = await releaseRequest(`/api/admin/firmwares/${fw.id}/test-links`, 'POST', { expiresInDays: Number(document.getElementById('release-expiry').value) });
      await showReleaseInvites(fw, link); await loadList(fw.id);
    } catch (error) { document.getElementById('release-dialog-message').textContent = error.message; }
  }, 'small');
  document.getElementById('release-copy')?.addEventListener('click', async () => {
    const input = document.getElementById('release-link');
    try { await navigator.clipboard.writeText(input.value); document.getElementById('release-copy').textContent = '已复制'; }
    catch { input.select(); document.getElementById('release-dialog-message').textContent = '请复制选中的链接。'; }
  });
  for (const button of document.querySelectorAll('[data-revoke-link]')) button.onclick = async () => {
    button.disabled = true;
    try { await releaseRequest(`/api/admin/firmwares/${fw.id}/test-links/${button.dataset.revokeLink}`, 'DELETE'); await showReleaseInvites(fw, created); }
    catch (error) { document.getElementById('release-dialog-message').textContent = error.message; button.disabled = false; }
  };
}
document.getElementById('release-filters').addEventListener('click', event => {
  const button = event.target.closest('button[data-state]'); if (!button) return;
  releaseFilter = button.dataset.state; releaseSelectedId = releaseFirmwares.find(releaseVisible)?.id; renderReleaseList();
});
