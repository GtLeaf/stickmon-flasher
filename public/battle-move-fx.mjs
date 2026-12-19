// 专属招式使用录像进度，随机感来自固定的角度和相位。命中停顿时粒子也会一起停住。
import { trajectories } from './battle-trajectories.mjs';
import { clamp, tau, line, ring, star } from './battle-fx-shapes.mjs';

// 同一张小图按顺序存放火拳、电拳和鞋底，仅首次用到时加载。
let atlas;
export function prepareStamps(frames) {
  if (atlas || !frames.some((step) => step.visual?.stamp != null)) return;
  atlas = new Image();
  atlas.src = '/assets/battle-fx/strikes.png';
}
function stamp(c, index, x, y, dir, scale, tilt) {
  if (!atlas?.naturalWidth) return;
  c.save();
  c.translate(Math.round(x), Math.round(y));
  c.rotate(tilt * dir);
  c.scale(dir, 1);
  c.imageSmoothingEnabled = false;
  const half = Math.round(8 * scale);
  c.drawImage(atlas, index * 16, 0, 16, 16, -half, -half, 2 * half, 2 * half);
  c.restore();
}

// 电弧先画外沿再画白芯，按相位改变折点，避开中心拳印。
function arcs(c, x, y, r, phase) {
  const tick = Math.floor(phase * 9);
  for (let i = 0; i < 9; i++) {
    const a = ((i + 0.14) * tau) / 9 + 0.1 * Math.sin(i + tick);
    const length = r * (0.78 + 0.22 * Math.sin(i * 13 + tick));
    const dx = Math.cos(a) * length,
      dy = Math.sin(a) * length;
    for (const width of [3, 1]) {
      c.beginPath();
      c.moveTo(x, y);
      for (let k = 1; k <= 6; k++) {
        const wobble = k === 6 ? 0 : Math.sin(i * 7 + tick + k * 2.8) * 0.115;
        c.lineTo(x + (dx * k) / 6 - dy * wobble, y + (dy * k) / 6 + dx * wobble);
      }
      c.strokeStyle = width === 3 ? '#ffb917' : '#ffffe6';
      c.lineWidth = width;
      c.stroke();
    }
    if (i % 3 === 0) star(c, x + dx, y + dy, 2, '#fffada');
  }
}

function flames(c, x, y, r, phase) {
  for (let i = 0; i < 15; i++) {
    const a = i * 2.4 + phase * 0.58;
    const radius = r * (0.45 + 0.26 * Math.cos(i * 9));
    const X = x + Math.cos(a) * radius,
      Y = y + Math.sin(a) * radius - 10 * phase;
    const size = (0.8 + 0.2 * Math.cos(i * 13 + phase * 19)) * r * 0.22;
    const bend = Math.sin(phase * 12 + i) * size;
    for (const [k, color] of [
      [1, '#e63213'],
      [0.72, '#ff9413'],
      [0.43, '#fff39a'],
    ]) {
      const w = size * k;
      c.fillStyle = color;
      c.beginPath();
      c.moveTo(X - w, Y);
      c.lineTo(X - 0.62 * w, Y - 1.6 * w);
      c.lineTo(X - 0.28 * w, Y - w);
      c.lineTo(X + k * bend, Y - 3 * w);
      c.lineTo(X + w, Y - 0.46 * w);
      c.lineTo(X + 0.42 * w, Y + 0.54 * w);
      c.lineTo(X - 0.45 * w, Y + 0.51 * w);
      c.fill();
    }
    star(c, x + Math.cos(a) * r, y + Math.sin(a) * r - 14 * phase, 1 + (i % 2), '#ffbd39');
  }
}

function punch(c, { step, ox, oy, x, y, d: dir, t: travel, impact }) {
  const electric = step.move === 9;
  const edge = electric ? '#ffbf14' : '#f64b19';
  const light = electric ? '#fffce6' : '#fff6a6';
  const { release } = step.visual;
  const advance = clamp((travel - release) / (1 - release)) ** 2;
  const X = ox + (x - ox) * advance,
    Y = oy + (y - oy) * advance;
  const power = clamp(2 * travel) * (1 - impact);
  if (!power) return;
  c.fillStyle = electric ? '#120e3c45' : '#3a091136';
  c.fillRect(0, 0, 240, 216);
  if (advance > 0 && advance < 1) {
    for (let i = -2; i <= 2; i++) {
      const tail = advance * (0.5 + 0.06 * Math.abs(i));
      line(c, ox + (x - ox) * tail, oy + (y - oy) * tail + i * 5, X, Y + i * 4, i % 2 ? edge : light, 3);
    }
  }
  const extent = (24 + advance * 8 + Math.sqrt(impact) * (46 + step.impact.shake * 2)) * power;
  if (impact) ring(c, X, Y, 14 + impact * 49, light, 3 * (1 - impact));
  if (electric) arcs(c, X, Y, extent, travel + impact);
  else flames(c, X, Y, extent, travel + impact);
  const scale =
    clamp((travel - 0.18) * 3) *
    (1.6 + 0.6 * advance + 0.55 * Math.sin(impact * Math.PI * 2)) *
    clamp((0.7 - impact) * 4);
  if (scale > 0.5) stamp(c, step.visual.stamp, X, Y, dir, scale, -0.45 + advance * 0.25);
}

