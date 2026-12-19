// 读取离线编译的 Essentials v22 图集与绘制指令。只用录像时间，不启动额外的动画时钟。
import pack from './battle-v22.json' with { type: 'json' };
import { CONTACT_FRAME } from './battle-replay.mjs';

const root = '/assets/battle-fx/v22/';
let atlas, programs, loading, scratch, maskLayer, band;
const clamp = (n) => Math.min(1, Math.max(0, n));

async function readPrograms() {
  const response = await fetch(root + pack.tracks);
  if (!response.ok) throw new Error('动画文件不可用');
  const bytes = new Uint8Array(await response.arrayBuffer());
  // 静态站或代理可能已经解压。
  if (bytes[0] !== 31) return JSON.parse(new TextDecoder().decode(bytes));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).json();
}
export function loadV22() {
  if (loading) return loading;
  const image = new Image();
  image.src = root + pack.atlas;
  loading = Promise.allSettled([image.decode(), readPrograms()]).then(([art, tracks]) => {
    if (art.status === 'fulfilled') atlas = image;
    if (tracks.status === 'fulfilled') programs = tracks.value;
    if (!atlas || !programs) loading = null;
    return Boolean(atlas && programs);
  });
  return loading;
}

// 调色使用独立小画布，避免染到战场和已经落下的粒子。
function stamp(c, name, x, y, width, height, angle, frame, tint, alpha = 1) {
  const [left, sy, w, h, count] = pack.rects[name];
  const sx = left + (Math.abs(frame) % count) * w;
  let image = atlas;
  if (tint) {
    if (!scratch) {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 514;
      scratch = canvas.getContext('2d');
    }
    scratch.clearRect(0, 0, w + 2, h + 2);
    scratch.drawImage(atlas, sx, sy, w, h, 0, 0, w, h);
    scratch.globalCompositeOperation = 'source-atop';
    scratch.fillStyle = '#' + tint;
    scratch.fillRect(0, 0, w, h);
    scratch.globalCompositeOperation = 'source-over';
    image = scratch.canvas;
  }
  c.save();
  c.globalAlpha *= clamp(alpha);
  c.translate(Math.round(x), Math.round(y));
  c.imageSmoothingEnabled = false;
  c.rotate(angle);
  c.scale(Math.sign(width), Math.sign(height));
  const W = Math.abs(width),
    H = Math.abs(height);
  c.drawImage(
    image,
    image === atlas ? sx : 0,
    image === atlas ? sy : 0,
    w,
    h,
    -W / 2,
    name.endsWith('[bottom]') ? -H : -H / 2,
    W,
    H,
  );
  c.restore();
}

export function drawMotif(c, key, x, y, r, tint, angle) {
  const name = pack.motifs[key];
  if (!atlas || !name) return false;
  const [, , w, h] = pack.rects[name];
  const size = (r * 2.6) / Math.max(w, h);
  stamp(c, name, x, y, w * size, h * size, angle, 0, tint.slice(1, 7) + '72');
  return true;
}

// 首段与收尾分别映射到命中前后。命中顿帧始终停在同一条绘制指令。
export function v22Frame(step, p, table = atlas ? programs : null) {
  if (!table || !step.success || p >= 0.92 || (!step.freeze && !step.visual?.status)) return null;
  const program = (step.side && table[step.move + 'r']) || table[step.move];
  if (!program) return null;
  const { hit, frames, actors } = program;
  let t = clamp(p / CONTACT_FRAME);
  let index;
  if (step.move === 24) {
    const first = step.visual.first;
    // 单次命中只播放第二脚。
    index =
      step.firstKickAt == null ? 7 + 3 * t : t < first ? (3 * t) / first : 3 + (7 * (t - first)) / (1 - first);
  } else if (step.strikes) {
    const phase = t * step.strikes.length;
    index = t === 1 ? hit : hit * (phase % 1);
    if (phase >= 1 && phase % 1 < 0.25) index = hit;
  } else index = hit * t;
  if (p >= CONTACT_FRAME) {
    const start = CONTACT_FRAME + (step.freeze ? 0.035 : 0);
    index = hit + (frames.length - 1 - hit) * clamp((p - start) / (0.92 - start));
  }
  index = Math.round(index);
  return { index, commands: frames[index], actors };
}

export function v22Pose(frame, step, side) {
  const role = side === step.side ? 'User' : 'Target';
  const pose = frame?.actors[role]?.[1][frame.index];
  if (!pose) return null;
  const [x, y, w, h, angle, alpha, color] = pose;
  return {
    x: x * (step.side ? -0.46 : 0.46),
    y: y * 0.46,
    w: w / 100,
    h: h / 100,
    angle: -angle,
    alpha: alpha / 255,
    brightness: color ? 1 + parseInt(color.slice(6), 16) / 510 : 1,
  };
}

