'use strict';
/** 固件工作区：按版本号组织构建，公开分发需单独确认。 */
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
function releaseVisible(fw) { return adminMobile.matches(fw) && releaseInGroup(fw); }
function releaseInGroup(fw) { return releaseFilter === 'pending' ? ['draft', 'beta'].includes(fw.releaseStatus) : fw.releaseStatus === releaseFilter; }
function releaseMessage(text, error = false) {
  const el = document.getElementById('release-message');
  el.textContent = text; el.className = 'msg ' + (error ? 'err' : 'ok');
}
function toggleFirmwareUpload(open) {
  const panel = document.getElementById('firmware-upload-panel');
  const expanded = open === undefined ? panel.classList.contains('hidden') : open;
  panel.classList.toggle('hidden', !expanded);
  document.getElementById('new-firmware-btn').setAttribute('aria-expanded', String(expanded));
  if (expanded) {
    prepareUploadTarget();
    if (!adminMobile.active) document.getElementById('f-name').focus();
  }
}
async function loadList(selectId) {
  try {
    const [list, ota] = await Promise.all([
      releaseRequest('/api/admin/firmwares'), releaseRequest('/api/admin/ota'),
    ]);
    releaseFirmwares = list.firmwares || []; releaseOta = ota;
    prepareUploadTarget();
    if (selectId) releaseSelectedId = selectId;
    const selected = releaseSelected();
    const fromPreview = new URLSearchParams(location.search).has('firmware');
    if (selected && (selectId || fromPreview)) {
      adminMobile.include(selected);
      releaseFilter = ['draft', 'beta'].includes(selected.releaseStatus) ? 'pending' : selected.releaseStatus;
      const url = new URL(location.href); url.searchParams.delete('firmware'); history.replaceState(history.state, '', url);
    }
    if (!selected && adminMobile.showingDetail) adminMobile.back();
    if (!releaseSelected() || !releaseVisible(releaseSelected())) releaseSelectedId = releaseFirmwares.find(releaseVisible)?.id;
    renderReleaseList();
    if (fromPreview && selected) adminMobile.detail();
    return true;
  } catch (error) { releaseMessage(error.message, true); }
}
function renderReleaseList() {
  const box = document.getElementById('fw-groups'); box.replaceChildren();
  const filtered = releaseFirmwares.filter(adminMobile.matches);
  for (const button of document.querySelectorAll('#release-filters button')) {
    const key = button.dataset.state;
    const count = filtered.filter(f => key === 'pending' ? ['draft', 'beta'].includes(f.releaseStatus) : f.releaseStatus === key).length;
    button.textContent = `${{ pending: '待发布', published: '已上线', withdrawn: '已撤回' }[key]} ${count}`;
    button.setAttribute('aria-pressed', String(key === releaseFilter));
  }
  const visible = releaseFirmwares.filter(releaseVisible);
  if (!visible.length) {
    const empty = document.createElement('p'); empty.className = 'release-empty';
    empty.textContent = filtered.length && releaseFilter === 'pending' ? '暂无待发布固件。上传新固件后可先自测。' : '暂无此状态的固件。';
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
        <span class="release-version-name">${escHtml(fw.name)} · <code>${escHtml(releaseSha(fw))}</code></span><span class="hint">${escHtml(fmtSize(fw.totalSize))} · ${escHtml(fmtDate(fw.createdAt))} · 自测${escHtml(releaseTestLabels[fw.testResult || 'none'])}</span>`;
      button.onclick = () => { releaseSelectedId = fw.id; adminMobile.detail(); renderReleaseList(); };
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
function releaseSha(fw) { return fw?.artifactSha256 ? 'SHA ' + fw.artifactSha256.slice(0, 8) : '暂无 SHA'; }
function releaseLocked(fw) { return fw.publishedAt != null || fw.releaseStatus === 'published'; }
function releaseBuilds(fw) {
  return releaseFirmwares.filter(f => f.gameId === fw.gameId && f.deviceId === fw.deviceId && f.version === fw.version);
}
function renderReleaseBuilds(box, fw) {
  const line = document.createElement('div');
  line.className = 'release-build';
  const label = document.createElement('code');
  label.textContent = releaseSha(fw);
  line.append(label);
  if (fw.artifactSha256) {
    const copy = releaseAddButton(line, '复制完整 SHA', async () => {
      try {
        await navigator.clipboard.writeText(fw.artifactSha256);
        copy.textContent = '已复制';
      } catch { window.prompt('请复制 SHA-256', fw.artifactSha256); }
    }, 'release-text-btn');
  }
  box.append(line);
  const builds = releaseBuilds(fw);
  if (builds.length < 2) return;
  const history = document.createElement('details');
  history.className = 'release-build-history';
  const title = document.createElement('summary');
  title.textContent = '同版本构建记录（' + builds.length + '）';
  history.append(title);
  for (const build of builds) {
    const button = releaseAddButton(history, [releaseSha(build), releaseStatusLabels[build.releaseStatus], fmtDate(build.createdAt)].join(' · '), () => {
      releaseSelectedId = build.id;
      releaseFilter = ['draft', 'beta'].includes(build.releaseStatus) ? 'pending' : build.releaseStatus;
      renderReleaseList();
      document.querySelector('.release-build-history').open = true;
    });
    button.disabled = build.id === fw.id;
  }
  box.append(history);
}
function renderReleaseDetail() {
  const box = document.getElementById('firmware-detail'); const fw = releaseSelected(); box.replaceChildren();
  if (!fw) { box.innerHTML = '<p class="hint">选择一个版本查看详情。</p>'; return; }
  const releases = (releaseOta.releases || []).filter(r => r.firmwareId === fw.id);
  const channels = (releaseOta.channels || []).filter(c => releases.some(r => r.id === c.release_id));
  const usb = fw.files?.find(f=>f.key === 'partitions')?.usbManifest;
  const channelText = channel => channels.filter(c => c.channel === channel).map(c => c.flavor === 'lite' ? 'Lite 已推送' : 'Claw 已推送').join(' / ') || '未推送';
  const mobile = adminMobile.active;
  const subtitle = (mobile ? releaseGameName(fw.gameId)+' · ' : '') + releaseDeviceName(fw.deviceId);
  const migration = usb?.preflight ? `<div class="release-key-value"><span>USB 存档迁移</span><span class="release-good">已校验 · ${escHtml(usb.saveMigration)} · ${Number(usb.saveSchema)} / ${Number(usb.saveVersion)}</span></div>` : '';
  const info = `<div class="release-key-value"><span>固件文件</span><span>${fw.files?.length || 0} 个 · ${escHtml(fmtSize(fw.totalSize))}</span></div>
    ${mobile ? '' : migration}
    <div class="release-key-value"><span>OTA 签名</span><span class="${releases.length ? 'release-good' : ''}">${releases.length ? '已匹配' : '未导入'}</span></div>
    <div class="release-key-value"><span>清单请求 / 成功刷入</span><span>${Number(fw.downloads || 0)} / ${Number(fw.installCount || 0)}</span></div>
    <div class="release-key-value"><span>网页刷机</span><span>${fw.releaseStatus === 'published' ? '已公开' : '未公开'}</span></div>
    <div class="release-key-value"><span>内测 OTA</span><span>${escHtml(channelText('beta'))}</span></div>
    <div class="release-key-value"><span>正式 OTA</span><span>${escHtml(channelText('stable'))}</span></div>`;
  const test = `<div class="release-key-value"><span>自测结果</span><span class="${fw.testResult === 'pass' ? 'release-good' : ''}">${releaseTestLabels[fw.testResult || 'none']}</span></div>
    ${fw.testNotes ? `<p class="release-notes">${escHtml(fw.testNotes)}</p>` : ''}`;
  const notes = fw.notes ? `<p class="release-notes">${escHtml(fw.notes)}</p>` : '';
  box.innerHTML = `<div class="release-detail-top"><h3>版本 ${escHtml(fw.version)}</h3>${releaseBadge(fw)}</div>
    <p class="hint">${escHtml(subtitle)}</p>`;
  renderReleaseBuilds(box, fw);
  if (mobile) {
    box.insertAdjacentHTML('beforeend', `
      ${fw.image ? `<img class="release-cover" loading="lazy" src="${escHtml(fw.image)}" alt="固件封面">` : ''}
      <div class="release-section">
        <div class="release-detail-top release-log-title"><strong>更新日志</strong></div>
        ${notes || '<p class="hint">暂无更新日志</p>'}
      </div>
      <div class="release-section release-status">${test}${migration}</div>
      <details class="release-section firmware-info"><summary>固件与更新通道</summary>${info}</details>`);
    releaseAddButton(box.querySelector('.release-log-title'), '编辑', () => doEdit(fw), 'release-text-btn');
    const status = box.querySelector('.release-status');
    if (fw.releaseStatus === 'beta' || fw.releaseStatus === 'published') {
      releaseAddButton(status, '进入自测', () => openReleasePreview(fw), 'release-text-btn');
    }
    if (!navigator.serial && fw.releaseStatus !== 'withdrawn') {
      const hint = document.createElement('p');
      hint.className = 'hint';
      hint.textContent = '当前浏览器不支持 USB 刷机，可用电脑 Chrome 或 Edge 自测。';
      status.append(hint);
    }
  } else {
    box.insertAdjacentHTML('beforeend', `<div class="release-section">${info}</div><div class="release-section">${test}${notes}</div>`);
  }
  const actions = document.createElement('div'); actions.className = 'release-actions';
  if (mobile) {
    if (fw.releaseStatus === 'draft') {
      releaseAddButton(actions, '编辑信息', () => doEdit(fw));
      releaseAddButton(actions, '开启内测', async () => {
        if (!await activateRelease(fw, { releaseStatus: 'beta' })) return;
        await loadList(fw.id);
        releaseMessage('已开启内测，可邀请伙伴测试。');
      }, 'small');
    } else if (fw.releaseStatus === 'beta') {
      releaseAddButton(actions, '邀请内测', () => showReleaseInvites(fw));
      releaseAddButton(actions, '发布正式版', () => showReleasePublish(fw), 'small');
    } else if (fw.releaseStatus === 'withdrawn') {
      releaseAddButton(actions, '查看版本', () => openReleasePreview(fw));
      releaseAddButton(actions, '恢复为草稿', () => restoreRelease(fw), 'small');
    } else {
      releaseAddButton(actions, '编辑信息', () => doEdit(fw));
    }
  } else {
    releaseAddButton(actions, fw.releaseStatus === 'withdrawn' ? '查看版本' : '进入自测', () => openReleasePreview(fw), fw.testResult === 'pass' ? 'secondary small' : 'small');
    if (!['published', 'withdrawn'].includes(fw.releaseStatus)) releaseAddButton(actions, '发布正式版', () => showReleasePublish(fw), fw.testResult === 'pass' ? 'small' : 'secondary small');
  }
  if (fw.releaseStatus === 'published') {
    const link = document.createElement('a'); link.className = 'btn small'; link.textContent = '查看公开页';
    const g = gamesCache.find(x => x.id === fw.gameId), d = devicesCache.find(x => x.id === fw.deviceId);
    if (g && d) {
      link.href = '/games/'+encodeURIComponent(g.slug)+'?' + new URLSearchParams({d:d.slug});
      actions.appendChild(link);
    }
  }
  box.appendChild(actions);
  if (mobile) return;
  const links = document.createElement('div'); links.className = 'release-links';
  if (fw.releaseStatus === 'draft' && releaseBuilds(fw).some(f => f.releaseStatus === 'beta')) {
    releaseAddButton(links, '替换内测', async () => {
      if (await activateRelease(fw, {releaseStatus:'beta'})) await loadList(fw.id);
    });
  }
  if (['draft', 'beta'].includes(fw.releaseStatus)) releaseAddButton(links, '邀请内测', () => showReleaseInvites(fw), 'secondary small');
  releaseAddButton(links, '编辑信息', () => doEdit(fw), 'secondary small');
  if (fw.releaseStatus !== 'withdrawn') releaseAddButton(links, '撤回版本', () => showReleaseWithdraw(fw), 'secondary small');
  else releaseAddButton(links, '恢复为草稿', () => restoreRelease(fw));
  box.appendChild(links);
  const ota = document.createElement('div'); ota.className = 'release-section release-links';
  releaseOtaActions(ota, fw, releases);
  if (!releaseLocked(fw)) releaseAddButton(ota, '删除文件', () => doDelete(fw), 'danger small');
  box.appendChild(ota);
}
async function restoreRelease(fw) {
  await releaseRequest(`/api/admin/firmwares/${fw.id}/state`, 'PUT', { releaseStatus: 'draft' });
  await loadList(fw.id); releaseMessage('已恢复为草稿。');
}
function releaseOtaActions(ota, fw, releases) {
  if (releases.length && fw.releaseStatus !== 'withdrawn') releaseAddButton(ota, '推送内测 OTA', () => showReleaseBeta(fw, releases), 'secondary small');
  else if (!releases.length && fw.releaseStatus !== 'withdrawn') releaseAddButton(ota, '导入 OTA 签名', async () => {
    closeReleaseDialog();
    const button = document.querySelector('#tabs [data-tab="ota"]');
    button.dataset.firmware = fw.id;
    button.click();
  }, 'secondary small');
}
function showReleaseMenu(fw) {
  if (!fw) return;
  showReleaseDialog('更多操作', `<p class="hint">${escHtml(fw.name)} · ${escHtml(fw.version)}</p>`, null);
  const menu = document.getElementById('release-dialog-body');
  releaseAddButton(menu, '编辑信息', () => doEdit(fw));
  if (fw.releaseStatus === 'draft') releaseAddButton(menu, '进入自测', () => openReleasePreview(fw));
  const releases = (releaseOta.releases || []).filter(r => r.firmwareId === fw.id);
  const otaTarget = gamesCache.some(g => g.id === fw.gameId && g.slug === 'stickmon') &&
    devicesCache.some(d => d.id === fw.deviceId && d.slug === releaseOta.deviceSlug);
  if (releases.length || otaTarget) releaseOtaActions(menu, fw, releases);
  if (fw.releaseStatus !== 'withdrawn') releaseAddButton(menu, '撤回版本', () => showReleaseWithdraw(fw), 'danger small');
  if (!releaseLocked(fw)) releaseAddButton(menu, '删除文件', async () => { closeReleaseDialog(); await doDelete(fw); }, 'danger small');
}
// 老草稿可能与当前内测同号。手动切换时明确展示影响，并校验管理员看到的内测 ID。
async function activateRelease(fw, body) {
  const beta = releaseBuilds(fw).find(f => f.releaseStatus === 'beta' && f.id !== fw.id);
  if (beta && !confirm('将撤回当前内测 ' + releaseSha(beta) + '，旧邀请和 OTA 推送将失效。继续使用 ' + releaseSha(fw) + ' 吗？')) return false;
  await releaseRequest(`/api/admin/firmwares/${fw.id}/state`, 'PUT', { ...body, replaceBetaId: beta?.id || '' });
  return true;
}
async function openReleasePreview(fw) {
  if (fw.releaseStatus === 'draft' && !releaseBuilds(fw).some(f => f.releaseStatus === 'beta' || releaseLocked(f))) {
    await activateRelease(fw, { releaseStatus: 'beta' });
  }
  location.href = '/?' + new URLSearchParams({ preview: fw.id });
}
const releaseDialog = document.getElementById('release-dialog');
// 内测链接只在这一轮对话框存活，关闭时移除明文。
releaseDialog.addEventListener('close', () => {
  if (!releaseDialog.open) {
    document.getElementById('release-dialog-body').replaceChildren();
    document.getElementById('release-dialog-actions').replaceChildren();
  }
});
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
  releaseDialog.scrollTop = 0;
}
function showReleasePublish(fw) {
  const releases = (releaseOta.releases || []).filter(r => r.firmwareId === fw.id);
  showReleaseDialog('发布正式版', `<div class="release-summary">${escHtml(fw.name)} ${escHtml(fw.version)} · ${escHtml(releaseSha(fw))}<p class="hint">${escHtml(releaseDeviceName(fw.deviceId))}</p></div>
    <div class="release-key-value"><span>自测结果</span><span>${releaseTestLabels[fw.testResult || 'none']}</span></div>
    <label class="release-check"><input type="checkbox" checked disabled><span>公开网页刷机<small class="hint">所有访客可在主页看到并刷入。</small></span></label>
    <label class="release-check"><input id="release-sync-ota" type="checkbox" ${releases.length ? '' : 'disabled'}><span>同步推送正式 OTA<small class="hint">${releases.length ? '替换所选正式通道，普通设备检查更新时可收到。' : '尚未导入匹配的 OTA 签名。'}</small></span></label>
    ${releases.length ? `<div class="field"><label for="release-ota-select">OTA 版本</label><select id="release-ota-select">${releases.map(r => `<option value="${escHtml(r.id)}">${escHtml(r.flavor)} · ${escHtml(r.version)} · build ${r.build}</option>`).join('')}</select></div>` : ''}`,
  '确认发布', async () => {
    const body = { releaseStatus: 'published' };
    if (document.getElementById('release-sync-ota').checked) body.otaReleaseId = document.getElementById('release-ota-select').value;
    if (!await activateRelease(fw, body)) return;
    await loadList(fw.id); loadOta(); releaseMessage('已正式发布。');
  });
}
function showReleaseWithdraw(fw) {
  showReleaseDialog('撤回版本', `<div class="release-summary">${escHtml(fw.name)} ${escHtml(fw.version)} · ${escHtml(releaseSha(fw))}</div><p>停止提供此版本的新刷机入口，撤回指向它的 OTA 更新及内测链接。</p><p class="hint">已经安装的设备保持当前版本。</p>`, '确认撤回', async () => {
    await releaseRequest(`/api/admin/firmwares/${fw.id}/state`, 'PUT', { releaseStatus: 'withdrawn' });
    await loadList(fw.id); loadOta(); releaseMessage('已撤回版本。');
  }, true);
}
function showReleaseBeta(fw, releases) {
  showReleaseDialog('推送内测 OTA', `<div class="release-summary">${escHtml(fw.name)} ${escHtml(fw.version)} · ${escHtml(releaseSha(fw))}</div>
    <p>仅更新内测通道，正式 OTA 保持原版本。</p><p class="hint">设备内测 OTA 暂未开放，请先通过网页连接 USB 自测。</p>
    <div class="field"><label for="release-beta-select">OTA 版本</label><select id="release-beta-select">${releases.map(r => `<option value="${escHtml(r.id)}">${escHtml(r.flavor)} · build ${r.build}</option>`).join('')}</select></div>`, '确认推送', async () => {
    const body = { releaseStatus: fw.releaseStatus === 'published' ? 'published' : 'beta' };
    // 正式版本的 beta 通道直接切换，不重复操作正式通道。
    const releaseId = document.getElementById('release-beta-select').value;
    if (fw.releaseStatus === 'published') {
      const r = releases.find(x => x.id === releaseId);
      await releaseRequest(`/api/admin/ota/channels/${r.flavor}/beta`, 'PUT', { releaseId });
    } else if (!await activateRelease(fw, { ...body, otaReleaseId: releaseId })) return;
    await loadList(fw.id); loadOta(); releaseMessage('内测 OTA 已推送，正式通道保持原版本。');
  });
}
async function showReleaseInvites(fw) {
  const endpoint = `/api/admin/firmwares/${fw.id}/test-links`;
  const {testLinks = []} = await releaseRequest(endpoint);
  const content = `<div class="release-summary">${escHtml(fw.name)} · ${escHtml(fw.version)} · ${escHtml(releaseSha(fw))}</div>
    <fieldset class="invite-expiry"><legend>链接有效期</legend>
      ${[1,3,7].map(days => `<label><input type="radio" name="expiry" value="${days}" ${days === 7 ? 'checked' : ''}><span>${days} 天</span></label>`).join('')}
    </fieldset>
    <div id="invite-create"></div>
    <div id="invite-result" class="field hidden">
      <label for="release-link">关闭后链接将不再显示，请及时保存</label>
      <input class="release-token" id="release-link" readonly>
      <div class="release-actions" id="invite-share"></div>
    </div>
    <div id="release-existing-links"></div>`;
  showReleaseDialog('邀请内测', content, null);
  const input = document.getElementById('release-link');
  const message = document.getElementById('release-dialog-message');
  const share = document.getElementById('invite-share');
  let current;
  async function copyLink() {
    message.textContent = '';
    try { await navigator.clipboard.writeText(input.value); copy.textContent = '已复制'; }
    catch { input.select(); message.textContent = '请长按复制链接。'; }
  }
  const copy = releaseAddButton(share, '复制链接', copyLink);
  if (navigator.share) releaseAddButton(share, '分享', async () => {
    try { await navigator.share({title: fw.name+' '+fw.version, url: input.value}); }
    catch (error) { if (error.name !== 'AbortError') message.textContent = '无法分享，请复制链接。'; }
  });
  const list = document.getElementById('release-existing-links');
  function renderLinks() {
    list.replaceChildren();
    for (const link of testLinks) {
      const row = document.createElement('div');
      row.className = 'release-link-row';
      const valid = !link.revokedAt && link.expiresAt > Date.now();
      const label = document.createElement('span');
      label.textContent = (link.revokedAt ? '已撤销' : valid ? '有效' : '已到期')+' · '+fmtDate(link.expiresAt)+' 到期';
      row.append(label);
      if (valid) releaseAddButton(row, '撤销', async () => {
        if (!confirm('撤销后，此链接将不能再用于内测。确认撤销？')) return;
        try {
          await releaseRequest(endpoint+'/'+link.id,'DELETE');
          link.revokedAt = Date.now();
          if (link.id === current) { input.value = ''; hide('invite-result'); }
          renderLinks();
        } catch (error) { message.textContent = error.message; }
      }, 'release-text-btn danger');
      list.append(row);
    }
  }
  renderLinks();
  releaseAddButton(document.getElementById('invite-create'), '生成并复制链接', async () => {
    releaseDialogBusy = true;
    try {
      const expiresInDays = Number(releaseDialog.querySelector('input[name="expiry"]:checked').value);
      if (fw.releaseStatus === 'draft') {
        if (!await activateRelease(fw, { releaseStatus: 'beta' })) return;
        fw.releaseStatus = 'beta';
        await loadList(fw.id);
      }
      const link = await releaseRequest(endpoint, 'POST', {expiresInDays});
      current = link.id;
      input.value = new URL(link.path, location.origin).href;
      testLinks.unshift({id:link.id, expiresAt:link.expiresAt});
      show('invite-result');
      copy.textContent = '复制链接';
      renderLinks();
      await copyLink();
    } catch (error) { message.textContent = error.message; }
    finally { releaseDialogBusy = false; }
  }, 'small');
}
document.getElementById('release-filters').addEventListener('click', event => {
  const button = event.target.closest('button[data-state]'); if (!button) return;
  releaseFilter = button.dataset.state; releaseSelectedId = releaseFirmwares.find(releaseVisible)?.id; renderReleaseList();
});
