import { account } from './account-api.mjs';
const brand = `<a class="brand" href="/">
      <svg width="29" height="29" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M10 2h4v3h3v3h3v3h3v3h-3v8h-6v-7h-4v7H4v-8H1v-3h3V8h3V5h3z"/><path d="M17 2h4v6h-2V6h-2z" fill="#ff9750"/></svg>
      GTLEAF'S CABIN
    </a>`;
const icons = {
  back: 'M15 5l-7 7 7 7',
  go: 'M9 5l7 7-7 7',
  cup: 'M7 3h10v5c0 5-3 7-5 7s-5-2-5-7zM7 5H3v2q0 5 5 5M17 5h4v2q0 5-5 5M12 15v5M7 21h10',
  clock: 'M12 8v4l3 2M4 5v5h5M4 10a8.5 8.5 0 1 1 1 7',
  sword:
    'M3 3l4 1 12 12-3 3L4 7zM14 20l6-6M18 18l3 3M14 7l3-3 4-1-1 4-3 3M4 14l6 6M8 17l-5 5M8 12l-3 3M12 16l-3 3',
  people: 'M15 21v-2c0-6-13-6-13 0v2M8.5 11a4 4 0 1 0 0-8 4 4 0 1 0 0 8M16 4q6 3 0 7m2 4q4 1 4 5',
  film: 'M2 5h20v15H2zM6 5v15M18 5v15M2 10h4m12 0h4M2 15h4m12 0h4',
  crown: 'M3 7l5 4 4-7 4 7 5-4-2 10H5zM6 20h12',
  ok: 'M5 12l4 4L19 6',
  swap: 'M3 8h18l-5-5M21 16H3l5 5',
  share:
    'M8 11l8-5M8 13l8 5M5 15a3 3 0 1 1 0-6 3 3 0 1 1 0 6M19 8a3 3 0 1 1 0-6 3 3 0 1 1 0 6M19 22a3 3 0 1 1 0-6 3 3 0 1 1 0 6',
  tune: 'M4 6h4m4 0h8M4 18h10m4 0h2M4 12h12m4 0h1M8 4v4m8 8v4m0-10v4',
  copy: 'M4 15V4h11M9 9h11v12H9z',
  play: 'M7 4l13 8-13 8z',
  pause: 'M6 4h4v16H6zM15 4h4v16h-4z',
  plus: 'M12 4v16M4 12h16',
  link: 'M10 14l4-4M9 6l2-2a6 6 0 0 1 9 9l-2 2M6 9l-2 2a6 6 0 0 0 9 9l2-2',
  search: 'M17 17l4 4M10 18a8 8 0 1 1 0-16 8 8 0 0 1 0 16',
};
const ic = (n, s = 19) =>
  `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="${['play', 'pause'].includes(n) ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${icons[n]}"/></svg>`;
const badge = `<svg width="37" height="37" viewBox="0 0 32 32" shape-rendering="crispEdges"><path fill="#9f5e1b" d="M1 7h7V5h5V2h6v3h5v2h7v7h-3v5h-4v5h-4v3h-8v-3H8v-5H4v-5H1z"/><path fill="#ffd04a" d="M1 5h6v3h3V5h4V2h4v3h4v3h3V5h6v6h-4v3h-4v4h-3v4h-2v3h-4v-3h-2v-4H9v-4H5v-3H1z"/><path fill="#ffe994" d="M2 6h4v3h5v2H5V9H2zm28 0h-4v3h-5v2h6V9h3z"/><path fill="#ab6227" d="M14 7h4v3h4v5h-3v4h-6v-4h-3v-5h4z"/><path fill="#fff5bc" d="M15 7h2v3h4v2h-2v4h-2v3h-2v-3h-2v-4h-2v-2h4z"/><path fill="#ffad29" d="M3 14h4v3h3v3H6v-2H3zm26 0h-4v3h-3v3h4v-2h3zM13 28h6v2h-6z"/></svg>`;
const medal = (i) =>
  `<div class="medal"><svg width="24" height="26" viewBox="0 0 24 26" shape-rendering="crispEdges"><path d="M5 11h14v15l-7-4-7 4" fill="${['#b7762a', '#6d7791', '#935546'][i - 1]}"/><path d="M5 1h14v2h3v3h2v10h-3v3h-3v2H6v-2H3v-3H0V6h2V3h3z" fill="${['#ffd159', '#ced5e3', '#eaa379'][i - 1]}"/></svg><span style="top:-2px">${i}</span></div>`;

