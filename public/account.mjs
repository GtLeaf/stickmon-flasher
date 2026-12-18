/** 小屋账号页。表单不加载第三方脚本，用户填写的内容只通过 DOM 属性展示。 */
import { account, avatar, updateEntry } from './account-api.mjs';

import { battleTeam } from './battle-team.mjs';
import { gameDevices, pairSuffix, loginUrl } from './game-devices.mjs';

const main = document.querySelector('main');
const dialog = document.querySelector('dialog');
const devices = gameDevices(dialog, show);
const route = location.pathname.replace(/\/$/, '');
const usernameHint = '6–20 位字母、数字或下划线';
const names = ['嫩芽', '星球', '雪山', '篝火', '掌机'];
let profile;
const icons = {
  eye: '<path d="M2 12Q12 -3 22 12Q12 27 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  arrow: '<path d="M4 12h16m-7-7 7 7-7 7"/>',
  next: '<path d="m9 5 7 7-7 7"/>',
  edit: '<path d="m4 16 12-12q4-2 4 4L8 20H4zM14 6l4 4"/>',
  lock: '<rect x="5" y="9" width="14" height="12" rx="2"/><path d="M8 9V6a4 4 0 0 1 8 0v3m-4 5v2"/>',
  key: '<circle cx="16" cy="8" r="5"/><path d="m12 11-9 9h5v-3h3v-3l2-2"/>',
  phone: '<rect x="6" y="2" width="12" height="20" rx="2"/><path d="M11 18h2"/>',
  exit: '<path d="M11 4H4v16h7m-1-8h11m-5-5 5 5-5 5"/>',
};
function icon(name) {
  return `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
    stroke-linecap="round" stroke-linejoin="round">${icons[name]}</svg>`;
}

function field(name, title, hint, autocomplete = 'off') {
  const secret = autocomplete.endsWith('password');
  const rules = {
    username: `minlength="6" maxlength="20" pattern="[A-Za-z0-9_]{6,20}" title="${usernameHint}"`,
    nickname: 'maxlength="20"', confirmPassword: 'maxlength="128"', recoveryCode: 'maxlength="64"',
  };
  return `<label class="input-label">${title}
    <span class="input-box">
      <input name="${name}" type="${secret ? 'password' : 'text'}" autocomplete="${autocomplete}"
        autocapitalize="none" spellcheck="false" placeholder="${hint}" required ${rules[name] || 'minlength="8" maxlength="128"'}>
      ${secret ? `<button type="button" data-eye aria-label="显示${title}" aria-pressed="false">${icon('eye')}</button>` : ''}
    </span>
  </label>`;
}

const username = field('username', '用户名', usernameHint, 'username');
const currentPassword = field('currentPassword', '当前密码', '输入当前密码', 'current-password');
function newPasswords(title = '新密码') {
  return field('password', title, '至少 8 位', 'new-password') +
    field('confirmPassword', '确认密码', '再次输入' + title, 'new-password') +
    '<p class="mismatch" role="alert"></p>';
}
function submit(label) {
  return `<p class="error" role="alert"></p><button class="go" type="submit">${label}</button>`;
}
function authPage(register) {
  const title = register ? '创建账号' : '欢迎回来';
  document.title = (register ? '注册' : '登录') + ' · GtLeaf 的小屋';
  main.innerHTML = `<section class="auth">
    <div class="scene"></div>
    <div class="heading"><h1>${title}</h1><p>${register ? '加入 GtLeaf 的小屋' : '登录你的 GtLeaf 账号'}</p></div>
    <form method="post" data-action="${register ? 'register' : 'login'}">
      ${register ? username + newPasswords('密码') +
        '<p class="note">注册后请保存恢复码，用于找回密码。</p>' :
        field('username', '用户名', '输入用户名', 'username') +
        field('password', '密码', '输入密码', 'current-password') +
        '<button type="button" class="forgot" data-open="reset">忘记密码？</button>'}
      ${submit((register ? '创建账号' : '登录') + icon('arrow'))}
      <p class="switch">${register ? '已有账号？ <a href="/login">去登录</a>' : '还没有账号？ <a href="/register">注册账号</a>'}</p>
    </form>
  </section>`;
  if (pairSuffix) main.querySelector('.switch a').href += pairSuffix;
}

