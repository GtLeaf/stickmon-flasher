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
  const style = step.visual?.style;
  const punch = style === 'punch';
  const group = step.flags & 4 ? 'boost' : punch ? 'punch' : style === 'dash' ? 'dash' : step.group;
  const release = 1 - smooth(t / 210);
  if (style === 'bounce') {
    const jump = Math.sin(Math.PI * clamp((time - step.actionAt - 150) / step.visual.launch));
    return [0, -23 * jump, dir * 8 * jump];
  }
  if (style === 'dive') {
    const lift = smooth((t + 250) / 135) - smooth((t + 115) / 115);
    return [
      dir * 32 * smooth((t + 120) / 120) * release,
      -30 * lift + 5 * release * smooth((t + 55) / 55),
      dir * 11 * lift,
    ];
  }
  if (group === 'boost' || group === 'heal' || step.move === 150) {
    const lift = Math.sin(Math.PI * clamp((time - step.actionAt) / (step.flags & 4 ? 640 : 610)));
    return [0, -9 * lift, 0];
  }
  if (step.move === 89) {
    const jump = smooth((t + 310) / 200) - smooth((t + 110) / 110);
    return [0, -18 * jump + 5 * smooth((t + 60) / 60) * release, 0];
  }
  if (step.firstKickAt != null && time < step.secondKickAt) {
    const beat = time - step.firstKickAt;
    const jab = smooth((beat + 100) / 100) - smooth(beat / (step.secondKickAt - step.firstKickAt));
    return [dir * 16 * jab, -5 * jab, dir * 5 * jab];
  }
  if (reach[group]) {
    const windup = step.firstKickAt == null ? smooth((t + 200) / 100) : 0;
    const strike = clamp(1 + t / (step.firstKickAt == null ? 100 : step.contact - step.secondKickAt)) ** 2;
    const lean = (strike * 7 - windup * 2) * dir * release;
    const distance = punch || step.visual?.style === 'kick' ? 28 : reach[group];
    const x = (distance * strike - 8 * windup * (1 - strike)) * dir * release;
    const y = (4 * windup - (group === 'slash' ? 14 : 6) * strike * dir) * release;
    return [x, y, lean];
  }
  if (group === 'drain') {
    return [dir * (7 * smooth((t + 160) / 160) - 11 * out(t / 90)) * release, 0, 0];
  }
  if (step.visual?.style === 'orb') {
    // 聚能阶段后仰，球离手时前倾，随后回到原位。
    const { launch, release } = step.visual;
    const at = t + launch * (1 - release);
    const lean =
      -6 * smooth((t + launch) / (launch * release - 30)) +
      15 * smooth((at + 30) / 60) -
      9 * smooth((at - 30) / (launch * (1 - release) - 30));
    return [dir * lean, 0, dir * lean * 0.45];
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
  if (side !== step.side && step.strikes && t < 0) {
    const beat = step.strikes.findLast((at) => at <= time);
    if (beat != null) {
      const pulse = Math.sin(Math.PI * clamp((time - beat) / (step.strikes[1] - step.strikes[0])));
      x = (side ? 1 : -1) * 5 * pulse;
      y = -2 * pulse;
      tilt = x * 0.5;
    }
  }
  if (side !== step.side && step.firstKickAt != null && t < 0) {
    const beat = time - step.firstKickAt;
    const push = out(beat / 40) * (1 - smooth((beat - 40) / 85));
    x = (side ? 1 : -1) * 6 * push;
    y = -3 * push;
    tilt = x * 0.5;
  }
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
