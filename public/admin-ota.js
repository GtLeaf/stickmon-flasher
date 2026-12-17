'use strict';
/** 管理端 OTA 发布：显示签名中的版本，不能编辑目标或文件哈希。 */
let otaRequest = 0;
async function loadOta(selectedId) {
  const request = ++otaRequest;
  const message = document.getElementById('ota-message');
  try {
    const [otaRes, firmwareRes] = await Promise.all([
      fetch('/api/admin/ota', { headers: H }), fetch('/api/admin/firmwares', { headers: H }),
    ]);
    if (!otaRes.ok || !firmwareRes.ok) throw new Error('加载失败');
    const ota = await otaRes.json(), list = await firmwareRes.json();
    if (request !== otaRequest) return;
    const select = document.getElementById('ota-firmware');
    const previous = selectedId || select.value; select.replaceChildren();
    const device = devicesCache.find(d => d.slug === ota.deviceSlug);
    const game = gamesCache.find(g => g.slug === 'stickmon');
    const firmwares = (list.firmwares || []).filter(f => f.deviceId === device?.id && f.gameId === game?.id && f.releaseStatus !== 'withdrawn');
    if (!firmwares.length) {
      const option = document.createElement('option'); option.value = '';
      option.textContent = '请先上传微雪 V2 固件'; select.appendChild(option);
    }
    for (const fw of firmwares) {
      const option = document.createElement('option'); option.value = fw.id;
      option.textContent = `${fw.name} ${fw.version} · ${releaseSha(fw)} · ${{ draft: '草稿', beta: '内测中', published: '已上线' }[fw.releaseStatus] || '已上线'}`;
      select.appendChild(option);
    }
    if ([...select.options].some(o => o.value === previous)) select.value = previous;
    const channels = document.getElementById('ota-channels');
    channels.replaceChildren();
    const title = document.createElement('strong');
    title.textContent = (device?.name || '微雪 V2') + ' · 当前通道';
    channels.append(title);
    for (const flavor of ['lite','claw']) {
      for (const channel of ['stable','beta']) {
        const active = ota.releases.find(r => r.flavor === flavor && ota.channels.some(c => c.release_id === r.id && c.channel === channel));
        const row = document.createElement('div');
        row.className = 'release-key-value';
        const label = document.createElement('span'), version = document.createElement('span');
        label.textContent = (flavor === 'lite' ? 'Lite' : 'Claw') + (channel === 'stable' ? ' 正式' : ' 内测');
        version.textContent = active ? active.version+' · '+active.build : '未推送';
        row.append(label,version); channels.append(row);
      }
    }
    const box = document.getElementById('ota-list'); box.replaceChildren();
    for (const r of ota.releases) {
      const item = document.createElement('div'); item.className = 'entity-item';
      const label = document.createElement('div'); label.className = 'meta';
      const fw = (list.firmwares || []).find(f => f.id === r.firmwareId);
      const active = ota.channels.filter(c => c.release_id === r.id).map(c => c.channel);
      label.textContent = `${r.flavor} ${r.version} · ${releaseSha(fw)} · build ${r.build} · ${active.join(' / ') || '未推送'}`;
      item.appendChild(label);
      for (const channel of ['stable', 'beta']) {
        const button = document.createElement('button'); button.className = 'btn secondary small';
        button.textContent = channel === 'stable' ? '推送正式 OTA' : '推送内测 OTA';
        button.disabled = channel === 'stable' ? fw?.releaseStatus !== 'published' : !['published', 'beta'].includes(fw?.releaseStatus);
        if (button.disabled) button.title = channel === 'stable' ? '请先在固件页发布正式版' : '请先在固件页进入内测';
        button.onclick = () => setOtaChannel(r.flavor, channel, r.id);
        item.appendChild(button);
      }
      for (const channel of active) {
        const button = document.createElement('button'); button.className = 'btn danger small'; button.textContent = `撤回 ${channel}`;
        button.onclick = () => setOtaChannel(r.flavor, channel, null); item.appendChild(button);
      }
      box.appendChild(item);
    }
  } catch (err) { message.textContent = err.message; }
}
async function importOtaRelease() {
  const message = document.getElementById('ota-message');
  try {
    const file = document.getElementById('ota-file').files[0];
    if (!file || file.size > 8192) throw new Error('选择有效的 ota-release.json');
    const envelope = JSON.parse(await file.text());
    const res = await fetch('/api/admin/ota/releases', {
      method: 'POST', headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ firmwareId: document.getElementById('ota-firmware').value, envelope }),
    });
    const data = await res.json(); if (!res.ok) throw new Error(data.error);
    message.textContent = '签名与固件匹配，发布记录已保存。选择更新通道即可推送。';
    await loadOta();
    await loadList();
  } catch (err) { message.textContent = err.message; }
}
async function setOtaChannel(flavor, channel, releaseId) {
  if (!confirm(releaseId ? `向 ${flavor} 的 ${channel} 通道推送此版本？` : `撤回 ${flavor} 的 ${channel} 更新？`)) return;
  const res = await fetch(`/api/admin/ota/channels/${flavor}/${channel}`, {
    method: 'PUT', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ releaseId }),
  });
  const data = await res.json();
  document.getElementById('ota-message').textContent = res.ok ? '更新通道已保存' : data.error;
  await loadOta();
  await loadList();
}
