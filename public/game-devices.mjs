import { account } from './account-api.mjs';

// 只在片段中传递短码和本次请求编号，不写进访问日志或任意跳转参数。
const pair = /^#pair=(\d{6})\.([0-9a-f]{16})$/.exec(location.hash);
export const pairSuffix = pair ? pair[0] : '';
export const loginUrl = () => '/login' + (pair && location.hash === pairSuffix ? pairSuffix : '');

export function gameDevices(dialog, show) {
  const api = (path, data) => account('devices' + path, data);
  const text = (selector, value) => { dialog.querySelector(selector).textContent = value; };
  const message = '<p class="error" role="alert"></p>';
  const primary = label => message + '<button class="go" type="submit">' + label + '</button>';
  const link = label => '<button class="device-secondary" type="button">' + label + '</button>';
  const alive = node => dialog.open && node.isConnected;
  const secondary = action => { dialog.querySelector('.device-secondary').onclick = action; };

  function form(title, content, submit) {
    show(title, '<form data-game-device method="post">' + content + '</form>');
    const el = dialog.querySelector('form');
    el.onsubmit = async event => {
      event.preventDefault();
      event.stopPropagation();
      if (el.getAttribute('aria-busy') === 'true') return;
      const button = el.querySelector('[type=submit]');
      el.setAttribute('aria-busy', 'true');
      button.disabled = true;
      text('.error', '');
      try {
        await submit(el);
      } catch (err) {
        if (err.status === 401) return location.replace(loginUrl());
        if (alive(el)) text('.error', err.status ? err.message : '连接失败，请重试');
      } finally {
        el.removeAttribute('aria-busy');
        button.disabled = false;
      }
    };
  }

  async function list() {
    show('游戏设备', '<p class="note">正在读取…</p>');
    const loading = dialog.querySelector('.note');
    try {
      const { devices } = await api('');
      if (!alive(loading)) return;
      show('游戏设备', '<div class="device-list"></div><button class="go">绑定设备</button>');
      const container = dialog.querySelector('.device-list');
      if (!devices.length) container.textContent = '还没有绑定掌机';
      for (const d of devices) {
        const item = document.createElement('section');
        item.innerHTML = '<b></b><p></p><div><button>修改名称</button><button>解除绑定</button></div>';
        item.querySelector('b').textContent = d.name;
        item.querySelector('p').textContent = d.title + ' · 尾号 ' + d.suffix + ' · ' +
          new Date(d.createdAt).toLocaleDateString('zh-CN') + ' 绑定';
        item.querySelector('button').onclick = () => edit(d, false);
        item.querySelector('button:last-child').onclick = () => edit(d, true);
        container.append(item);
      }
      dialog.querySelector('.go').onclick = () => enter();
    } catch (err) {
      if (!alive(loading)) return;
      if (err.status === 401) return location.replace('/login');
      loading.textContent = '读取失败，请关闭后重试';
    }
  }

  function edit(d, remove) {
    const label = remove ? '解除绑定' : '修改名称';
    form(label, '<p class="note device-name"></p>' + (remove ?
      '<p class="note">解除后掌机需要重新绑定才能使用账号服务。本地游戏存档会保留。</p>' :
      '<label class="input-label">设备名称<span class="input-box"><input name="name" required maxlength="20"></span></label>') +
      primary(remove ? '确认解除' : '保存'), async el => {
      await api(remove ? '/unlink' : '/rename', { id: d.id, name: el.querySelector('input')?.value });
      if (alive(el)) list();
    });
    text('.device-name', d.name + ' · 尾号 ' + d.suffix);
    if (!remove) dialog.querySelector('input').value = d.name;
  }

  function enter(scanned) {
    form('绑定游戏设备', '<p class="note">在掌机上打开「设置 → 账号绑定」，在下方输入 6 位配对码。配对码 3 分钟内有效。</p>' +
      '<label class="input-label">配对码<span class="input-box"><input class="pair-code" name="code" ' +
      'autocomplete="one-time-code" inputmode="numeric" placeholder="000000" pattern="[0-9]{6}" maxlength="6" required></span></label>' +
      primary('下一步'), async el => {
      const code = el.elements.code.value;
      const request = { code, id: scanned && code === scanned[1] ? scanned[2] : undefined };
      const item = await api('/lookup', request);
      if (alive(el)) confirm(item, code);
    });
    const input = dialog.querySelector('.pair-code');
    if (scanned) {
      input.value = scanned[1];
      input.form.requestSubmit();
    } else input.focus();
  }

  function confirm(item, code) {
    form('确认绑定', '<p class="note">请核对掌机上的配对码和设备尾号，只绑定自己的设备。</p>' +
      '<div class="device-summary"><b></b><p></p><code></code></div>' + primary('确认绑定'), async el => {
      await api('/claim', { id: item.id, code, username: item.username });
      if (alive(el)) wait(item);
    });
    text('.device-summary b', item.title + ' · 尾号 ' + item.suffix);
    text('.device-summary p', '绑定到 @' + item.username);
    text('code', code.slice(0, 3) + ' ' + code.slice(3));
  }

  function wait(item) {
    show('请在掌机上确认', '<p class="note" role="status"></p>' + message + link('取消请求'));
    const note = dialog.querySelector('.note');
    const data = { id: item.id };
    const stopAt = Date.now() + 180000;
    note.textContent = '请在掌机上核对用户名 @' + item.username + '，再点「确认绑定」。';
    secondary(async () => {
      try {
        await api('/cancel', data);
        if (alive(note)) list();
      } catch { if (alive(note)) text('.error', '取消失败，请在掌机上取消'); }
    });
    const poll = async () => {
      if (!alive(note)) return;
      try {
        const result = await api('/result', data);
        if (!alive(note)) return;
        if (result.state !== 'claimed') {
          const bound = result.state === 'bound';
          show(bound ? '绑定成功' : '配对已取消或过期',
            '<button class="go">' + (bound ? '查看游戏设备' : '重新配对') + '</button>');
          dialog.querySelector('.go').onclick = bound ? list : () => enter();
          return;
        }
        text('.error', '');
      } catch (err) {
        if (!alive(note)) return;
        if (err.status === 401) return location.replace('/login');
        if (Date.now() >= stopAt) {
          show('暂时无法获取结果', '<p class="note">请重新联网后查看游戏设备，确认绑定结果。</p>' +
            '<button class="go">查看游戏设备</button>');
          dialog.querySelector('.go').onclick = list;
          return;
        }
        text('.error', '网络不稳定，正在重新查询…');
      }
      setTimeout(poll, 3000);
    };
    setTimeout(poll, 3000);
  }

  return { list, scan() {
    if (!pair) return;
    history.replaceState(null, '', '/account');
    enter(pair);
  } };
}
