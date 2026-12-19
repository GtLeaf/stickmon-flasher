// 原创像素特效。固定小画布，坐标与 .fight 中的两处落点对应。只依赖事件与播放进度，暂停和拖动不重掷粒子。

import { CONTACT_FRAME } from './battle-replay.mjs';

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
const tau = Math.PI * 2;
const clamp = (x) => Math.max(0, Math.min(1, x));

function line(c, x, y, X, Y, color, width = 1) {
  c.strokeStyle = color;
  c.lineWidth = width;
  c.beginPath();
  c.moveTo(x, y);
  c.lineTo(X, Y);
  c.stroke();
}
function ring(c, x, y, radius, color, width = 1, aspect = 1, start = 0, span = tau) {
  c.beginPath();
  c.ellipse(x, y, radius, radius * aspect, 0, start, start + span);
  if (width) {
    c.strokeStyle = color;
    c.lineWidth = width;
    c.stroke();
  } else {
    c.fillStyle = color;
    c.fill();
  }
}
function star(c, x, y, r, color) {
  c.fillStyle = color;
  x = Math.round(x);
  y = Math.round(y);
  r = Math.max(1, Math.round(r));
  c.fillRect(x - r, y, 2 * r + 1, 1);
  c.fillRect(x, y - r, 1, 2 * r + 1);
  if (r >= 3) c.fillRect(x - 1, y - 1, 3, 3);
}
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
function bolt(c, x, y, t, color) {
  // 电弧随录像时间切换分叉，不做全屏闪白。
  const tick = Math.floor(t * 10);
  for (let i = -1; i <= 1; i++) {
    const top = y - 108;
    let px = x + i * 28,
      py = top;
    for (let j = 1; j <= 12; j++) {
      const X = x + i * (28 - j * 1.9) + (j === 12 ? 0 : Math.sin(j * 4 + tick + i) * 7);
      const Y = top + j * 9;
      line(c, px, py, X, Y, '#a55a0b', i ? 3 : 6);
      line(c, px, py, X, Y, color, i ? 2 : 5);
      line(c, px, py, X, Y, '#fffef1', i ? 0.8 : 2);
      px = X;
      py = Y;
    }
  }
}

