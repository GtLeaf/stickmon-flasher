// 每种轨迹接受同一组坐标和进度。t 只到接触点，u 从接触点继续到收尾。
import { clamp, line, ring, star, tau } from './battle-fx-shapes.mjs';
import { flare, motif, polygon } from './battle-motifs.mjs';

function melee(c, v) {
  const { style, ox, oy, x, y, d, t, u, n, r, color, icon } = v;
  const k = clamp((t - 0.2) / 0.8) ** 2;
  let X = ox + (x - ox) * k,
    Y = oy + (y - oy) * k;
  const heading = Math.atan2(y - oy, x - ox);
  if (style === 'dive') {
    X = x - d * 35 * (1 - k);
    Y = y - (1 - k) * Math.min(108, y - 14);
  } else if (style === 'upper') {
    Y += Math.sin(k * Math.PI) * 36;
  }
  if (style === 'smash' || style === 'upper') {
    const size = r * (0.52 + k * 0.93) * (1 - u);
    for (let i = 0; i < n; i++) {
      const a = (i / n) * tau + t * 3;
      const dist = (1 - k) * 22;
      icon(X + Math.cos(a) * dist, Y + Math.sin(a) * dist, size * (i ? 0.56 : 1), d * (k - 0.6));
    }
    if (n === 1) ring(c, X, Y, size + 3, color, 2, 1, t * 9, 4);
    return;
  }
  for (let i = 0; i < n; i++) {
    const h = (i - (n - 1) / 2) * 4,
      factor = 0.16 + (i % 3) * 0.11;
    if (style === 'spin') {
      const a = (i * tau) / n + t * 8 + u * 4;
      const radius = 14 + 10 * k + 18 * u;
      ring(c, X, Y, radius, color, 2, 0.75, a - 0.95, 0.9);
      icon(X + Math.cos(a) * radius, Y + Math.sin(a) * radius * 0.75, r * 0.6, a);
    } else {
      const dive = style === 'dive';
      const dx = dive ? 12 * d : (x - ox) * factor,
        dy = dive ? 42 : (y - oy) * factor;
      const ax = X + (dive ? h : 0),
        ay = Y + (dive ? 0 : h);
      line(c, ax - dx * k, ay - dy * k, ax, ay, i % 2 ? color : '#fffee8', i % 3 ? 1.4 : 3);
      if (i % 2 === 0) icon(ax - dx * k * 0.5, ay - dy * k * 0.5, r * 0.52, dive ? 1.2 : heading);
    }
  }
  if (style === 'dash' && v.motif !== 'streak') icon(X, Y, r, 0.3 * d);
}

function cut(c, v) {
  const { style, x, y, d, t, u, n, r, color, icon } = v;
  for (let i = 0; i < n; i++) {
    const cross = style === 'cross',
      sign = cross && i % 2 ? -1 : 1;
    const sweep = style === 'sweep';
    const a = clamp((t - 0.18 - (0.22 * i) / n) / 0.6);
    const offset = cross ? 0 : (i - (n - 1) / 2) * 7;
    c.save();
    c.translate(x, y + offset);
    c.rotate(sweep ? d * (i / n - 0.5) : -0.8 * sign * d);
    if (sweep) {
      ring(c, 0, 0, 14 + i * 4, color, 3, 0.72, Math.PI * (1 - a), 3.4 * a + 0.01);
      icon((a - 0.5) * 66, Math.sin(a * Math.PI) * (i % 2 ? -20 : 20), r * 0.75, sign * a * 3);
    } else {
      const end = (a - 0.5) * (42 + r * 2),
        start = -28 - r + u * 50;
      const width = r * 0.45 * (1 - u);
      polygon(c, color, [start, -1, end - 8, -width, end + 6, 0, end - 10, width]);
      line(c, start, 0, end, 0, '#fffceb', 2);
      icon(end, 0, r * 0.57, sign * 0.4);
    }
    c.restore();
  }
}

