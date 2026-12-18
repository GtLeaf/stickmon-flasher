/** 主站玩家账号的同源接口。账号信息只驻留在当前页面。 */
export async function account(action, data) {
  const response = await fetch('/api/account/' + action, {
    cache: 'no-store',
    ...(data ? {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
      body: JSON.stringify(data),
    } : {}),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
  return result;
}

export function avatar(index) {
  const src = import.meta.avatars?.[index] || '/assets/cabin/avatar-' + index + '.png';
  return '<img class="player-avatar" data-avatar="' + index + '" src="' + src + '" alt="">';
}

export function updateEntry(user) {
  const entry = document.querySelector('.account-entry');
  const arena = document.querySelector('.arena-entry');
  if (arena) arena.hidden = !user?.arena;
  entry.href = user ? '/account' : '/login';
  entry.setAttribute('aria-label', user ? '个人中心' : '登录');
  entry.innerHTML = user ? avatar(user.avatar) : '登录';
}
