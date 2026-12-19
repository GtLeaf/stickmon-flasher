import { drawEffect, prepareStamps } from './battle-fx.mjs';
import { loadV22, v22Frame, v22Pose } from './battle-v22.mjs';
import { battleAudio } from './battle-audio.mjs';
import { showFighter } from './battle-sprites.mjs';
import { battlePose, popupAt, shakeAt } from './battle-motion.mjs';
import { timeline, speechAt, statuses, displayedHp, effectProgress } from './battle-replay.mjs';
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
const art = (m, size = 44) => `<img alt="" width="${size}" src="/assets/team-icons/${m.species}.png">`;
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
let stopPlayback,
  replaySpeed = 1,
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
const versus = (m, playing = false) =>
  `<div class="between battlewho${playing ? ' turn-header' : ''}">${who(m.sides[0], '进攻方')}${playing ? '<b id="turn"></b>' : '<i class="vs">VS</i>'}${who(m.sides[1], '防守方')}</div>`;
function matchup() {
  const {
    match: m,
    replay: { team },
  } = current;
  return `${sub(m.mode === 'ranked' ? '匹配成功' : '好友切磋')}<div class="card showcase">${who(m.sides[1])}
    <div class="duo">${actor(team[2])}${actor(null)}</div><div class="bigvs">VS</div>
    <div class="duo">${actor(team[0])}${actor(team[1])}</div><div class="mt">${who(m.sides[0])}</div></div>
    <p class="caption center mt mb">对方的替补将在登场时揭晓</p>
    <a class="btn" href="#fight/${m.id}">${ic('sword', 16)}开始对战</a><p class="tip">Lv.50 · 随机出招</p>`;
}

const clock = (ms) => {
  const seconds = Math.floor(ms / 1000);
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
};
const roundLog = `<details class="round-log"><summary>回合记录</summary><div id="events" class="card stack"></div></details>`;
function bindHistory(log, complete = false) {
  const history = app.querySelector('.round-log');
  const entries = app.querySelector('#events');
  let shown = complete ? log.length : 0;
  // 日志和对话框共用同一条播报。折叠时不创建日志节点，回拖时移除未来内容。
  function syncHistory(count) {
    shown = count;
    if (!history.open) return;
    while (entries.childElementCount > count) entries.lastElementChild.remove();
    const follow = entries.scrollHeight - entries.clientHeight - entries.scrollTop < 30;
    const batch = document.createDocumentFragment();
    for (let i = entries.childElementCount; i < count; i++) {
      const item = log[i];
      const row = document.createElement('div');
      row.className = 'history';
      if (log[i - 1]?.turn !== item.turn) {
        const label = document.createElement('b');
        label.textContent = '第 ' + item.turn + ' 回合';
        row.append(label);
      }
      row.append(item.text);
      batch.append(row);
    }
    entries.append(batch);
    if (!complete && follow) entries.scrollTop = entries.scrollHeight;
  }
  history.ontoggle = () => syncHistory(shown);
  return syncHistory;
}

function replayControls(rounds) {
  const marks = rounds.length > 1 && rounds.length <= 24;
  return `<div class="controls"><input aria-label="跳转到回合开始" type="range" min="1" max="${rounds.length}" step="1" value="1" id="seek" ${marks ? 'list="round-marks"' : ''}>
    ${marks ? '<datalist id="round-marks">' + rounds.map((_, i) => '<option value="' + (i + 1) + '"></option>').join('') + '</datalist>' : ''}
    <div class="between"><div class="row"><button data-action="pause"></button><button data-action="sound" aria-pressed="false" aria-label="开启音效">${ic('muted', 17)}</button><small id="clock"></small></div>
    <div class="row">${[1, 2, 4].map((n) => `<button data-speed="${n}">${n}×</button>`).join('')}</div></div></div>`;
}

function battle(isReplay) {
  const { match: m, rounds } = current;
  const header = isReplay
    ? sub('对战回放', 'home', link('result/' + m.id, '跳过'))
    : sub(m.mode === 'ranked' ? '排位对战' : '好友切磋');
  return `${header}${versus(m, true)}
    <div class="card"><div class="fight" id="field">
      <div class="fight-stage" aria-hidden="true">
        <div class="combatant fighter"></div><div class="combatant enemy"></div>
        <canvas width="240" height="216"></canvas>
      </div>
      ${[0, 1]
        .map(
          (i) => `<div class="hp ${i ? '' : 'selfhp'}">
          <div class="hp-title"><b></b><em hidden></em><small>Lv.50</small></div>
          <div class="health"><i></i></div>
          <div class="hp-stats"><span class="stock"><i></i><i></i></span><span><strong></strong> / <span class="max"></span></span></div>
        </div><div class="hp-change ${i ? '' : 'own'}"></div>`,
        )
        .join('')}
      </div><div class="speech"><div class="speech-window"><div class="speech-reel">
        <span aria-hidden="true"></span><span aria-hidden="true"></span><b id="action" role="status"></b>
      </div></div></div>
    ${isReplay ? replayControls(rounds) : ''}</div>
    ${roundLog}`;
}

