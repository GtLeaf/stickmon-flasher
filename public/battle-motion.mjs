// 回放中的位移均为 CSS 像素。只读取录像快照，不参与伤害计算。
const clamp = (x) => Math.max(0, Math.min(1, x));
const out = (x) => 1 - (1 - clamp(x)) ** 3;
const smooth = (x) => clamp(x) ** 2 * (3 - 2 * clamp(x));
const impacts = [
  { freeze: 0, distance: 0, shake: 0 },
  { freeze: 40, distance: 5, shake: 1 },
  { freeze: 65, distance: 10, shake: 2 },
  { freeze: 85, distance: 16, shake: 3 },
  { freeze: 110, distance: 22, shake: 5 },
  { freeze: 130, distance: 26, shake: 6 },
];

export function impactFor(step, notes) {
  if (step.kind !== 0 || step.flags & 7 || !step.damage) return impacts[0];
  const target = 1 - step.side;
  if (!step.hp[target]) return impacts[5];
  if (step.flags & 8) return impacts[4];
  const rate = notes.find(([tag, side]) => tag === 'type' && side === target)?.[2] ?? 100;
  return impacts[rate > 100 ? 3 : rate < 100 ? 1 : 2];
}

const reach = { dash: 36, punch: 20, slash: 28, bite: 24 };
function attack(step, time) {
  if (step.kind !== 0 || step.flags & 2 || time < step.actionAt) return [0, 0, 0];
  const t = time - step.contact;
  const dir = step.side ? -1 : 1;
  const group = step.flags & 4 ? 'boost' : step.group;
  const release = 1 - smooth(t / 210);
  if (group === 'boost' || group === 'heal' || step.move === 150) {
    const lift = Math.sin(Math.PI * clamp((time - step.actionAt) / (step.flags & 4 ? 640 : 610)));
    return [0, -9 * lift, 0];
  }
  if (step.move === 89) {
    const jump = smooth((t + 310) / 200) - smooth((t + 110) / 110);
    return [0, -18 * jump + 5 * smooth((t + 60) / 60) * release, 0];
  }
  if (reach[group]) {
    const windup = smooth((t + 200) / 100);
    const strike = clamp((t + 100) / 100) ** 2;
    const lean = (strike * 7 - windup * 2) * dir * release;
    const x = ((reach[group] + 8) * strike - windup * 8) * dir * release;
    const y = (4 * windup - (group === 'slash' ? 14 : 6) * strike * dir) * release;
    return [x, y, lean];
  }
  if (group === 'drain') {
    return [dir * (7 * smooth((t + 160) / 160) - 11 * out(t / 90)) * release, 0, 0];
  }
  // 远程招式在弹体离手时后坐，到命中时已收势。
  const cast = time - step.actionAt - 150;
  const x =
    -5 * smooth((cast + 115) / 115) +
    13 * out(cast / 55) -
    16 * out((cast - 55) / 60) +
    8 * smooth((cast - 115) / 135);
  return [dir * x, 0, dir * x * 0.45];
}

export function battlePose(step, elapsed, side) {
  const age = elapsed - step.contact;
  const time = elapsed - Math.max(0, Math.min(age, step.freeze));
  const t = time - step.contact;
  const breath = Math.sin((step.motionStart + time) / 280 + side * Math.PI);
  let [x, y, tilt] = side === step.side ? attack(step, time) : [0, 0, 0];
  if (side !== step.side && step.freeze && t > 0) {
    const push = out(t / 130) * (1 - smooth((t - 130) / 180));
    x = (side ? 1 : -1) * step.impact.distance * push;
    y = -step.impact.distance * 0.28 * push;
    tilt = x * 0.32;
  }
  return { x, y, tilt, breath, shadow: 1 + 0.03 * breath - Math.max(0, -y) * 0.015 };
}

export function shakeAt(step, elapsed) {
  const t = elapsed - step.contact - step.freeze;
  const quake = step.move === 89;
  const span = quake ? 260 : 150;
  if (t < 0 || t >= span || !step.freeze) return [0, 0];
  const amount = step.impact.shake * (1 - t / span) * (Math.floor(t / 25) % 2 ? -1 : 1);
  return quake ? [0, amount] : [amount * (step.side ? -1 : 1), -amount * 0.45];
}

export function popupAt(age) {
  const scale = age < 75 ? 0.7 + 0.5 * out(age / 75) : 1.2 - 0.2 * smooth((age - 75) / 85);
  return { scale, y: 18 * (1 - out((age - 90) / 390)), opacity: age < 0 ? 0 : clamp((480 - age) / 130) };
}