export function drawEffect(c, step, p) {
  if (!c) return;
  c.clearRect(0, 0, 240, 216);
  const { kind, side, move, flags, damage } = step;
  if (p >= 0.92 || flags & 2) return;
  const [sx, sy] = anchors[side],
    [tx, ty] = anchors[1 - side];
  const dir = side ? -1 : 1;
  const hit = CONTACT_FRAME;
  const impact = clamp((p - hit) / 0.34);
  const charge = flags & 4;
  const miss = flags & 1;
  const group = charge ? 'boost' : step.group;
  let color = palette[step.type] || '#ffd56a';
  c.save();
  c.globalAlpha = clamp(p * 10) * clamp((0.92 - p) * 5);
  if (kind !== 0) {
    if (kind === 2) color = step.hp[side] >= step.before[side] ? '#61edaa' : '#bd7cff';
    burst(c, sx, sy, clamp(p * 1.25), kind === 2 ? color : '#fff2bc');
    c.restore();
    return;
  }
  const self = group === 'heal' || group === 'boost' || move === 150;
  const x = self ? sx : tx + (miss ? dir * 42 : 0),
    y = self ? sy : ty - (miss ? 44 : 0);
  const t = clamp((p - 0.12) / (hit - 0.12));
  const dx = x - sx,
    dy = y - sy;
  const ox = sx + dx * 0.21,
    oy = sy + dy * 0.21;
  const px = ox + (x - ox) * t,
    py = oy + (y - oy) * t;
  const phase = move * 0.17;
  if (group === 'shadow' || group === 'electric' || group === 'mind') {
    c.fillStyle = 'rgba(16,9,44,' + 0.32 * clamp(p * 5) + ')';
    c.fillRect(0, 0, 240, 216);
  }
  if (!self && p < 0.3) {
    for (let i = 0; i < 9; i++) {
      const a = i * 2.4 + phase + p * 3,
        r = 24 * (1 - p / 0.3);
      star(c, ox + Math.cos(a) * r, oy + Math.sin(a) * r, 2, i % 2 ? color : '#fff');
    }
  }
  switch (group) {
    case 'water':
      if (move === 56) {
        // 水炮沿弹道整体推进，命中后收束，向外溅射。
        const head = clamp(t * 1.2);
        const tail = clamp(impact * 1.7);
        if (head > tail) {
          for (const [width, tint] of [
            [17, '#1972e8'],
            [13, '#20ceff'],
            [8, '#a0f8ff'],
            [4, '#fff'],
          ]) {
            line(
              c,
              ox + (x - ox) * tail,
              oy + (y - oy) * tail,
              ox + (x - ox) * head,
              oy + (y - oy) * head,
              tint,
              width,
            );
          }
        }
        if (impact > 0 && !miss)
          for (let j = 0; j < 14; j++) {
            const a = j * 2.4;
            const r = impact * (22 + (j % 5) * 5);
            ring(
              c,
              x + r * Math.cos(a),
              y + r * Math.sin(a) + 20 * impact * impact,
              1 + (j % 3),
              j % 2 ? '#e1ffff' : color,
              0,
            );
          }
        break;
      }
    // 其他水系招式与火焰共用粒子轨迹。
    case 'fire':
    case 'dragon': {
      const fire = group === 'fire',
        dragon = group === 'dragon';
      const power = [52, 55].includes(move) ? 0.6 : 1;
      const edge = fire ? '#db3220' : dragon ? '#6536ca' : '#185bdb';
      const core = fire ? '#ffe955' : dragon ? '#64ebff' : '#a1f8ff';
      for (let i = 0; i < 26; i++) {
        const u = (p - 0.12) / 0.44 - i / 36;
        if (u < 0 || u > 1) continue;
        const a = phase + u * 13 + p * 16;
        const X = ox + (x - ox) * u,
          Y = oy + (y - oy) * u + Math.sin(a) * (dragon ? 9 : 2);
        const r = (4 + u * 7 + Math.cos(i * 2 + p * 26) * 2) * power;
        ring(c, X, Y, r + 1, edge, 0);
        ring(c, X, Y, r, color, 0);
        ring(c, X, Y, r * 0.68, core, 0);
        ring(c, X, Y, r * 0.34, '#fff', 0);
        if (i % 2 === 0) star(c, X + Math.sin(a) * 8, Y + (fire ? -1 : Math.sin(a)) * (r + 5), 2, core);
      }
      break;
    }
    case 'electric':
      if (t > 0.18 && p < 0.78) {
        const arc = p < 0.36 ? 0 : p < 0.52 ? 1 : 2;
        bolt(c, x + (arc - 2) * dir * 5, y - 56 * (1 - t), arc / 10, color);
      }
      break;
    case 'ice':
    case 'leaf':
    case 'earth':
    case 'mist': {
      const rock = group === 'earth',
        powder = group === 'mist',
        leaf = group === 'leaf';
      if (rock && p > 0.38) ring(c, x, y + 29, 42 * clamp((p - 0.38) * 4), color, 3, 0.25);
      for (let i = 0; i < (powder ? 38 : 16); i++) {
        const u = clamp((p - 0.1 - i * 0.013) * 2.5);
        if (!u) continue;
        const a = phase + i * 2.4;
        const d = (powder ? 35 : 25) * Math.sin(u * 2.15);
        const X = ox + (x - ox) * u + d * Math.cos(a + p * 4),
          Y = oy + (y - oy) * u + d * Math.sin(a + p * 4);
        if (powder) {
          ring(c, X, Y, 1 + (i % 3), i % 3 ? color : '#ffe89a', 0);
        } else if (rock) {
          const h = clamp((p - 0.27 - i * 0.014) * 2.55);
          if (!h) continue;
          const rx = x + Math.cos(a) * 33,
            ry = y + 33 - 63 * Math.sin(h * Math.PI);
          ring(c, rx, ry, 3 + (i % 5), '#633433', 0);
          ring(c, rx - 1, ry - 2, 2 + (i % 5), color, 0);
          line(c, rx - 3, ry - 3, rx, ry - 5, '#ffe6ac', 2);
        } else {
          c.save();
          c.translate(X, Y);
          c.rotate(a + p * 9);
          ring(c, 0, 0, leaf ? 7 : 5, leaf ? '#287d4b' : '#3984cd', 0, 0.52);
          ring(c, 0, -1, leaf ? 6 : 4, move === 80 || move === 572 ? '#ff95d0' : color, 0, 0.45);
          line(c, -4, 0, 5, 0, '#fff', 1);
          if (!leaf) star(c, 0, 0, 6, '#efffff');
          c.restore();
        }
      }
      break;
    }
    case 'wind':
    case 'mind':
    case 'sound':
      for (let i = 0; i < 5; i++) {
        const u = clamp((p - 0.12 - i * 0.05) * 2.4);
        if (!u) continue;
        const a = group === 'sound' ? (side ? 2 : -1.2) : phase + p * 8 + i;
        const span = group === 'mind' ? tau : group === 'sound' ? 1.5 : 4.5;
        const X = ox + (x - ox) * u,
          Y = oy + (y - oy) * u;
        ring(c, X, Y, 5 + u * 29, color, 3, group === 'wind' ? 0.4 : 1, a, span);
        ring(c, X, Y, 4 + u * 29, '#fff', 1, group === 'wind' ? 0.4 : 1, a, span);
      }
      break;
    case 'shadow': {
      if (impact > 0 && !miss) ring(c, x, y, 12 + impact * 31, '#c087ff', 3 * (1 - impact) + 0.1);
      const size = (5 + clamp(p * 4) * 12) * (1 - impact);
      ring(c, px, py, size + 1, color, 0);
      ring(c, px, py, size, '#251444', 0);
      for (let j = 0; j < 5; j++)
        ring(c, px, py, size * (0.45 + j * 0.21), j % 2 ? color : '#f390ff', 2, 0.9, p * 17 + j * 2, 3);
      star(c, px, py, size * 0.42, '#fff');
      break;
    }
    case 'beam':
      if (t > 0) {
        const width = 10 * Math.sin(p * Math.PI);
        line(c, ox, oy, px, py, color, width + 4);
        line(c, ox, oy, px, py, '#fff', width * 0.56);
        star(c, px, py, 13, color);
      }
      break;
    case 'blast':
      for (let j = 0; j < 9; j++) {
        const a = j * 2.4,
          r = clamp((p - 0.1 - j * 0.024) * 3);
        if (!r) continue;
        const X = ox + (x - ox) * t + Math.cos(a) * r * 31,
          Y = oy + (y - oy) * t + Math.sin(a) * r * 31;
        ring(c, X, Y, 22 * r, '#de4233', 0);
        ring(c, X, Y, 18 * r, '#ffaf32', 0);
        ring(c, X, Y, 11 * r, '#fffaac', 0);
      }
      break;
    case 'heal':
    case 'boost':
    case 'drain': {
      const healing = group === 'heal' || group === 'drain';
      if (healing) color = '#66ffad';
      for (let i = 0; i < 16; i++) {
        const u = clamp((p - 0.018 * i) * 1.7);
        const a = i * 2.4 + phase + p * 3;
        if (group === 'drain') {
          ring(c, x - dx * u, y - dy * u + Math.sin(a) * Math.sin(Math.PI * u) * 24, 2 + (i % 3), color, 0);
        } else {
          const X = sx + Math.cos(a) * 30,
            Y = sy + 31 - u * 67;
          if (!healing) line(c, X, Y, X, Y + 14, color, 2);
          star(c, X, Y, 2 + (i % 3), i % 2 ? color : '#fff');
        }
      }
      ring(c, sx, sy + 28 - 24 * p, 30, color, 2, 0.25);
      break;
    }
    case 'slash':
      if (impact > 0.4) break;
      for (let j = -1; j <= 1; j++) {
        const u = clamp((p - 0.25 - j * 0.05) * 3.7);
        if (!u) continue;
        const X = x + dir * (j * 10 + 23),
          Y = y - 28 + j * 3;
        line(c, X, Y, X - dir * 47 * u, Y + 56 * u, color, 5);
        line(c, X, Y, X - dir * 47 * u, Y + 56 * u, '#fff', 2);
      }
      break;
    case 'bite':
      if (t > 0.25)
        for (const sign of [-1, 1]) {
          const gap = 30 - 26 * t;
          for (let j = -2; j <= 2; j++) {
            const X = x + j * 10,
              Y = y + sign * (gap + 10 - Math.abs(j) * 2);
            line(c, X, Y, X + 5, Y - sign * 10, '#fff', 3);
            line(c, X + 5, Y - sign * 10, X + 10, Y, '#fff', 3);
          }
        }
      break;
    case 'taunt':
      for (let j = -1; j <= 1; j++) {
        const X = x + j * 14,
          Y = y - 17 - 13 * t + Math.abs(j) * 4;
        line(c, X, Y, X + j * 4, Y - 10, color, 4);
        star(c, X, Y + 6, 2, '#fff');
      }
      break;
    case 'punch':
    case 'dash':
      if (t > 0 && !impact)
        for (let j = -3; j <= 3; j++) {
          const d = group === 'dash' ? 0.42 : 0.19;
          line(c, px - dx * d, py - dy * d + j * 5, px, py + j * 4, j % 2 ? color : '#fff', j ? 2 : 4);
        }
      if (group === 'punch' && t > 0.35) ring(c, px, py, 6 + impact * 22, color, 4);
      break;
  }
  if (damage && !miss && !charge && impact > 0) {
    // 命中点固定在碰撞处，角色从光环中被击退。重击的亮芯和放射线更长。
    const force = step.impact.shake;
    const flash = flags & 8 ? '#ffd453' : '#fff';
    burst(c, x, y, impact, color, 10 + 3 * force);
    if (impact < 0.58) {
      const radius = (12 + force * 3) * (1 - impact);
      ring(c, x, y, (11 + force * 2) * (1 + impact * 2), flash, 3 * (1 - impact));
      star(c, x, y, radius, '#fff');
      for (const sign of [-1, 1]) {
        const d = radius * 0.72;
        line(c, x - d, y - sign * d, x + d, y + sign * d, flash, 2);
      }
    }
  }
  c.restore();
}