const app = document.querySelector('#app');
const esc = (v) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const art = (m, size = 44, cls = '') =>
  `<img alt="" class="${cls}" width="${size}" src="/assets/team-icons/${cls === 'fighter' ? 'back/' : ''}${m.species}.png">`;
const av = (p) => `<span class="av"><img width="32" alt="" src="/assets/cabin/avatar-${p.avatar}.png"></span>`;
const who = (p, sub = '') =>
  `<div class="who">${av(p)}<div><b>${esc(p.nickname)}</b>${sub ? '<small>' + sub + '</small>' : ''}</div></div>`;
const link = (hash, text) => `<a class="link" href="#${hash}">${text} ${ic('go', 14)}</a>`;
const sub = (text, back = 'home', right = '') =>
  `<div class="subbar"><a href="#${back}" aria-label="返回">${ic('back', 23)}</a><h2>${text}</h2>${right}</div>`;
const head = (icon, text, end = '') =>
  `<div class="head between"><div class="row"><span class="y">${ic(icon)}</span><b>${text}</b></div>${end}</div>`;
const empty = (text) => `<p class="empty">${text}</p>`;
const signed = (n) => (n > 0 ? '+' + n : String(n));
const change = (n) => (n ? `<span class="${n > 0 ? 'g' : 'red'}">${n > 0 ? '↑' : '↓'}${Math.abs(n)}</span>` : '–');
const timeAgo = (t) => {
  const min = Math.floor((Date.now() - t) / 60000);
  return min < 1
    ? '刚刚'
    : min < 60
      ? min + ' 分钟前'
      : min < 1440
        ? Math.floor(min / 60) + ' 小时前'
        : Math.floor(min / 1440) + ' 天前';
};
let state,
  picks = [],
  username = '',
  pending,
  current,
  busy = false,
  sequence = 0,
  revision;
let frame = 0,
  timer,
  speed = 1,
  playing = true,
  historyMode = '进攻';
const route = () => location.hash.slice(1).split('/')[0] || 'home';
function notify(text) {
  document.querySelector('.toast')?.remove();
  const t = document.createElement('div');
  t.className = 'toast';
  t.role = 'status';
  t.textContent = text;
  document.body.append(t);
  setTimeout(() => t.remove(), 3000);
}