// 视口只露出两行。第三行用于把旧句推出，拖动进度时直接落到目标句。
function bindSpeech(log, syncHistory) {
  const reel = app.querySelector('.speech-reel');
  const rows = [...reel.children];
  let lastCount, settled;
  return (count, time, instant) => {
    if (count === lastCount && settled) return;
    const { rows: lines, progress } = speechAt(log, count, time);
    if (count !== lastCount) {
      lastCount = count;
      rows.forEach((row, i) => {
        const text = lines[i]?.text || '';
        const skill = lines[i]?.highlight;
        row.style.setProperty('--chars', Math.max(1, Array.from(text).length));
        if (i === 2 && skill && text.endsWith(skill + '！')) {
          row.innerHTML = esc(text.slice(0, -skill.length - 1)) + '<span class="y">' + esc(skill) + '</span>！';
        } else row.textContent = text;
      });
      syncHistory(count);
    }
    const t = instant ? 1 : progress;
    settled = t === 1;
    reel.style.transform = 'translateY(' + (-100 * t) / rows.length + '%)';
    rows[0].style.opacity = 1 - t;
    rows[2].style.opacity = t;
  };
}

// 所有图层使用同一个录像时钟，拖动、暂停、变速不重启出招。只有换人时才换角色图。
function startPlayback({ frames, rounds, duration, replay, match, log }, page) {
  // 新对战固定正常速度，回看录像时才沿用上次的倍速。
  const isReplay = page === 'play';
  let speed = isReplay ? replaySpeed : 1;
  const clamp = (value) => Math.max(0, Math.min(1, value));
  const field = app.querySelector('#field');
  const ctx = field.querySelector('canvas').getContext('2d');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const seek = app.querySelector('#seek');
  const timer = app.querySelector('#clock');
  const pause = app.querySelector('[data-action=pause]');
  const rates = app.querySelectorAll('[data-speed]');
  const sound = app.querySelector('[data-action=sound]');
  const audio = isReplay ? battleAudio(frames) : null;
  let disposed = false;
  let waiting = !reduced.matches && !!ctx;
  const ready = waiting ? loadV22() : Promise.resolve(false);
  if (sound)
    sound.onclick = async () => {
      const enable = sound.getAttribute('aria-pressed') === 'false';
      sound.disabled = true;
      try {
        if (enable) await audio.enable();
        else audio.mute();
        sound.innerHTML = ic(enable ? 'sound' : 'muted', 17);
        sound.setAttribute('aria-label', enable ? '关闭音效' : '开启音效');
        sound.setAttribute('aria-pressed', String(enable));
      } catch {
        if (field.isConnected) notify('音效暂时不可用');
      } finally {
        sound.disabled = false;
      }
    };
  const turn = app.querySelector('#turn');
  const stage = field.querySelector('.fight-stage');
  const showSpeech = bindSpeech(log, bindHistory(log));
  const panels = Array.from(field.querySelectorAll('.hp'), (box, side) => ({
    box,
    figure: field.querySelectorAll('.combatant')[side],
    name: box.querySelector('b'),
    max: box.querySelector('.max'),
    hp: box.querySelector('strong'),
    status: box.querySelector('em'),
    meter: box.querySelector('.health i'),
    stock: box.querySelector('.stock'),
    dots: box.querySelectorAll('.stock i'),
    change: field.querySelectorAll('.hp-change')[side],
  }));
  const figures = panels.map((p) => p.figure);
  let time = 0,
    frame = 0,
    previous,
    settled,
    pointer = null,
    lastFxFrame,
    request,
    lastTime,
    playing = true;
  function updateControls() {
    pause.innerHTML = ic(playing ? 'pause' : 'play', 16);
    pause.setAttribute('aria-label', playing ? '暂停' : '播放');
    for (const button of rates) {
      const selected = Number(button.dataset.speed) === speed;
      button.classList.toggle('y', selected);
      button.setAttribute('aria-pressed', String(selected));
    }
  }
  function showRound(n) {
    const text = '第 ' + n + ' / ' + rounds.length + ' 回合';
    timer.textContent = text;
    seek.setAttribute('aria-valuetext', text);
  }
  function paint(seeking = false) {
    while (frame + 1 < frames.length && time >= frames[frame + 1].start) frame++;
    const step = frames[frame];
    const elapsed = time - step.start;
    const changed = previous !== step;
    const age = elapsed - step.contact;
    const applied = age >= 0;
    if (changed) turn.textContent = '第 ' + step.turn + ' 回合';
    turn.classList.toggle('opening', step.roundStart && elapsed < 300);
    const line = step.lines.findLast((l) => l.at <= elapsed);
    showSpeech(line?.count ?? step.lines[0].count - 1, time, seeking || reduced.matches);
    const [dx, dy] = reduced.matches ? [0, 0] : shakeAt(step, elapsed);
    stage.style.transform = dx || dy ? `translate(${dx}px,${dy}px)` : '';
    const popup = popupAt(age);
    const fx = reduced.matches || !ctx ? 1 : effectProgress(step, elapsed);
    const animation = v22Frame(step, fx);
    for (const [i, panel] of panels.entries()) {
      const index = step.active[i],
        member = replay.team[index];
      if (previous?.active[i] !== index || panel.reduced !== reduced.matches) {
        panel.reduced = reduced.matches;
        showFighter(panel.figure, member.species, i, !reduced.matches);
        panel.name.textContent = member.name;
        panel.max.textContent = member.hp;
      }
      if (changed || applied !== settled) {
        const condition = statuses[(applied ? step.status : step.previousStatus)[i]];
        panel.status.hidden = !condition;
        panel.status.textContent = condition || '';
      }
      const hp = reduced.matches ? (applied ? step.hp[i] : step.before[i]) : displayedHp(step, i, elapsed);
      if (changed || (hp === 0) !== (panel.value === 0)) {
        const alive = step.remaining.slice(2 * i, 2 * i + 2);
        alive[index % 2] = hp > 0;
        panel.stock.setAttribute('aria-label', '剩余 ' + alive.filter(Boolean).length + ' 只');
        panel.dots.forEach((dot, n) => dot.classList.toggle('off', !alive[n]));
      }
      if (changed) {
        const delta = step.hp[i] - step.before[i];
        const amount = step.damage && step.side !== i ? -step.damage : delta;
        panel.change.textContent = amount ? (amount > 0 ? '+' : '−') + Math.abs(amount) : '';
        panel.change.classList.toggle('gain-hp', amount > 0);
        panel.change.classList.toggle('critical', Boolean(step.flags & 8 && step.side !== i && amount < 0));
      }
      if (panel.value !== hp || changed) {
        panel.value = hp;
        const ratio = hp / member.hp;
        panel.hp.textContent = hp;
        panel.meter.style.transform = 'scaleX(' + ratio + ')';
        panel.meter.style.backgroundColor = ratio <= 0.2 ? '#ff6869' : ratio <= 0.5 ? '#ffd04a' : '#77d79d';
      }
      panel.change.style.opacity = popup.opacity;
      panel.change.style.transform = reduced.matches ? '' : `translateY(${popup.y}px) scale(${popup.scale})`;
      const entering = step.side === i && step.enterAt != null;
      const exiting = step.exitAt != null && !step.hp[i] && step.before[i] > 0;
      const opacity = entering
        ? clamp((elapsed - step.enterAt) / 300)
        : exiting
          ? clamp(1 - (elapsed - step.exitAt) / 300)
          : Number(hp > 0);
      panel.figure.style.opacity = reduced.matches ? Number(opacity > 0) : opacity;
      panel.box.style.visibility = entering && !applied ? 'hidden' : '';
      const firstKick = step.firstKickAt != null && elapsed >= step.firstKickAt && elapsed < step.firstKickAt + 50;
      const reacted = step.side !== i && (firstKick || (age >= 0 && age < step.freeze));
      panel.figure.classList.toggle('impact', Boolean(reacted && !reduced.matches));
      const image = panel.figure.firstElementChild;
      const part = v22Pose(animation, step, i);
      image.style.opacity = part ? String(part.alpha) : '';
      image.style.filter = part && part.brightness !== 1 && !reacted ? 'brightness(' + part.brightness + ')' : '';
      if (reduced.matches) {
        panel.figure.style.transform = image.style.transform = '';
        panel.figure.style.removeProperty('--shadow');
      } else {
        const pose = battlePose(step, elapsed, i);
        if (part) {
          pose.x += part.x;
          pose.y += part.y;
          pose.tilt += part.angle;
        }
        const breath = image.classList.contains('animated') ? 0 : pose.breath;
        panel.figure.style.transform = `translateX(${pose.x}px)`;
        panel.figure.style.setProperty('--shadow', pose.shadow);
        image.style.transform = `translateY(${pose.y}px) rotate(${pose.tilt}deg) scale(${part?.w ?? 1},${(part?.h ?? 1) * (1 + breath * 0.009)})`;
      }
    }
    const fxFrame = fx === 1 ? -1 : Math.floor(elapsed * 0.03);
    if (seeking || changed || fxFrame !== lastFxFrame || applied !== settled) {
      if (fx === 1) ctx?.clearRect(0, 0, 240, 216);
      else drawEffect(ctx, step, fx, animation, figures);
      lastFxFrame = fxFrame;
    }
    if (seek && pointer === null && (seeking || previous?.round !== step.round)) {
      seek.value = step.round;
      showRound(step.round);
    }
    previous = step;
    settled = applied;
  }
  function tick(now) {
    if (!field.isConnected || route() !== page) return;
    if (lastTime != null) {
      const next = Math.min(duration, time + Math.max(0, now - lastTime) * speed);
      audio?.play(time, next, speed);
      time = next;
    }
    lastTime = now;
    paint();
    if (time >= duration) location.replace('#result/' + match.id);
    else request = requestAnimationFrame(tick);
  }
  function schedule() {
    audio?.stop();
    cancelAnimationFrame(request);
    lastTime = null;
    if (!waiting && playing && pointer === null && !document.hidden) request = requestAnimationFrame(tick);
  }
  function cancelDrag(event) {
    if (pointer === null || (event && pointer !== event.pointerId)) return;
    pointer = null;
    seek.value = frames[frame].round;
    showRound(frames[frame].round);
    schedule();
  }
  if (isReplay) {
    updateControls();
    pause.onclick = () => {
      playing = !playing;
      updateControls();
      schedule();
    };
    for (const button of rates) {
      button.onclick = () => {
        audio.stop();
        speed = Number(button.dataset.speed);
        replaySpeed = speed;
        updateControls();
      };
    }
    function jumpToRound() {
      frame = rounds[seek.valueAsNumber - 1];
      time = frames[frame].start;
      paint(true);
      schedule();
    }
    // 拖动只改预览数字，松手时一次性恢复该回合第一条事件的快照。
    seek.onpointerdown = (event) => {
      if (!event.isPrimary || event.button !== 0 || pointer !== null) return;
      pointer = event.pointerId;
      seek.setPointerCapture(pointer);
      schedule();
    };
    seek.oninput = () => {
      if (pointer === null)
        jumpToRound(); // 键盘或辅助功能
      else showRound(seek.valueAsNumber);
    };
    seek.onpointerup = (event) => {
      if (pointer !== event.pointerId) return;
      pointer = null;
      jumpToRound();
    };
    seek.onpointercancel = seek.onlostpointercapture = cancelDrag;
  }
  function visibility() {
    if (document.hidden && pointer !== null) cancelDrag();
    else schedule();
  }
  const updateMotion = () => {
    if (!reduced.matches)
      loadV22().then((ok) => {
        if (!disposed && !ok) prepareStamps(frames);
      });
    paint(true);
  };
  reduced.addEventListener('change', updateMotion);
  document.addEventListener('visibilitychange', visibility);
  paint();
  // 慢网络最多等待一次短预载，失败后沿用原有演出，不能卡住回放。
  function begin(loaded) {
    if (disposed || !waiting) return;
    waiting = false;
    if (!loaded) prepareStamps(frames);
    schedule();
  }
  const timeout = waiting ? setTimeout(() => begin(false), 1200) : null;
  ready.then((ok) => {
    clearTimeout(timeout);
    begin(ok);
  });
  schedule();
  return () => {
    disposed = true;
    clearTimeout(timeout);
    cancelAnimationFrame(request);
    audio?.close();
    document.removeEventListener('visibilitychange', visibility);
    reduced.removeEventListener('change', updateMotion);
  };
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
    <div><small>回合</small><b>${m.turns}</b></div><div><small>录像时长</small><b>${clock(current.duration)}</b></div></div></div></div>
    <div class="row2 mt"><a class="alt" href="#play/${m.id}">${ic('play', 15)}再看一次</a><a class="btn" href="#home">返回大厅</a></div>${roundLog}`;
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
  current = { ...data, ...timeline(data.replay, data.match.side) };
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
  const inBattle = page === 'fight' || page === 'play';
  stopPlayback?.();
  stopPlayback = null;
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
    } else if (['match', 'fight', 'play', 'result'].includes(page) && /^\d+$/.test(arg)) {
      if (page === 'match' && current?.match.id !== Number(arg)) {
        location.replace('#play/' + arg);
        return;
      }
      if (current?.match.id !== Number(arg)) {
        const data = await account('battle/replay/' + arg);
        if (id !== sequence) return;
        loadMatch(data);
      }
      html = inBattle ? battle(page === 'play') : page === 'match' ? matchup() : result();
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
    if (inBattle) stopPlayback = startPlayback(current, page);
    if (page === 'result') bindHistory(current.log, true);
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
  const { action, pick, watch, tab } = button.dataset;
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
