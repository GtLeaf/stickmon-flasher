// 首页只使用公开作品矩阵。刷入、试玩进入对应的作品与设备，沿用详情页同一个入口。
const paths = {
  game:'M7 6h10c3 0 4 4 5 11 0 3-3 4-5 1l-2-2H9l-2 2c-2 3-5 2-5-1C3 10 4 6 7 6M6 11h4m-2-2v4m7-1h.1m2-2h.1',
  flash:'M14 2 4 14h7l-1 8 10-12h-7z', right:'m9 5 7 7-7 7', left:'m15 5-7 7 7 7',
  save:'M3 3h14l4 4v14H3zM7 3v6h9V3M7 21v-8h10v8', arrow:'M3 12h17m-7-7 7 7-7 7',
  dl:'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4', check:'m4 12 5 5L20 6',
  usb:'M8 3v5m8-5v5M6 8h12v4a6 6 0 0 1-12 0zM4 8h16',
  monitor:'M2 4h20v13H2zM12 17v4M8 21h8', book:'M3 4c3-1 6-1 9 1 3-2 6-2 9-1v15c-3-1-6-2-9 1-3-2-6-2-9-1zM12 5v15',
};
export const icon = name => `<svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" fill="${name==='flash'?'currentColor':'none'}"><path d="${paths[name]}"/></svg>`;
export function escHtml(value) {
  return String(value).replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
}

// 老站把品类也写进了默认名称。窄卡片沿用作品简称，后台名称与自定义名称保持原样。
export function displayName(game) {
  return game.slug === 'stickmon' && game.name === 'StickMon 电子宠物机' ? 'StickMon' : game.name;
}

export function artwork(game, hero = false, fallback) {
  if (game.slug === 'stickmon' && !game.coverUrl) {
    const face = hero ? 'back' : 'front';
    return `<div class="cabin-art ${hero?'landscape':'room'}" aria-hidden="true">
      <i></i><i></i><img alt="" src="/assets/cabin/025_pikachu_${face}.png">
      <img alt="" src="/assets/cabin/133_eevee_${face}.png"></div>`;
  }
  const src = game.coverUrl || game.fallbackCover || fallback;
  return `<div class="cabin-art generic">${src ? `<img src="${escHtml(src)}" alt="">` : icon('game')}</div>`;
}

export function total(game) {
  const legacy = Number(game.legacyDownloads) || 0;
  const n = (game.totalInstalls || 0).toLocaleString('zh-CN');
  const label = legacy ? `其中含旧版固件清单请求 ${legacy} 次，之后只计浏览器上报的成功刷入。` : '统计所有设备和版本的成功刷入。';
  return `<button type="button" class="cabin-total" title="${label}" data-note="${label}">
    ${icon('dl')}<span>累计<span class="total-label">刷入</span> <b>${n}</b> 次</span></button>`;
}

export function gameUrl(game, device, play = false) {
  const url = new URL('/games/'+encodeURIComponent(game.slug), location.origin);
  if (device) url.searchParams.set('d',device.slug);
  if (play) url.searchParams.set('play','1');
  return url.pathname + url.search;
}