function rows(list, compact = false) {
  if (!list.length) return empty('暂无对战记录');
  return (
    '<div class="feedlist">' +
    list
      .map((m, i) => {
        const title = m.crown ? '榜首易主' : m.mode === 'friend' ? '好友切磋' : m.turns + ' 回合';
        const label = (side) => (m.outcome === 3 ? '平局' : m.outcome === side + 1 ? '胜利' : '落败');
        return `<button class="feedrow ${compact && i >= 3 ? 'desktop' : ''}" data-watch="${m.id}" ${m.replay ? '' : 'disabled'}>
      ${who(m.sides[0], `<span class="${m.outcome === 1 ? 'g' : 'dim'}">${label(0)} ${m.mode === 'ranked' ? signed(m.delta) : ''}</span>`)}
      <i class="vs">VS</i>${who(m.sides[1], m.replay ? timeAgo(m.created) : '录像已过期')}
      <span class="tag ${m.crown ? 'gold' : 'mint'}">${title}</span><small>${label(1)}</small>
      <span class="play">${m.replay ? ic('play', 13) : '–'}</span></button>`;
      })
      .join('') +
    '</div>'
  );
}
function ranks() {
  const line = (
    p,
    mine = false,
  ) => `<div class="rankrow ${mine ? 'self' : ''}"><div class="num">${!mine && p.rank <= 3 ? medal(p.rank) : p.rank || '–'}</div>
    ${who(p)}<strong>${p.points}</strong>${change(p.change)}</div>`;
  const top = state.highlights[0];
  return `<aside class="card">${head('cup', '排行榜 · 前十', link('crowns', '榜首回放'))}<div class="ranks">
    ${top ? `<div class="ranktip">${ic('crown', 17)}<b>${esc(top.leader || '新玩家')}</b>登上榜首<button data-watch="${top.id}">${ic('play', 12)}回放</button></div>` : ''}
    ${state.board.map((p) => line(p)).join('') || empty('等待第一场排位对战')}</div>${line(state.self, true)}</aside>`;
}
function home() {
  const { self, team, season, ranked, friend } = state;
  return `<header class="bar between">${brand}<nav class="nav"><a href="#rules" class="desktop">对战规则</a>
    <a href="/account" class="row">${av(self)}<b>${esc(self.nickname)}</b></a></nav></header>
    <div class="between title"><div class="row"><h1>对战大厅</h1>${season ? `<span class="label season">${esc(season.name)} · 剩 ${Math.ceil((season.ends - Date.now()) / 86400000)} 天</span>` : ''}</div>
    ${link('history', ic('clock', 17) + ' 我的战绩')}</div>
    <div class="${ranked ? 'grid' : 'single'}"><section><div class="card"><div class="heroart">
    <div class="row myrank">${badge} ${ranked ? '对战积分' : '我的队伍'}</div>
    ${ranked ? `<div class="points">${self.points} <span>分</span></div><div class="place">${self.rank ? '第 ' + self.rank + ' 名' : '暂未上榜'}</div>` : ''}
    <a class="manage" href="/account">管理队伍 ${ic('go', 14)}</a>
    <div class="party">${team ? team.members.map((m) => `<span class="poke">${art(m)}</span>`).join('') : '请在掌机的「电脑」中登记 4 只精灵'}</div></div>
    <div class="actions">${ranked ? `<button class="btn" data-action="ranked" ${team && state.remaining ? '' : 'disabled'}>${ic('sword')}排位对战 <em>${state.remaining} / ${state.daily}</em></button>` : ''}
    ${friend ? `<a class="alt" href="#friend">${ic('people')}好友切磋</a>` : ''}${!ranked && !friend ? '对战模式暂未开放' : ''}</div></div>
    ${ranked ? `<div class="feed card">${head('film', '最新对战', link('records', '全部录像'))}${rows(state.feed.slice(0, 5), true)}</div>` : ''}
    </section>${ranked ? ranks() : ''}</div><div class="foot"><a href="#rules">对战规则</a><a href="/">返回小屋</a></div>`;
}
function picker() {
  const members = state.team.members;
  const seat = (i) =>
    `<div class="row">${picks[i] != null ? art(members[picks[i]], 45) : '?'}<div><p>${i ? '替补' : '首发'}</p><b>${esc(members[picks[i]]?.name || '待选择')}</b></div></div>`;
  return `${sub('选择出战精灵', username ? 'friend' : 'home')}<div class="between"><h3>${username ? '挑战 ' + esc(username) : '排位对战'} · Lv.50</h3><b class="y">${picks.length} / 2</b></div>
    <p class="caption">先选首发，再选替补。确认后锁定阵容。</p><div class="pick">
    ${members
      .map(
        (
          m,
          i,
        ) => `<button class="member ${picks.includes(i) ? 'active' : ''}" data-pick="${i}" aria-pressed="${picks.includes(i)}">
      ${picks.includes(i) ? `<span class="slot">${picks[0] === i ? '首发' : '替补'}</span>` : ''}
      <span class="check">${picks.includes(i) ? ic('ok', 15) : ''}</span>${art(m)}<b>${esc(m.name)}</b>
      <span class="types">${m.types.map((t) => `<span class="type label">${esc(t)}</span>`).join('')}</span></button>`,
      )
      .join('')}</div>
    <div class="lineup card block">${seat(0)}<button data-action="swap" aria-label="交换顺序" ${picks.length === 2 ? '' : 'disabled'}>${ic('swap')}</button>${seat(1)}</div>
    <button class="btn" data-action="submit" ${picks.length === 2 ? '' : 'disabled'}>${username ? '确认切磋' : '确认并匹配'}</button>
    <p class="tip">防守方从登记的 4 只中随机派出 2 只</p>`;
}
function friendPage(invite = '') {
  const url = location.origin + '/battle#friend/' + state.self.username;
  return `${sub('好友切磋')}<h3>挑战好友</h3><p class="caption mb">不影响积分，不消耗排位次数。</p>
    <form class="card block fields" id="challenge"><input class="field" required placeholder="输入好友用户名" aria-label="好友用户名" pattern="[A-Za-z0-9_]{6,20}" value="${esc(invite)}">
    <button class="btn" ${state.team ? '' : 'disabled'}>选择出战精灵</button></form>
    ${
      state.team
        ? `<h3 class="section">邀请别人挑战我</h3><div class="card block fields">${who(state.self, '系统会随机派出两只精灵防守')}
    <input class="field" id="invite" readonly value="${esc(url)}"><button class="alt" data-action="copy">${ic('copy')}复制邀请链接</button></div>`
        : empty('请先在掌机上登记队伍')
    }
    <p class="tip">切磋录像仅双方可见，保留 3 天。</p>`;
}

