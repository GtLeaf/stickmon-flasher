'use strict';
(() => {
  const root = document.getElementById('battle-settings'),
    status = document.getElementById('battle-status');
  const names = { hall: '对战大厅', ranked: '排位对战', friend: '好友切磋' };
  const modes = { off: '关闭', gray: '灰度开放', all: '全量开放' };
  async function call(path = '', data) {
    const response = await fetch('/api/admin/battle' + path, {
      method: !data ? 'GET' : path === '/season' ? 'POST' : 'PUT',
      cache: 'no-store',
      headers: { 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    const result = await response.json();
    if (!response.ok) throw Error(result.error || '操作失败');
    return result;
  }
  function panel(title, body, path, values, replace) {
    const item = document.createElement('details');
    item.innerHTML = `<summary>${title}</summary><form>${body}<button class="btn">保存</button><p role="status"></p></form>`;
    const form = item.querySelector('form'),
      msg = form.lastElementChild;
    form.onsubmit = async (e) => {
      e.preventDefault();
      const button = form.querySelector(':scope > button.btn');
      button.disabled = true;
      try {
        const result = await call(path, values(form));
        const next = replace(result);
        item.replaceWith(next);
        next.open = true;
        next.querySelector('[role=status]').textContent = '已保存';
      } catch (error) {
        msg.textContent = error.message;
      } finally {
        button.disabled = false;
      }
    };
    return item;
  }
  function feature({ name, mode, members, version }) {
    const item = panel(
      names[name] + '　' + modes[mode] + ' · ' + members.length + ' 人',
      `<div class="field"><label>开放范围</label><select name="mode">${Object.entries(modes)
        .map(([k, text]) => `<option value="${k}" ${k === mode ? 'selected' : ''}>${text}</option>`)
        .join('')}</select></div>
        <div class="field"><label>灰度名单</label><input type="search" placeholder="搜索用户名或昵称"></div>
        <ul></ul><div class="field"><label>批量添加</label><textarea name="batch" placeholder="每行一个用户名，保存后生效"></textarea></div>`,
      '/' + name,
      (form) => ({
        mode: form.elements.mode.value,
        version,
        members: [
          ...members.map((m) => m.username),
          ...form.elements.batch.value.split(/[\s,，]+/).filter(Boolean),
        ],
      }),
      (result) => feature(result.features.find((f) => f.name === name)),
    );
    const search = item.querySelector('input'),
      list = item.querySelector('ul');
    function draw() {
      list.replaceChildren();
      for (const user of members) {
        const text = user.nickname + ' @' + user.username;
        if (!text.toLowerCase().includes(search.value.toLowerCase())) continue;
        const li = document.createElement('li'),
          image = new Image(),
          button = document.createElement('button');
        image.src = '/assets/cabin/avatar-' + user.avatar + '.png';
        image.alt = '';
        button.type = 'button';
        button.textContent = '移除';
        button.className = 'btn secondary small';
        button.onclick = () => {
          members = members.filter((m) => m !== user);
          draw();
        };
        li.append(image, text, button);
        list.append(li);
      }
    }
    search.oninput = draw;
    draw();
    return item;
  }
  const local = (ms) =>
    ms ? new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '';
  function season(s) {
    const item = panel(
      '赛季　' + (!s ? '未开启' : s.ends <= Date.now() ? '已结束' : s.starts > Date.now() ? '待开始' : '进行中'),
      `<div class="field"><label>启用赛季</label><select name="enabled"><option value="off">关闭</option><option value="on">开启</option></select></div>
       <p class="hint">仅显示赛季名称和剩余天数并标记对战，不清空积分，不发放奖励。时间按本机时区填写。</p>
       <div class="field"><label>名称</label><input name="title" maxlength="24"></div>
       <div class="field"><label>开始</label><input type="datetime-local" name="starts"></div>
       <div class="field"><label>结束</label><input type="datetime-local" name="ends"></div>`,
      '/season',
      (form) => ({
        enabled: form.elements.enabled.value === 'on',
        name: form.elements.title.value,
        starts: new Date(form.elements.starts.value).getTime(),
        ends: new Date(form.elements.ends.value).getTime(),
      }),
      (result) => season(result.season),
    );
    const fields = item.querySelector('form').elements;
    fields.enabled.value = s ? 'on' : 'off';
    fields.title.value = s?.name || '';
    fields.starts.value = local(s?.starts);
    fields.ends.value = local(s?.ends);
    return item;
  }
  window.loadBattleAdmin = async () => {
    status.textContent = '正在加载…';
    root.replaceChildren();
    try {
      const data = await call();
      root.replaceChildren(...data.features.map(feature), season(data.season));
      status.textContent = '';
    } catch (error) {
      status.textContent = error.message;
    }
  };
})();