// 先让粒子沿螺线收拢，再让暗核带着残影飞出。命中时外壳破成两圈烟团。
function shadow(c, { step, ox, oy, x, y, d: dir, t: travel, impact }) {
  const { release } = step.visual;
  const charge = clamp(travel / release);
  const flight = clamp((travel - release) / (1 - release)) ** 1.5;
  const X = ox + (x - ox) * flight,
    Y = oy + (y - oy) * flight;
  c.fillStyle = '#190a394f';
  c.fillRect(0, 0, 240, 216);
  for (let i = 0; i < 12; i++) {
    const a = i * 2.4 + charge * 2;
    if (charge < 1) {
      const r = (1 - charge) * (24 + i * 2) + 8;
      star(c, ox + Math.cos(a) * r, oy + Math.sin(a) * r, 1 + (i % 3), '#f7b6ff');
    }
    if (flight > 0 && impact < 0.5) {
      const d = ((i + 1) / 24) * flight;
      ring(
        c,
        X - (x - ox) * d,
        Y - (y - oy) * d + Math.sin(i * 2 + travel * 8) * 4,
        (12 - i) * (0.7 - impact),
        '#903ae685',
        0,
      );
    }
  }
  if (impact) {
    const spread = Math.sqrt(impact) * (44 + step.impact.shake * 2);
    ring(c, x, y, spread + 10, '#fdadff', 3 * (1 - impact), 0.82);
    for (let i = 0; i < 20; i++) {
      const a = i * 2.4 + impact * 0.8,
        d = spread * (1 + 0.28 * Math.cos(i * 7));
      const u = x + Math.cos(a) * d,
        v = y + Math.sin(a) * d - 15 * impact;
      const size = (7 + (i % 6)) * (1 - impact);
      ring(c, u, v, size + 1, '#321150', 0);
      ring(c, u, v - 2, size, i % 2 ? '#8839be' : '#63278f', 0);
      star(c, u + size, v - size, 1 + (i % 3), '#ffc0fb');
    }
  }
  const r = (4 + charge * 15) * clamp(1.3 - impact * 3.2);
  if (!r) return;
  ring(c, X, Y, r + 2, '#220e3b', 0);
  ring(c, X, Y, r, '#b342cd', 0);
  ring(c, X, Y, r * 0.82, '#230e39', 0);
  for (let j = 0; j < 6; j++) {
    const a = travel * dir * 9 + (j * tau) / 6;
    ring(c, X, Y, r * (0.97 + 0.09 * Math.sin(3 * a)), j % 2 ? '#fa7adb' : '#8641ff', 3, 1, a, 1.12);
    ring(c, X, Y, r * 0.57, '#662671', 2, 1, -a, 0.68);
  }
  star(c, X - r * 0.26, Y - r * 0.31, r * 0.24, '#fff2fe');
}

// 第一脚的冲击波还未完全消失，第二脚就开始抬起，避免两段之间出现空帧。
function doubleKick(c, { step, ox, oy, x, y, d: dir, t: travel, impact }) {
  function strike(aim, phase, spread, first) {
    const X = x - aim * 7,
      Y = y + (first ? 7 : -6);
    const lift = clamp(phase) ** 2;
    const u = ox + (X - ox) * lift,
      v = oy + (Y - oy) * lift - 18 * Math.sin(lift * Math.PI);
    if (spread > 0) {
      c.save();
      c.globalAlpha *= 1 - spread;
      const r = (first ? 26 : 34) * (0.72 + spread);
      for (let i = 0; i < 12; i++) {
        const a = (i * tau) / 12;
        const size = r * (i % 2 ? 0.64 : 1);
        c.fillStyle = i % 2 ? '#ff8932' : '#fff99c';
        c.beginPath();
        c.moveTo(u + r * 0.38 * Math.cos(a - 0.45), v + r * 0.38 * Math.sin(a - 0.45));
        c.lineTo(u + Math.cos(a) * size, v + Math.sin(a) * size);
        c.lineTo(u + r * 0.38 * Math.cos(a + 0.45), v + r * 0.38 * Math.sin(a + 0.45));
        c.lineTo(u, v);
        c.fill();
      }
      ring(c, u, v, r * 0.46, '#fffce1', 0);
      c.restore();
    } else {
      line(c, u - (X - ox) * 0.25 * lift, v - (Y - oy) * 0.25 * lift, u, v, '#ffd473', 3);
    }
    const scale = (first ? 1.7 : 2.3) * clamp(phase * 2) * clamp((0.9 - spread) * 2);
    if (scale > 0.5) stamp(c, step.visual.stamp, u, v, aim, scale, 0.45);
  }
  if (step.firstKickAt == null) return strike(dir, travel, impact, false);
  const { first, second } = step.visual;
  const spread = clamp((travel - first) / (second - first + 0.16));
  if (spread < 1) strike(-dir, travel / first, spread, true);
  if (travel >= second) strike(dir, (travel - second) / (1 - second), impact, false);
}

export const moveEffects = { ...trajectories, punch, kick: doubleKick, orb: shadow };