const actor = (m) =>
  `<div class="actor">${m ? art(m) : '<div class="mystery">?</div>'}<b>${esc(m?.name || '尚未登场')}</b></div>`;
const versus = (m) =>
  `<div class="between battlewho">${who(m.sides[0], '进攻方')}<i class="vs">VS</i>${who(m.sides[1], '防守方')}</div>`;
function matchup() {
  const {
    match: m,
    replay: { team },
  } = current;
  return `${sub(m.mode === 'ranked' ? '匹配成功' : '好友切磋')}<div class="card showcase">${who(m.sides[1])}
    <div class="duo">${actor(team[2])}${actor(null)}</div><div class="bigvs">VS</div>
    <div class="duo">${actor(team[0])}${actor(team[1])}</div><div class="mt">${who(m.sides[0])}</div></div>
    <p class="caption center mt mb">对方的替补将在登场时揭晓</p>
    <a class="btn" href="#play/${m.id}">${ic('play', 16)}观看对战</a><p class="tip">Lv.50 · 随机出招</p>`;
}

// 每一步直接读取录像中的 HP 和状态，回放不依赖当前规则或当前队伍。
function frames({ events, moves, team }) {
  const active = [0, 2];
  return events.map(([turn, kind, side, slot, move, flags, damage, h0, h1, s0, s1]) => {
    active[side] = side * 2 + slot;
    const name = team[active[side]].name;
    const effect =
      flags & 1 ? '，未命中' : flags & 2 ? '，未生效' : flags & 4 ? '，蓄力中' : flags & 8 ? '，击中要害' : '';
    const text =
      kind === 0 ? name + '使用了' + moves[move] + effect : kind === 2 ? name + '的回合结束效果' : name + '登场';
    return { turn, text, damage, side, active: [...active], hp: [h0, h1], status: [s0, s1] };
  });
}
const clock = (n) => String(Math.floor(n / 60)).padStart(2, '0') + ':' + String(n % 60).padStart(2, '0');
function battle() {
  const { match: m } = current;
  return `${sub('对战回放', 'home', link('result/' + m.id, '跳过'))}${versus(m)}
    <div class="card"><div class="fight" id="field"></div><div class="speech" id="speech"></div>
    <div class="controls"><input aria-label="播放进度" type="range" min="0" max="${current.frames.length - 1}" id="seek">
    <div class="between"><div class="row"><button data-action="pause" aria-label="播放或暂停"></button><small id="clock"></small></div>
    <div class="row">${[1, 2, 4].map((n) => `<button data-speed="${n}">${n}×</button>`).join('')}</div></div></div></div>
    <div class="between section"><b>回合记录</b><span class="dim">最近 2 条</span></div><div id="events" class="card stack"></div>`;
}
function paint() {
  clearTimeout(timer);
  const {
    frames: list,
    replay: { team },
    match: m,
  } = current;
  const step = list[frame];
  const [a, b] = step.active.map((i) => team[i]);
  function hp(p, side) {
    const percent = (100 * step.hp[side]) / p.hp;
    const status = ['', '中毒', '剧毒', '麻痹', '睡眠', '灼伤', '冰冻'][step.status[side]];
    return `<div class="hp ${side ? '' : 'selfhp'}"><div class="between"><b>${esc(p.name)}</b><small>${status || 'Lv.50'}</small></div>
      <div class="health"><i style="width:${percent}%;background:${percent < 50 ? '#ffd04a' : '#77d79d'}"></i></div>
      <div class="between"><small>${side ? '防守方' : '进攻方'}</small><small>${step.hp[side]} / ${p.hp}</small></div></div>`;
  }
  const damage = (e) => (e.damage ? `<span class="y">−${e.damage} HP</span>` : '');
  const el = (id) => document.getElementById(id);
  el('field').innerHTML = `<div class="enemy">${art(b)}</div>${hp(b, 1)}${art(a, 170, 'fighter')}${hp(a, 0)}`;
  el('speech').innerHTML =
    `<div class="between"><b>${esc(step.text)}</b>${damage(step)}</div><small>第 ${step.turn} 回合 · 随机出招</small>`;
  el('seek').value = frame;
  el('clock').textContent = clock(frame * 2) + ' / ' + clock(list.length * 2);
  app.querySelector('[data-action=pause]').innerHTML = ic(playing ? 'pause' : 'play', 16);
  app.querySelectorAll('[data-speed]').forEach((b) => b.classList.toggle('y', Number(b.dataset.speed) === speed));
  el('events').innerHTML = list
    .slice(Math.max(0, frame - 1), frame + 1)
    .reverse()
    .map((e) => `<div class="between history"><b>${esc(e.text)}</b>${damage(e)}</div>`)
    .join('');
  if (playing)
    timer = setTimeout(() => {
      if (frame + 1 >= list.length) location.replace('#result/' + m.id);
      else {
        frame++;
        paint();
      }
    }, 2000 / speed);
}
function result() {
  const {
    match: m,
    replay: { team },
  } = current;
  const own = m.side >= 0,
    draw = m.outcome === 3,
    won = m.outcome === m.side + 1;
  const title = draw ? '平局' : own ? (won ? '胜利' : '落败') : m.outcome === 1 ? '进攻方胜利' : '防守方胜利';
  const side = draw ? 0 : m.outcome - 1;
  const delta = m.side === 1 ? -m.delta : m.delta;
  return `${sub('对战结果')}<div class="card"><div class="result"><div class="y">${ic('crown', 32)}</div><h1>${title}</h1>
    <div class="duo">${team
      .slice(side * 2, side * 2 + 2)
      .filter(Boolean)
      .map(actor)
      .join('')}</div></div>
    <div class="resultbody">${versus(m)}
    ${
      m.mode === 'friend'
        ? '<p class="mt">好友切磋 · 不计积分</p>'
        : `<small>${own ? '我的积分' : '进攻方积分'}变化</small>
    <div class="gain">${m.points ?? ''} <span class="${delta < 0 ? 'red' : 'g'}">${signed(delta)}</span></div>`
    }
    <div class="trip"><div><small>${m.rank ? '当时排名' : '模式'}</small><b>${m.rank ? m.rank + ' ' + change(m.movement) : m.mode === 'friend' ? '切磋' : '排位'}</b></div>
    <div><small>回合</small><b>${m.turns}</b></div><div><small>录像时长</small><b>${clock(current.frames.length * 2)}</b></div></div></div></div>
    <div class="row2 mt"><a class="alt" href="#play/${m.id}">${ic('play', 15)}再看一次</a><a class="btn" href="#home">返回大厅</a></div>`;
}
function historyPage(matches) {
  const { self } = state;
  const tabs = [...(state.ranked ? ['进攻', '防守'] : []), ...(state.friend ? ['切磋'] : [])];
  if (!tabs.includes(historyMode)) historyMode = tabs[0];
  const selected = matches.filter((m) =>
    m.mode === 'friend' ? historyMode === '切磋' : m.side === (historyMode === '进攻' ? 0 : 1),
  );
  return `${sub('我的战绩')}${state.ranked ? `<div class="card block mb">排位 · ${self.wins} 胜 ${self.losses} 负 ${self.draws} 平　最高排名 ${self.best ?? '–'}</div>` : ''}
    <div class="switch mb">${tabs.map((t) => `<button data-tab="${t}" class="${historyMode === t ? 'on gold' : ''}">${t}</button>`).join('')}</div>
    <div class="card">${rows(selected)}</div><p class="tip">保留最近 100 场，左侧为进攻方。</p>`;
}
function rules() {
  return (
    sub('对战规则') +
    `<div class="card block rules"><h3>四选二 · Lv.50</h3>
  <p>在掌机的「电脑」登记 4 只精灵。进攻方自选首发和替补，防守方随机派出两只。双方自动出招，倒下后由替补接力，100 回合未分胜负按平局处理。</p>
  ${
    state.ranked
      ? `<p>初始积分 1000 分，优先匹配分差 200 以内的对手。排位按双方实力和结果调整积分，每天可主动挑战 ${state.daily} 次，北京时间零点刷新。</p>
  <p>排位录像在大厅保留 7 天，最近 20 场榜首易主录像单独保留。</p>`
      : ''
  }
  ${state.friend ? '<p>好友切磋不计积分，录像仅双方可见，保存 3 天。</p>' : ''}</div>`
  );
}

