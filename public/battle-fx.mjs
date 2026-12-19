// 原创像素特效。固定小画布，坐标与 .fight 中的两处落点对应。只依赖事件与播放进度，暂停和拖动不重掷粒子。

import { drawV22, v22Frame } from './battle-v22.mjs';
import { CONTACT_FRAME } from './battle-replay.mjs';
import { clamp, tau, line, ring, star } from './battle-fx-shapes.mjs';
import { flare, motif } from './battle-motifs.mjs';
import { moveEffects, prepareStamps } from './battle-move-fx.mjs';

const palette = {
  一般: '#ffc875',
  火: '#ff7025',
  水: '#38bcff',
  草: '#83e84e',
  电: '#ffdc26',
  冰: '#99efff',
  格斗: '#ff8259',
  毒: '#d782ff',
  地面: '#db9253',
  飞: '#a3ddff',
  超能: '#ff6dce',
  虫: '#b8ed52',
  岩石: '#edbb78',
  幽灵: '#b271ff',
  龙: '#698aff',
  恶: '#a584da',
  钢: '#b2cfe2',
  妖精: '#ff96d2',
};
const anchors = [
  [59, 150],
  [184, 73],
];
function burst(c, x, y, t, color, n = 16) {
  for (let i = 0; i < n; i++) {
    const a = i * 2.4,
      r = (12 + ((i * 7) % 31)) * Math.sqrt(t);
    const dx = Math.cos(a) * r,
      dy = Math.sin(a) * r;
    line(c, x + dx * t, y + dy * t, x + dx, y + dy, i % 3 ? color : '#fff', i % 4 ? 1.6 : 3);
    if (i % 3 === 0) star(c, x + dx, y + dy, 3 * (1 - t), '#fff');
  }
}
export { prepareStamps };

const fallback = { style: 'dash', motif: 'streak', finish: 'spark', count: 4, size: 9 };

function finish(c, v, visual) {
  const { step, x, y, u, color, r } = v;
  if (!step.success || !visual.finish) return;
  if (visual.status) {
    const sign = visual.finish === 'arrow' && !visual.self ? Math.PI : 0;
    for (let i = -1; i <= 1; i++)
      motif(c, visual.finish, x + i * 19, y - 19 + 7 * Math.abs(i) - u * 23, i ? 5 : 9, color, sign);
    return;
  }
  if (!step.freeze) return;
  const power = step.impact.shake;
  const radius = 11 + power * 2 + r * 0.36;
  const tint = step.flags & 8 ? '#ffe046' : color;
  flare(c, x, y, radius * (1 - u) * 1.55, 9, tint, 0.25, 0.35);
  flare(c, x, y, radius * (1 - u), 7, '#fffdf0', -0.3, 0.48);
  ring(c, x, y, radius * (0.55 + u * 1.8), tint, Math.max(0.3, 3 * (1 - u)));
  for (let i = 0; i < 6 + power; i++) {
    const a = i * 2.4 + 0.6,
      dist = radius * (0.4 + Math.sqrt(u) * (1 + (i % 3) * 0.6));
    const dx = Math.cos(a) * dist,
      dy = Math.sin(a) * dist;
    line(c, x + dx * 0.62, y + dy * 0.62, x + dx, y + dy, i % 2 ? tint : '#fff', 1.5);
    if (i % 2 === 0) motif(c, visual.finish, x + dx, y + dy, Math.min(9, r * 0.56) * (1 - u * 0.55), tint, a);
  }
}

// 每次连击使用一段独立进度。收尾的强度和顿帧仍取自整次出招。
function drawMove(c, step, p, sx, sy, tx, ty, color) {
  const visual = step.visual ?? fallback;
  const { style, count: n, size: r } = visual;
  const dir = step.side ? -1 : 1,
    miss = step.flags & 1;
  const x = visual.self ? sx : tx + (miss ? dir * 42 : 0),
    y = visual.self ? sy : ty - (miss ? 44 : 0);
  const ox = sx + (x - sx) * 0.21,
    oy = sy + (y - sy) * 0.21;
  const travel = clamp(p / CONTACT_FRAME),
    u = clamp((p - CONTACT_FRAME) / 0.34);
  const icon = (X, Y, size, angle = 0) => motif(c, visual.motif, X, Y, size, color, angle);
  const v = {
    step,
    ox,
    oy,
    sx,
    sy,
    x,
    y,
    impact: step.freeze ? u : 0,
    d: dir,
    t: travel,
    u,
    style,
    n,
    r,
    icon,
    motif: visual.motif,
    color,
  };
  if (step.strikes) {
    const pos = travel * step.strikes.length;
    const index = Math.min(step.strikes.length - 1, Math.floor(pos));
    v.t = pos - index;
    v.y += index % 2 ? 6 : -6;
    if (index > 0 && v.t < 0.65) flare(c, x, y + (index % 2 ? -6 : 6), 17 * (1 - v.t), 7, '#fff9bf', index);
  }
  moveEffects[style](c, v);
  if (p >= CONTACT_FRAME) finish(c, v, visual);
}

export function drawEffect(c, step, p, frame = v22Frame(step, p), figures) {
  if (!c) return;
  c.clearRect(0, 0, 240, 216);
  const { kind, side, flags } = step;
  if (p >= 0.92 || flags & 2) return;
  const [sx, sy] = anchors[side],
    [tx, ty] = anchors[1 - side];
  const color = palette[step.type] || '#ffd56a';
  c.save();
  c.globalAlpha = clamp(p * 10) * clamp((0.92 - p) * 5);
  if (kind !== 0) {
    const tint = step.hp[side] >= step.before[side] ? '#61edaa' : '#bd7cff';
    burst(c, sx, sy, clamp(p * 1.25), kind === 2 ? tint : '#fff2bc');
  } else if (flags & 4) {
    for (let i = 0; i < 10; i++) {
      const a = (i * tau) / 10 + p * 4,
        r = 48 * (1 - p);
      star(c, sx + Math.cos(a) * r, sy + Math.sin(a) * r, 3, color);
    }
    motif(c, step.move === 76 ? 'sun' : 'spark', sx, sy, 20 * p, color);
  } else if (!drawV22(c, step, frame, figures, sx, sy, tx, ty)) drawMove(c, step, p, sx, sy, tx, ty, color);
  c.restore();
}
