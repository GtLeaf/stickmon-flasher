// 图集可用时使用原贴图，否则回退到以半径 10 为基准的矢量图形。
import { drawMotif } from './battle-v22.mjs';
import { line, ring, star, tau } from './battle-fx-shapes.mjs';

export function polygon(c, color, points) {
  c.fillStyle = color;
  c.beginPath();
  c.moveTo(points[0], points[1]);
  for (let i = 2; i < points.length; i += 2) c.lineTo(points[i], points[i + 1]);
  c.fill();
}
export function flare(c, x, y, r, n, color, angle = 0, inner = 0.42) {
  const points = [];
  for (let j = 0; j < n * 2; j++) {
    const a = angle + (j * Math.PI) / n,
      d = j % 2 ? r * inner : r;
    points.push(x + Math.cos(a) * d, y + Math.sin(a) * d);
  }
  polygon(c, color, points);
}

const facets = {
  leaf: [-10, 7, -6, -3, 0, -7, 10, -9, 7, 2, 1, 7],
  ice: [-6, 0, 0, -12, 6, 0, 0, 11],
  shard: [-8, 9, -4, -4, 6, -11, 7, 4, 1, 9],
  thorn: [-10, -3, 12, 0, -10, 4, -5, 0],
  rocket: [-12, -6, 0, -6, 12, 0, 0, 6, -12, 6, -5, 0],
  stone: [-9, -3, -3, -9, 6, -7, 10, 2, 4, 9, -7, 7],
  boulder: [-10, -4, -5, -10, 5, -10, 11, -3, 10, 7, 2, 10, -9, 8],
  shield: [-9, -7, 0, -10, 9, -7, 8, 3, 0, 11, -8, 3],
  fang: [-7, -9, 7, -9, 4, 1, 0, 11, -4, 2],
  arrow: [0, -11, 10, 0, 4, 0, 4, 8, -4, 8, -4, 0, -10, 0],
  bolt: [0, -11, 8, -11, 2, -2, 8, -2, -6, 12, -2, 2, -8, 2],
  fire: [-9, 1, -6, -7, -3, -2, 1, -12, 6, -4, 6, -7, 10, 2, 5, 9, -5, 9],
  feather: [-8, 6, -6, -2, -1, -7, 8, -10, 9, -4, 4, 0, 7, 0, 1, 5, -4, 5, -3, 7],
  heart: [0, 9, -9, 0, -9, -6, -5, -9, 0, -5, 5, -9, 9, -6, 9, 0],
  ghost: [-9, 9, -9, -1, -6, -8, 0, -10, 7, -7, 9, -2, 9, 9, 4, 6, 0, 9, -5, 5],
  blade: [-10, 8, -4, -1, 10, -9, 5, 0, -2, 5],
  dragon: [-10, -10, 0, -5, 6, -9, 5, -3, 12, 2, 6, 5, 1, 3, 6, 9, -4, 7, -10, 1, -4, 0],
  claw: [-10, 7, -3, -4, 10, -10, 2, -2, -1, 5],
  wing: [-11, -7, 6, -2, 11, 6, 4, 8, -5, 6, -8, 2, -1, 3, -9, 0],
  drop: [0, -11, 7, 0, 7, 5, 3, 9, -3, 9, -7, 5, -7, 0],
  sword: [0, -13, 3, -8, 2, 3, 7, 3, 7, 5, 2, 5, 1, 11, -1, 11, -2, 5, -7, 5, -7, 3, -2, 3, -3, -8],
};
const ink = '#231936',
  white = '#fffdee';
const pigments = {
  fire: '#ff5121',
  leaf: '#81de51',
  petal: '#ff82b0',
  heart: '#ff6392',
  ghost: '#a85fe2',
  poison: '#c570ed',
  mud: '#b57545',
  sleep: '#a39dff',
  plus: '#64f2b2',
  ice: '#85e9ff',
  snow: '#dffaff',
  dust: '#e4b36d',
  sun: '#ffd447',
  moon: '#ffefaa',
  anger: '#f64532',
  bolt: '#ffcb1c',
  seed: '#a0eb4a',
  smoke: '#9289a4',
};