function loadMatch(data) {
  current = { ...data, frames: frames(data.replay) };
}
const narrow = (html) => `<div class="narrow">${html}</div>`;
function failure(error) {
  const invite = location.hash.split('/')[1];
  const next = route() === 'friend' && /^[A-Za-z0-9_]{6,20}$/.test(invite || '') ? '?challenge=' + invite : '';
  const login = error.status === 401;
  app.innerHTML = narrow(
    empty(
      esc(error.message || '连接失败') +
        `<a class="btn" href="${login ? '/login' + next : '/'}">${login ? '登录' : '返回小屋'}</a>`,
    ),
  );
}
async function render(refresh = false) {
  const id = ++sequence;
  const page = route(),
    arg = location.hash.split('/')[1];
  clearTimeout(timer);
  try {
    if (!state || page === 'home' || page === 'records' || page === 'crowns') {
      const next = await account('battle' + (refresh && state ? '?since=' + state.version : ''));
      if (id !== sequence || next.unchanged) return;
      state = next;
    }
    let html;
    if (page === 'pick' && state.team && revision === state.team.revision) html = picker();
    else if (page === 'friend' && state.friend) html = friendPage(arg);
    else if (page === 'history') html = historyPage((await account('battle/history')).matches);
    else if (page === 'rules') html = rules();
    else if ((page === 'records' || page === 'crowns') && state.ranked) {
      html =
        sub(page === 'crowns' ? '榜首回放' : '最新录像') +
        '<div class="card">' +
        rows(page === 'crowns' ? state.highlights : state.feed) +
        '</div>';
    } else if (['match', 'play', 'result'].includes(page) && /^\d+$/.test(arg)) {
      if (page === 'match' && current?.match.id !== Number(arg)) {
        location.replace('#play/' + arg);
        return;
      }
      if (current?.match.id !== Number(arg)) {
        const data = await account('battle/replay/' + arg);
        if (id !== sequence) return;
        loadMatch(data);
      }
      frame = 0;
      playing = true;
      html = page === 'play' ? battle() : page === 'match' ? matchup() : result();
    } else if (page !== 'home') {
      location.replace('#home');
      return;
    }
    if (id !== sequence) return;
    if (page === 'home' && refresh && app.querySelector('.grid')) {
      // 后台轮询只更新发生变化的局部，保留滚动位置和焦点。
      const temp = document.createElement('template');
      temp.innerHTML = home();
      if (!temp.content.querySelector('.grid')) app.innerHTML = home();
      else
        for (const selector of ['.title', '.grid section > .card:first-child', '.feed', 'aside']) {
          const before = app.querySelector(selector),
            after = temp.content.querySelector(selector);
          if (!before.isEqualNode(after)) before.replaceWith(after);
        }
    } else app.innerHTML = page === 'home' ? home() : narrow(html);
    if (page === 'play') paint();
    if (!refresh) scrollTo(0, 0);
  } catch (error) {
    if (id === sequence && (!refresh || [401, 403].includes(error.status))) {
      if ([401, 403].includes(error.status)) {
        state = null;
        current = null;
      }
      failure(error);
    }
  }
}
function selectTeam(friend = '') {
  username = friend;
  revision = state.team.revision;
  picks = [];
  pending = null;
  location.hash = 'pick';
}
app.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (busy) return;
  const value = e.target.querySelector('input').value.trim();
  const id = sequence;
  busy = true;
  try {
    await account('battle/friend?username=' + encodeURIComponent(value));
    if (id === sequence) selectTeam(value);
  } catch (error) {
    notify(error.message);
  } finally {
    busy = false;
  }
});
async function submit(button) {
  const id = sequence;
  busy = true;
  button.disabled = true;
  pending ??= {
    key: crypto.randomUUID(),
    mode: username ? 'friend' : 'ranked',
    username,
    revision,
    picks: [...picks],
  };
  try {
    const data = await account('battle/match', pending);
    if (id !== sequence) return;
    loadMatch(data);
    pending = null;
    revision = null;
    location.replace('#match/' + current.match.id);
  } catch (error) {
    if (id !== sequence) return;
    if (error.status === 401 || error.status === 403) failure(error);
    else {
      button.disabled = false;
      notify(error.message || '请求失败，请重试');
      if (error.status === 409) location.replace('#home');
    }
  } finally {
    busy = false;
  }
}
app.addEventListener('click', async (e) => {
  const button = e.target.closest('button');
  if (!button || busy) return;
  const { action, pick, watch, speed: rate, tab } = button.dataset;
  if (action === 'ranked' && state?.team) selectTeam();
  if (pick != null || action === 'swap') {
    const i = Number(pick);
    if (action === 'swap') picks.reverse();
    else if (picks.includes(i)) picks = picks.filter((v) => v !== i);
    else if (picks.length === 2) picks[1] = i;
    else picks.push(i);
    pending = null;
    app.innerHTML = narrow(picker());
  }
  if (action === 'submit') await submit(button);
  if (watch) {
    current = null;
    location.hash = 'play/' + watch;
  }
  if (action === 'pause') {
    playing = !playing;
    paint();
  }
  if (rate) {
    speed = Number(rate);
    paint();
  }
  if (tab) {
    historyMode = tab;
    render();
  }
  if (action === 'copy') {
    const field = document.getElementById('invite');
    try {
      await navigator.clipboard.writeText(field.value);
      notify('已复制邀请链接');
    } catch {
      field.select();
      notify('请复制选中的链接');
    }
  }
});
app.addEventListener('input', (e) => {
  if (e.target.id === 'seek') {
    frame = Number(e.target.value);
    paint();
  }
});
window.addEventListener('hashchange', () => render());
window.addEventListener('pageshow', (e) => {
  if (e.persisted) {
    state = null;
    current = null;
    render();
  }
});
function refreshBoard() {
  if (!document.hidden && !busy && ['home', 'records', 'crowns'].includes(route())) render(true);
}
document.addEventListener('visibilitychange', refreshBoard);
setInterval(refreshBoard, 15000);
render();