function row(action, symbol, title, info = '') {
  return `<button class="setting" data-open="${action}">${icon(symbol)}${title}<span>${info}</span>${icon('next')}</button>`;
}
function renderProfile() {
  const { user, sessions } = profile;
  updateEntry(user);
  document.title = '个人中心 · GtLeaf 的小屋';
  document.querySelector('#home').hidden = true;
  document.querySelector('.admin-actions').hidden = false;
  main.innerHTML = `<section class="profile">
    <div class="who">${avatar(user.avatar)}<div><h1></h1><p></p></div>
      <button data-open="profile">${icon('edit')}编辑资料</button>
    </div>
    ${profile.arena ? '<a class="arena-link" href="/battle">进入对战大厅 →</a>' : ''}
    <section class="battle-team">
      <h2>我的队伍<button type="button">刷新</button></h2>
      <div class="settings" aria-live="polite"><p>正在读取队伍…</p></div>
    </section>
    <h2>我的设备</h2>
    <div class="settings">${row('devices', 'phone', '游戏设备')}</div>
    <h2>账号与安全</h2>
    <div class="settings">
      ${row('password', 'lock', '修改密码')}
      ${row('recovery', 'key', '恢复码', '已设置')}
      ${row('sessions', 'phone', '登录管理', sessions.length + ' 处已登录')}
    </div>
    <button class="signout" data-open="logout">${icon('exit')}退出登录</button>
  </section>`;
  battleTeam(main.querySelector('.battle-team'), dialog, show);
  main.querySelector('h1').textContent = user.nickname;
  main.querySelector('.who p').textContent = '@' + user.username;
}

function show(title, content, fixed = false) {
  dialog.innerHTML = `<header><h2 id="dialog-title">${title}</h2>
    ${fixed ? '' : '<button class="close" aria-label="关闭" data-dismiss>×</button>'}</header>${content}`;
  dialog.oncancel = event => { if (fixed || dialog.querySelector('[aria-busy="true"]')) event.preventDefault(); };
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
}
dialog.onclose = () => dialog.replaceChildren();

function showCode(code, next) {
  show('保存恢复码', `<p class="note">恢复码只显示一次，忘记密码时需要用到。请妥善保存，不要发给别人。</p>
    <code></code><button class="copy">复制恢复码</button>
    <button class="go" id="saved">我已保存，${next === '/login' ? '去登录' : '进入小屋'}</button>`, true);
  dialog.querySelector('code').textContent = code;
  dialog.querySelector('.copy').onclick = async event => {
    const button = event.currentTarget;
    try {
      await navigator.clipboard.writeText(code);
      button.textContent = '已复制';
    } catch {
      button.textContent = '请选中恢复码手动复制';
    }
  };
  dialog.querySelector('#saved').onclick = () => {
    if (next) location.replace(next + pairSuffix);
    else dialog.close();
  };
}

// 个人中心可能一直开着，点开登录管理时再读取其他设备的最新状态。
async function loadSessions() {
  show('登录管理', '<p class="note" role="status">正在读取登录设备…</p>');
  const pending = dialog.querySelector('[role=status]');
  try {
    const latest = await account('me');
    if (!dialog.open || !pending.isConnected) return;
    if (!latest.user) return location.replace('/login');
    profile = latest;
    renderProfile();
    openPanel('sessions');
  } catch {
    if (pending.isConnected) pending.textContent = '加载失败，请关闭后重试';
  }
}

function openPanel(action) {
  const panel = (title, content, button) =>
    show(title, `<form method="post" data-action="${action}">${content}${submit(button)}</form>`);
  switch (action) {
    case 'profile':
      panel('编辑资料', `<fieldset><legend>选择头像</legend><div class="avatars">${names.map((name, i) =>
        `<label><input type="radio" name="avatar" aria-label="${name}" value="${i}" ${profile.user.avatar === i ? 'checked' : ''}>${avatar(i)}</label>`
      ).join('')}</div></fieldset>` + field('nickname', '昵称', '输入昵称', 'nickname'), '保存修改');
      dialog.querySelector('[name=nickname]').value = profile.user.nickname;
      break;
    case 'password':
      panel('修改密码', currentPassword + newPasswords() + '<p class="note">修改后，其他设备将退出登录。</p>', '保存新密码');
      break;
    case 'recovery':
      panel('恢复码', '<p class="note">重新生成后，原恢复码立即失效。</p>' + currentPassword, '生成新恢复码');
      break;
    case 'reset':
      panel('找回密码', username + field('recoveryCode', '恢复码', '输入已保存的恢复码') + newPasswords() +
        '<p class="note">重置后所有浏览器将退出登录，并生成新恢复码。</p>', '重置密码');
      dialog.querySelector('[name=username]').value = main.querySelector('[name=username]').value;
      break;
    case 'sessions':
      show('登录管理', profile.sessions.map((item, i) => `<form method="post" data-action="revoke" class="session">
        <div><strong></strong><p>${new Date(item.createdAt).toLocaleString('zh-CN')} 登录</p></div>
        ${item.current ? '<span>当前设备</span>' : `<button type="submit" name="index" value="${i}">退出</button>`}
        <p class="error" role="alert"></p></form>`).join('') + '<button class="go" data-dismiss>完成</button>');
      dialog.querySelectorAll('strong').forEach((el, i) => { el.textContent = profile.sessions[i].device; });
      break;
    case 'logout':
      panel('退出登录', '<p class="note">仅退出当前设备，仍可试玩和刷机。</p>', '确认退出');
      break;
  }
}