export function catalog(games, analytics) {
  const root = document.getElementById('catalog');
  const filter = root.querySelector('select');
  const hero = root.querySelector('.cabin-hero');
  const grid = root.querySelector('.cabin-grid');
  const devices = new Map();
  for (const game of games) for (const {device} of game.combos) devices.set(device.slug,device.name);
  for (const [slug,name] of devices) filter.add(new Option(name,slug));
  let shown, current;
  const impressions = new Set();
  function rotate(next, manual = false) {
    const from = current;
    current = (next+shown.length)%shown.length;
    const game = shown[current];
    const url = gameUrl(game, game.combos.find(c=>c.device.slug===filter.value)?.device);
    const text = game.tagline || game.description;
    hero.querySelector('.cabin-feature').innerHTML = `${artwork(game,true)}
      <div class="hero-copy"><h1>${escHtml(displayName(game))}</h1>
      ${text ? `<p>${escHtml(text)}</p>` : ''}
      <a class="cabin-btn" href="${url}">查看作品 ${icon('arrow')}</a></div>`;
    const dots = hero.querySelectorAll('.hero-dots button');
    dots.forEach((b,i)=>b.setAttribute('aria-current',String(i===current)));
    const strip = hero.querySelector(".hero-dots");
    strip.scrollLeft = current*44 - strip.clientWidth/2 + 22;
    if (!impressions.has(game.slug)) {
      impressions.add(game.slug);
      analytics.track('slide_impression',{slide_id:game.slug,slide_index:current});
    }
    if (manual) analytics.track('slide_changed',{from_index:from,to_index:current,direction:next>from?'next':'prev'});
  }
  function render() {
    const matches = c=>!filter.value || c.device.slug===filter.value;
    shown = games.filter(game=>game.combos.some(matches));
    if (!shown.length) { filter.value=''; shown=games; }
    hero.querySelector('.hero-nav').hidden = shown.length<2;
    const dots = hero.querySelector('.hero-dots');
    dots.replaceChildren(...shown.map((game,i)=>{
      const b = document.createElement('button');
      b.type='button';
      b.setAttribute('aria-label',game.name);
      b.onclick=()=>rotate(i,true);
      return b;
    }));
    rotate(0);
    grid.innerHTML = shown.map(game=>{
      const combos = game.combos.filter(matches);
      const playable = combos.find(c=>c.hasSimulator);
      const firmware = combos.find(c=>c.firmwareCount);
      const url = gameUrl(game,(firmware||combos[0]).device);
      return `<article class="cabin-card">
        <a href="${url}" class="cabin-thumb" aria-label="${escHtml(displayName(game))}">${artwork(game)}</a>
        <div class="cabin-info">
          <div class="cabin-line"><h3><a href="${url}">${escHtml(displayName(game))}</a></h3>${total(game)}</div>
          <p>${escHtml(game.tagline || game.description || '')}</p>
          <div class="cabin-tags">${game.combos.map(c=>`<span>${escHtml(c.device.name)}</span>`).join('')}</div>
        </div>
        <div class="card-actions">
          ${playable ? `<a class="cabin-btn ghost" href="${gameUrl(game,playable.device,true)}">${icon('game')}试玩</a>` : ''}
          ${firmware ? `<a class="cabin-btn" href="${url}">${icon('flash')}刷入</a>` : ''}
        </div></article>`;
    }).join('');
  }
  const arrows = hero.querySelectorAll('.hero-arrows button');
  arrows.forEach((b,i)=>{ b.innerHTML=icon(i?'right':'left'); b.onclick=()=>rotate(current+(i?1:-1),true); });
  let start;
  hero.addEventListener('touchstart',event=>{start=event.touches[0];},{passive:true});
  hero.addEventListener('touchend',event=>{
    if (!start || shown.length<2) return;
    const end=event.changedTouches[0], dx=end.clientX-start.clientX;
    if (Math.abs(dx)>48 && Math.abs(dx)>Math.abs(end.clientY-start.clientY)) rotate(current+(dx<0?1:-1),true);
  },{passive:true});
  filter.onchange = render;
  root.hidden=false;
  render();
}

// 仅处理主站完成通知。网络失败不影响设备，重试沿用同一清单回执。
export async function reportSuccess(firmwareId, receipt, onTotal) {
  if (!receipt || !firmwareId) return;
  for (const delay of [0,1000,4000]) {
    if (delay) await new Promise(resolve=>setTimeout(resolve,delay));
    try {
      const response = await fetch('/api/firmwares/'+encodeURIComponent(firmwareId)+'/installed',{
        method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({receipt}), keepalive:true,
      });
      if (response.ok) {
        const result=await response.json();
        if (Number.isSafeInteger(result.total)) onTotal(result.total);
        return;
      }
      if (response.status<500) return;
    } catch { /* 网络暂时不可用，稍后重试。 */ }
  }
}