export function motif(c, name, x, y, r, tint, angle = 0) {
  if (r < 0.45) return;
  const color = pigments[name] || tint;
  if (drawMotif(c, name, x, y, r, color, angle)) return;
  c.save();
  c.translate(Math.round(x), Math.round(y));
  if (angle) c.rotate(angle);
  c.scale(r / 10, r / 10);
  const dot = (x, y, r, col, ratio = 1) => ring(c, x, y, r, col, 0, ratio);
  const bar = (x, y, X, Y, w, col = white) => line(c, x, y, X, Y, col, w);
  const poly = (points, col = color) => polygon(c, col, points);
  const path = facets[name];
  if (path) {
    c.save();
    c.scale(1.16, 1.16);
    poly(path, ink);
    c.restore();
    poly(path);
    switch (name) {
      case 'leaf':
      case 'feather':
      case 'blade':
      case 'claw':
        bar(-7, 5, 6, -6, 1.8);
        break;
      case 'ghost':
      case 'dragon':
        bar(-5, -3, -1, -1, 2.8, ink);
        bar(5, -3, 1, -1, 2.8, ink);
        break;
      case 'stone':
      case 'boulder':
        poly([-8, -3, -3, -8, 6, -7, 0, -3], '#fff9');
        poly([-6, 6, 3, 1, 7, -3, 7, 4, 3, 8], '#15102675');
        break;
      case 'heart':
      case 'drop':
        dot(-4, name === 'heart' ? -4 : 2, 2, white);
        break;
      case 'fire':
        poly([-5, 5, 0, -5, 5, 4, 2, 8, -2, 8], '#ffd73d');
        dot(0, 5, 2, white);
        break;
      case 'shield':
        poly([0, -7, 6, -5, 5, 2, 0, 7], white);
        break;
      case 'bolt':
      case 'arrow':
      case 'sword':
        bar(0, -6, 0, 0, 2);
        break;
      case 'thorn':
      case 'rocket':
        poly([-7, -2, 9, 0, -3, 0], white);
        break;
      default:
        poly(path.slice(0, 4).concat([0, 7, 0, 0]), '#fff9');
    }
  } else
    switch (name) {
      case 'fist':
      case 'palm': {
        const open = name === 'palm';
        dot(0, 3, 8, ink);
        dot(0, 3, 6.8, color);
        for (let i = 0; i < 4; i++) {
          const X = i * 4 - 6,
            Y = (open ? -9 : -5) + Math.abs(1 - i);
          bar(X, Y, X, 2, 5, ink);
          bar(X, Y, X, 1, 3, color);
          bar(X, Y, X, Y + 2, 3);
        }
        bar(-9, 1, -3, 6, 6, ink);
        bar(-9, 1, -3, 6, 4, color);
        break;
      }
      case 'bubble':
      case 'foam':
        dot(0, 0, 9, '#80dfff50');
        ring(c, 0, 0, 9, white, 1.5);
        ring(c, 0, 0, 7, color, 2, 1, 0, 2);
        dot(-3, -4, 2.2, white);
        if (name === 'foam') dot(6, 6, 4, white);
        break;
      case 'eye':
        poly([-13, 0, -5, -7, 5, -7, 13, 0, 5, 7, -5, 7], ink);
        poly([-10, 0, -4, -5, 4, -5, 10, 0, 4, 5, -4, 5], white);
        dot(0, 0, 5, color);
        dot(0, 0, 2.5, ink);
        dot(1, -2, 1, white);
        break;
      case 'sleep':
        for (const w of [5, 2.5]) {
          const shade = w === 5 ? color : white;
          bar(-7, -8, 7, -8, w, shade);
          bar(7, -9, -6, 8, w, shade);
          bar(-7, 7, 8, 7, w, shade);
        }
        break;
      case 'note':
        dot(-4, 5, 5, color, 0.75);
        bar(0, 6, 0, -10, 3);
        bar(-1, -9, 7, -6, 4, color);
        break;
      case 'question':
        ring(c, 0, -5, 5, color, 4, 1, Math.PI, Math.PI * 1.5);
        bar(0, -1, 0, 3, 3);
        dot(0, 8, 2, white);
        break;
      case 'anger':
        for (let i = 0; i < 4; i++) {
          bar(-2, -4, -4, -4, 3, color);
          bar(-4, -4, -6, -10, 3, color);
          c.rotate(tau / 4);
        }
        break;
      case 'snow':
      case 'web':
        for (let i = 0; i < 6; i++) {
          bar(0, 0, 0, -10, 1.7);
          bar(-3, -8, 0, -5, 1.4);
          bar(3, -8, 0, -5, 1.4);
          c.rotate(tau / 6);
        }
        if (name === 'web') ring(c, 0, 0, 7, color, 1.5);
        break;
      case 'plus':
        bar(-9, 0, 9, 0, 6, color);
        bar(0, -9, 0, 9, 6, color);
        bar(-7, 0, 7, 0, 2);
        bar(0, -7, 0, 7, 2);
        break;
      case 'moon':
        poly([3, -10, -4, -9, -9, -4, -9, 4, -3, 10, 6, 9, 10, 4, 2, 5, -3, 2, -3, -4], color);
        star(c, 5, -4, 3, white);
        break;
      case 'sun':
      case 'star':
      case 'spark':
      case 'blast':
        flare(
          c,
          0,
          0,
          11,
          name === 'star' ? 5 : name === 'spark' ? 4 : 9,
          color,
          -Math.PI / 2,
          name === 'sun' ? 0.7 : 0.42,
        );
        dot(0, 0, name === 'sun' ? 5 : 3, white);
        break;
      case 'streak':
      case 'flash':
        poly([-14, 0, 5, -3, 12, 0, 5, 3]);
        bar(-6, 0, 8, 0, 1.7);
        break;
      case 'vortex':
      case 'spiral':
      case 'psychic':
        for (let i = 0; i < 4; i++)
          ring(c, 0, 0, 2 + 2 * i, i % 2 ? color : white, 1.9, 1, i * Math.PI, Math.PI + 0.4);
        break;
      case 'prism':
        for (let i = 0; i < 3; i++) ring(c, 0, 0, 9 - 2 * i, ['#ff86d7', '#7affef', '#fff887'][i], 2, 1, 0, 4.8);
        break;
      case 'wind':
      case 'wave':
        for (let i = 0; i < 2; i++) ring(c, 0, 0, 9 - i * 4, i ? color : white, 2, 1, -2.3, 3.7);
        break;
      case 'ring':
      case 'shock':
      case 'shell':
        ring(c, 0, 0, 9, color, 2.4);
        ring(c, 0, 0, 7, white, 1, 1, 2, 2.6);
        if (name === 'shell') for (let i = -1; i <= 1; i++) bar(0, 6, i * 5, -5, 2);
        break;
      case 'dust':
      case 'smoke':
      case 'mud':
      case 'poison':
        dot(0, 1, 8, color);
        dot(-5, 3, 5, color);
        dot(4, -3, 5, color);
        dot(-2, -2, 4, '#fff6');
        if (name === 'poison') {
          dot(-3, 0, 2, ink);
          dot(3, 0, 2, ink);
          bar(-3, 6, 3, 6, 2, white);
        }
        break;
      case 'seed':
      case 'petal':
        dot(0, 0, 6, color, 1.55);
        dot(-2, -3, 2, white, 1.6);
        break;
    }
  c.restore();
}