document.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button || dialog.querySelector('[aria-busy="true"]')) return;
  if (button.hasAttribute('data-dismiss')) dialog.close();
  if (button.dataset.open === 'devices') return devices.list();
  if (button.dataset.open === 'sessions') return loadSessions();
  if (button.dataset.open) openPanel(button.dataset.open);
  if (button.hasAttribute('data-eye')) {
    const input = button.previousElementSibling;
    input.type = input.type === 'password' ? 'text' : 'password';
    button.setAttribute('aria-pressed', input.type === 'text');
  }
});

function checkConfirmation(form) {
  const confirm = form.elements.confirmPassword;
  if (!confirm) return true;
  const mismatch = confirm.value !== form.elements.password.value;
  confirm.setAttribute('aria-invalid', mismatch);
  form.querySelector('.mismatch').textContent = mismatch ? '两次输入的密码不一致' : '';
  return !mismatch;
}
document.addEventListener('input', ({ target }) => {
  const form = target.form;
  if (!form) return;
  form.querySelector('.error').textContent = '';
  // 第二遍还没输入完时不急着报错。已提示的错误随输入更新。
  const confirm = form.elements.confirmPassword;
  if (confirm?.getAttribute('aria-invalid') === 'true') checkConfirmation(form);
});
document.addEventListener('focusout', ({ target }) => {
  if (target.name === 'confirmPassword' && target.value) checkConfirmation(target.form);
});
document.addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.target;
  if (document.querySelector('form[aria-busy="true"]')) return;
  if (!checkConfirmation(form)) return form.elements.confirmPassword.focus();
  const action = form.dataset.action;
  const data = Object.fromEntries(new FormData(form));
  if (action === 'profile') data.avatar = Number(data.avatar);
  if (action === 'revoke') data.id = profile.sessions[event.submitter.value].id;
  form.setAttribute('aria-busy', 'true');
  const button = form.querySelector('[type=submit]');
  button.disabled = true;
  try {
    const result = await account(action, data);
    form.reset();
    if (result.recoveryCode) return showCode(result.recoveryCode, { register: '/account', reset: '/login' }[action]);
    if (action === 'login') {
      const invite = new URLSearchParams(location.search).get('challenge');
      if (!pairSuffix && /^[a-zA-Z0-9_]{6,20}$/.test(invite || '')) return location.replace('/battle#friend/'+invite);
      return location.replace('/account' + pairSuffix);
    }
    if (action === 'logout') return location.replace('/');
    profile = await account('me');
    if (!profile.user) return location.replace('/login');
    renderProfile();
    if (action === 'revoke') openPanel('sessions');
    else if (action === 'password') show('密码已修改', '<p class="note">其他浏览器已退出登录。</p><button class="go" data-dismiss>完成</button>');
    else dialog.close();
  } catch (err) {
    if (err.status === 401 && route === '/account') return location.replace('/login');
    form.querySelector('.error').textContent = err.status ? err.message : '网络连接失败，请重试';
  } finally {
    button.disabled = false;
    form.removeAttribute('aria-busy');
  }
});

async function start() {
  if (route !== '/account') return authPage(route === '/register');
  try {
    profile = await account('me');
    if (!profile.user) return location.replace(loginUrl());
    renderProfile();
    devices.scan();
  } catch {
    main.innerHTML = '<p class="loading">账号加载失败，<a href="/account">重新加载</a></p>';
  }
}
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
start();