function grip(c, v) {
  const { style, x, y, ox, oy, d, t, u, n, r, color, icon } = v;
  if (style === 'jaw') {
    const gap = 8 + 25 * (1 - t * t) + u * 14;
    for (const s of [-1, 1]) {
      ring(c, x, y, 13 + gap, color, 4, 0.9, s === 1 ? 0.2 : Math.PI + 0.2, Math.PI - 0.4);
      for (let i = 0; i < n; i++) {
        const h = i - (n - 1) / 2;
        const X = x + h * 12,
          Y = y + s * (gap + 5 - Math.abs(h) * 2);
        motif(c, 'fang', X, Y, r, '#fffee8', s === 1 ? Math.PI : 0);
        if (v.motif !== 'fang') icon(X, Y + s * 8, r * 0.64, s * 0.32);
      }
    }
    return;
  }
  if (style === 'wrap') {
    for (let i = 0; i < n; i++) {
      const a = (i * tau) / n + t * 6;
      const radius = 42 - t * 18 + u * 12;
      const Y = y + 9 * (i - (n - 1) / 2);
      ring(c, x, Y, radius, color, 3, 0.38, a, 0.05 + t * 5.75);
      ring(c, x, Y, radius - 2, '#fff', 1, 0.38, a, 0.05 + t * 2);
      icon(x + Math.cos(a) * radius, Y + Math.sin(a) * radius * 0.38, r * 0.7, a);
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    let X = ox,
      Y = oy;
    for (let j = 1; j <= 16; j++) {
      const k = (j * t) / 16;
      const U = ox + (x - ox) * k,
        V = oy + (y - oy) * k + Math.sin(k * Math.PI) * (i % 2 ? 1 : -1) * 32 * d;
      line(c, X, Y, U, V, color, 6 - k * 4);
      line(c, X, Y, U, V, '#fffdbf', 1);
      X = U;
      Y = V;
    }
    icon(X, Y, r, d * t * 4);
  }
}

function projectiles(c, v) {
  const { style, ox, oy, x, y, d, t, u, n, r, color, icon } = v;
  const angle = Math.atan2(y - oy, x - ox);
  for (let i = 0; i < n; i++) {
    const h = (i + 0.5) / n - 0.5;
    const k = clamp((t - (0.24 * i) / n) / (1 - (0.24 * i) / n));
    const arc = Math.sin(k * Math.PI);
    let X = ox + (x - ox) * k,
      Y = oy + (y - oy) * k;
    if (style === 'fall') {
      X = x + h * (40 + n * 3) + d * (1 - k) * 18;
      Y = y - Math.min(100, y - 16) * (1 - k * k) - Math.abs(h) * 10;
      line(c, X, Y - 17, X, Y, color, 2);
    } else if (style === 'lob') {
      Y -= arc * (38 + Math.cos(i * 2) * 15);
      X += arc * h * 45;
    } else if (style === 'orbitShot') {
      const a = (i * tau) / n + t * 5,
        s = clamp((t - 0.48) / 0.52) ** 2;
      X = ox + (x - ox) * s + Math.cos(a) * 26 * (1 - s);
      Y = oy + (y - oy) * s + Math.sin(a) * 20 * (1 - s);
      ring(c, ox, oy, 24, color, 1, 0.8, a - 0.7, 0.65);
    } else if (style === 'float') {
      Y += Math.sin(k * 6 + i * 2) * 14 - arc * 22;
      X += Math.cos(i * 3) * arc * 13;
    } else {
      Y += arc * h * 82;
      line(c, X - 14 * d, Y + 8 * d, X, Y, color, 2);
    }
    icon(X, Y, r * (1 - u * 0.8) * (1 - 0.15 * (i % 3)), v.motif === 'thorn' ? angle : i * 0.42 + arc * d);
  }
}

function stream(c, v) {
  const { style, ox, oy, x, y, d, t, u, n, r, color, icon } = v;
  const beam = style === 'beam';
  const k = beam ? clamp((t - 0.35) / 0.65) : t;
  const X = ox + (x - ox) * k,
    Y = oy + (y - oy) * k;
  const width = r * (1 - u) * (0.85 + 0.15 * Math.sin(t * 28));
  if (!beam) {
    const core = v.motif === 'fire' ? '#ffbd32' : '#efffff';
    // 尾部细、前缘宽，水流和火舌不会断成一串悬空的小图标。
    line(c, ox, oy, X, Y, color, width * 1.2 + 0.1);
    line(c, ox, oy, X, Y, core, width * 0.6 + 0.1);
  } else {
    icon(ox, oy, width * 1.25, t * 4);
    for (const [w, col] of [
      [1.6, color + '55'],
      [1, color],
      [0.46, '#fffff2'],
    ])
      line(c, ox, oy, X, Y, col, Math.max(0.3, width * w));
  }
  for (let i = 0; i < n; i++) {
    const pos = i / n;
    const f = k * (1 - pos * (1 - u));
    const a = pos * 10 + t * 14;
    const spread = beam ? width * 0.66 : r * (0.25 + f * 0.67);
    const U = ox + (x - ox) * f + Math.sin(a) * spread * 0.45;
    const V = oy + (y - oy) * f + Math.cos(a) * spread;
    if (!beam) {
      const radius = width * (0.4 + 0.55 * f);
      ring(c, U, V, radius, color, 0);
      ring(c, U, V, radius * 0.55, v.motif === 'fire' ? '#ffcb43' : '#dfffff', 0);
      if (i % 3 === 0) icon(U + Math.cos(a) * r, V - radius * 0.68, radius * 0.72, d * 0.52);
    } else icon(U, V, width * 0.39, d * 0.52);
  }
  if (!beam) icon(X, Y, width * 1.14, d * 0.36);
  star(c, X, Y, width * 0.86, '#fff');
}

function currents(c, v) {
  const { style, ox, oy, x, y, d, t, u, n, r, color, icon } = v;
  for (let i = 0; i < n; i++) {
    const k = i / n,
      a = k * tau + (t + u) * 5;
    let X = ox + (x - ox) * t,
      Y = oy + (y - oy) * t;
    if (style === 'spiral') {
      const rad = (9 + 24 * k) * (0.65 + t * 0.35 + u * 0.5);
      ring(c, X, Y + 26 - 48 * k, rad, color, 1.8, 0.36, a, 3.3);
      X += Math.cos(a) * rad;
      Y += 26 - 48 * k + Math.sin(a) * rad * 0.36;
    } else if (style === 'gale' || style === 'mist') {
      const f = t * (0.65 + (0.35 * (i % 4)) / 3) + u * 0.18;
      X = ox + (x - ox) * f + Math.sin(i * 13 + t * 6) * 13;
      Y = oy + (y - oy) * f + (k - 0.5) * 74 + Math.sin(a * 2) * 6;
      if (style === 'gale') line(c, X - 26 * d, Y + 9 * d, X, Y, color, 2);
      else ring(c, X, Y, r * 1.5, color + '40', 0);
    } else {
      const f = clamp(t * (1 - k * 0.6) + u * k * 0.5);
      X = ox + (x - ox) * f;
      Y = oy + (y - oy) * f;
      const radius = (6 + r * f + k * 11) * (1 + u * 0.5);
      if (style === 'wave') {
        ring(c, X, Y, radius, color, 5, 1.25, Math.PI * 0.8, 4.6);
        Y -= radius;
        X += Math.cos(a) * 8;
      } else {
        ring(c, X, Y, radius, color, 3, 1, a, style === 'sound' ? 4.8 : tau);
        ring(c, X, Y, radius + 2, '#fff', 0.8, 1, a, 2.8);
        X += Math.cos(a) * radius;
        Y += Math.sin(a) * radius;
      }
    }
    icon(X, Y, r * (0.45 + 0.23 * Math.sin(i * 13 + 1) + 0.18 * t), a);
  }
}

function lightning(c, v) {
  const { style, ox, oy, x, y, t, u, n, r, icon } = v;
  for (let i = 0; i < n; i++) {
    const storm = style === 'storm',
      h = i - (n - 1) / 2;
    const X = storm ? x + h * 25 : ox,
      Y = storm ? 0 : oy;
    const f = storm ? clamp((t - 0.35) / 0.65) : t;
    const tx = X + (x - X) * f,
      ty = Y + (y - Y) * f;
    for (const [width, col] of [
      [r * 0.55, '#98530a'],
      [r * 0.34, '#ffd120'],
      [1.6, '#fff'],
    ]) {
      c.beginPath();
      c.moveTo(X, Y);
      for (let j = 1; j <= 12; j++) {
        const k = j / 12,
          phase = i * 7 + Math.floor((t + u) * 11);
        const zig = Math.sin(k * Math.PI) * (h * 16 + Math.sin(j * 4.2 + phase) * 11);
        c.lineTo(X + (tx - X) * k + zig, Y + (ty - Y) * k + zig * 0.86);
      }
      c.strokeStyle = col;
      c.lineWidth = width;
      c.stroke();
    }
    icon(storm ? X : tx, storm ? 10 : ty, r * 0.78, h * 0.55);
  }
}

function earth(c, v) {
  const { style, x, y, t, u, n, r, color, icon } = v;
  const Y = y + 27;
  ring(c, x, Y, 9 + t * 33 + u * 15, color, 2, 0.27);
  for (let i = 0; i < n; i++) {
    const a = (i * tau) / n;
    if (style === 'crack') {
      let X = x,
        V = Y;
      for (let j = 1; j <= 5; j++) {
        const k = (t * j) / 5;
        const U = x + Math.cos(a) * k * 60 + Math.sin(j * 7 + i) * 6;
        const Z = Y + Math.sin(a) * k * 29;
        line(c, X, V, U, Z, '#321922', 6 - j * 0.6);
        line(c, X, V, U, Z, '#ffb537', 2 - j * 0.23);
        X = U;
        V = Z;
      }
      icon(X, V - Math.sin(t * 2) * r, r * 0.54, a);
    } else {
      const X = x + (i - (n - 1) / 2) * 12;
      const h = t * t * (36 + Math.sin(i * 7 + 1) * 16) + u * 18;
      if (style === 'rise') {
        polygon(c, color, [X - 9, Y, X + 3, Y - h, X + 8, Y]);
        polygon(c, '#ffffffa8', [X - 9, Y, X + 3, Y - h, X - 2, Y - 2]);
      } else {
        line(c, X, Y, X, Y - h, color, 8);
        line(c, X, Y, X, Y - h, '#ffefbf', 2);
      }
      icon(X, Y - h, r * 0.76, 0.35 * Math.sin(i * 9));
    }
  }
}

function radiate(c, v) {
  const { style, sx, sy, x, y, t, u, n, r, color, icon } = v;
  const boom = style === 'blast',
    dist = Math.hypot(x - sx, y - sy) || 42;
  const radius = dist * t * t + 35 * u;
  if (boom) {
    flare(c, sx, sy, (12 + t * 48) * (1 - u), 13, '#ff602d', t, 0.63);
    flare(c, sx, sy, (9 + t * 36) * (1 - u), 12, '#ffef99', -t);
  }
  ring(c, sx, sy, radius, color, 3);
  ring(c, sx, sy, radius * 0.92, '#fff', 1);
  for (let i = 0; i < n; i++) {
    const a = Math.atan2(y - sy, x - sx) + (tau * i) / n;
    const X = Math.cos(a) * radius,
      Y = Math.sin(a) * radius;
    line(c, sx + X * 0.62, sy + Y * 0.62, sx + X, sy + Y, color, 2);
    icon(sx + X, sy + Y, r * (0.65 + t * 0.4), a);
  }
}
function gaze(c, v) {
  const { ox, oy, x, y, t, u, n, r, color, icon } = v;
  const k = clamp((t - 0.28) / 0.72);
  for (const sign of [-1, 1]) {
    const X = ox + sign * 11,
      Y = oy - 10;
    motif(c, 'eye', X, Y, 11 * (1 - u), color, sign * -0.32);
    line(c, X, Y, X + (x - X) * k, Y + (y - Y) * k, color, 1.5);
  }
  for (let i = 0; i < n; i++) {
    const a = (tau * i) / n + t * 2,
      rad = (1 - k) * 38 + 13 + u * 20;
    icon(x + Math.cos(a) * rad, y + Math.sin(a) * rad, k * r * 0.86, v.motif === 'spiral' ? a * 2 : 0);
  }
}
function drain(c, v) {
  const { step, sx, sy, x, y, t, u, n, r, color, icon } = v;
  const returnToActor = step.freeze ? u : 0;
  for (let i = 0; i < n; i++) {
    const a = (tau * i) / n + t * 4,
      dist = (44 - 29 * t) * (1 - returnToActor);
    const k = clamp(returnToActor * 1.4 - (0.35 * i) / n);
    const X = x + (sx - x) * k + Math.cos(a) * dist,
      Y = y + (sy - y) * k + Math.sin(a) * dist - 32 * Math.sin(k * Math.PI);
    ring(c, X, Y, r + 2, color + '66', 0);
    icon(X, Y, r, a);
  }
  if (step.hp[step.side] > step.before[step.side] && returnToActor > 0.5)
    motif(c, 'plus', sx, sy - 26 * returnToActor, 11, '#67ffa5');
}
function surround(c, v) {
  const { style, x, y, t, u, n, r, color, icon } = v;
  const p = t + 0.52 * u;
  if (style === 'shield') {
    const h = 24 + 10 * t;
    ring(c, x, y, h, color + '33', 0);
    ring(c, x, y, h, color, 2, 1, -Math.PI / 2, t * tau);
  }
  for (let i = 0; i < n; i++) {
    const a = (i * tau) / n + p * (style === 'shield' ? 0.5 : 4);
    let radius = style === 'absorb' ? 48 * (1 - t) + 6 : 28 + 6 * t;
    let X = x + Math.cos(a) * radius,
      Y = y + Math.sin(a) * radius;
    if (style === 'aura') {
      Y = y + 24 - ((p * 0.74 + i / n) % 1) * 69;
      X = x + Math.cos(i * 7.3 + p) * 27;
      star(c, X, Y + 11, 3, '#fff');
    } else if (style === 'echo') {
      X = x + (i % 2 ? 1 : -1) * (i < 2 ? 22 : 38) * Math.sin(p * 3.1);
      Y = y + Math.cos(a) * 9;
      line(c, X, Y, x, Y, color + '66', 5);
    } else if (style === 'orbit' || style === 'absorb') {
      Y = y + Math.sin(a) * radius * 0.55 + 10 - 18 * t;
      ring(c, x, y + 10 - 18 * t, radius, color, 1, 0.55, a - 1, 0.8);
    }
    icon(X, Y, r * (0.75 + 0.18 * Math.sin(a)), style === 'orbit' ? Math.cos(a) * 0.5 : 0);
  }
}
function sky(c, v) {
  const { x, y, t, u, n, r, color, icon } = v;
  const top = y - 51;
  icon(x, top, r * (0.6 + 0.5 * t));
  for (let i = 0; i < n; i++) {
    const h = (i + 0.5) / n - 0.5;
    const X = x + h * 60 * t,
      Y = top + 58 * t + 18 * u;
    line(c, x + h * 14, top + 6, X, Y, i % 2 ? color : '#fff9aa', i % 2 ? 2 : 1);
    star(c, X, Y, 2 + (i % 3), '#fff');
  }
}
function bounce(c, v) {
  const { x, y, t, u, n, r, color, icon } = v;
  ring(c, x, y + 25, 14 + t * 17 + u * 10, color, 2, 0.24);
  for (let i = 0; i < n; i++) {
    const h = (i + 0.5) / n - 0.5;
    icon(x + h * 90 * t, y + 24 - (36 + 12 * Math.cos(i * 5)) * Math.sin(t * Math.PI), r * 0.72, h * 2);
  }
}

export const trajectories = {
  dash: melee,
  dive: melee,
  spin: melee,
  smash: melee,
  upper: melee,
  slash: cut,
  cross: cut,
  sweep: cut,
  jaw: grip,
  wrap: grip,
  whip: grip,
  fall: projectiles,
  lob: projectiles,
  volley: projectiles,
  float: projectiles,
  orbitShot: projectiles,
  jet: stream,
  beam: stream,
  spiral: currents,
  gale: currents,
  mist: currents,
  sound: currents,
  pulse: currents,
  wave: currents,
  arc: lightning,
  storm: lightning,
  crack: earth,
  rise: earth,
  column: earth,
  nova: radiate,
  blast: radiate,
  gaze,
  drain,
  absorb: surround,
  orbit: surround,
  aura: surround,
  echo: surround,
  shield: surround,
  sky,
  bounce,
};