function paintMask(c, image, mask, params, x, y, size) {
  if (!image?.naturalWidth || !mask || !params[8]) return;
  // 将流动的金属高光裁在当前角色轮廓内。
  maskLayer ??= document.createElement('canvas').getContext('2d');
  const layer = maskLayer,
    surface = layer.canvas;
  if (surface.width !== size) surface.width = surface.height = size;
  layer.globalCompositeOperation = 'source-over';
  layer.clearRect(0, 0, size, size);
  layer.drawImage(image, 0, 0, size, size);
  layer.globalCompositeOperation = 'source-in';
  const [left, top, w, h] = pack.rects[mask];
  const offset = ((params[7] % w) / w) * size;
  band ??= document.createElement('canvas');
  if (band.width !== size) band.width = band.height = size;
  const bandCtx = band.getContext('2d');
  bandCtx.clearRect(0, 0, size, size);
  for (const leftEdge of [-offset, size - offset])
    bandCtx.drawImage(atlas, left, top, w, h, leftEdge, 0, size, size);
  layer.drawImage(band, 0, 0);
  c.save();
  c.globalAlpha *= clamp(params[8] / 255);
  c.drawImage(surface, x - size / 2, y - size / 2);
  c.restore();
}

export function drawV22(c, step, frame, figures, sx, sy, tx, ty) {
  if (!frame) return false;
  const dir = step.side ? -1 : 1;
  for (const [name, focus, x, y, zoomX, zoomY, degrees, opacity, cell, color] of frame.commands) {
    const bg = focus === 'Background';
    let X, Y;
    if (bg) {
      X = 120;
      Y = 108 + y * 0.33;
    } else if (focus === 'Midground') {
      X = 120 + (x - 256) * 0.47;
      Y = 108 + (y - 192) * 0.47;
    } else if (focus === 'UserAndTarget' || focus === 'UserAndOtherSide') {
      // PBS 中使用者到目标约为 (200,-200)。网页远近两端的纵横比例不同。
      X = sx + ((tx - sx) * x) / 200;
      Y = sy + ((ty - sy) * y) / -200;
    } else {
      const user = focus.startsWith('User');
      X = (user ? sx : tx) + x * 0.47 * dir;
      Y = (user ? sy : ty) + y * 0.47;
    }
    // 原版由事件脚本补充的跟随位移，不在网页执行 Ruby。
    if (step.move === 399 && name === 'blast glow') {
      const k = clamp(frame.index / 12);
      X = sx + (tx - sx) * k + dir * x * 0.47 * (1 - 0.94 * k);
      Y = sy + (ty - sy) * k + y * 0.47 * (1 - 0.86 * k);
    }
    if (step.move === 247 && focus === 'Midground') {
      const k = clamp((frame.index - 34) / 6);
      X += (tx - 120) * k;
      Y += (ty - 108) * k;
    }
    const alpha = opacity / 255;
    if (name === 'USER' || name === 'TARGET') {
      const side = name === 'USER' ? step.side : 1 - step.side;
      const image = figures?.[side]?.firstElementChild;
      if (image?.naturalWidth) {
        const size = side ? 96 : 115;
        c.save();
        c.globalAlpha *= clamp(alpha) * 0.65;
        c.drawImage(
          image,
          X - (size * zoomX) / 200,
          Y - (size * zoomY) / 200,
          (size * zoomX) / 100,
          (size * zoomY) / 100,
        );
        c.restore();
      }
      continue;
    }
    const [, , w, h] = pack.rects[name];
    const scale = bg ? 0.57 : 0.47;
    stamp(
      c,
      name,
      X,
      Y,
      ((w * zoomX) / 100) * scale * (bg ? 1 : dir),
      ((h * zoomY) / 100) * scale,
      (-degrees * dir * Math.PI) / 180,
      cell,
      color,
      bg ? alpha * 0.44 : alpha,
    );
  }
  for (const [role, [mask, poses]] of Object.entries(frame.actors)) {
    if (!mask) continue;
    const user = role === 'User',
      side = user ? step.side : 1 - step.side;
    paintMask(
      c,
      figures?.[side]?.firstElementChild,
      mask,
      poses[frame.index],
      user ? sx : tx,
      user ? sy : ty,
      side ? 96 : 115,
    );
  }
  return true;
}
