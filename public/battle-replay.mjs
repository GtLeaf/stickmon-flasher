// 只解读 v1 录像，不模拟回合。跳转时直接读取这一步的快照，未登场的替补可以是 null。
import { cues } from './battle-cues.mjs';

export const statuses = ['', '中毒', '剧毒', '麻痹', '睡眠', '灼伤', '冰冻'];
const byMove = new Map();
for (const [type, ids, strong, weak] of cues) {
  for (const id of ids) byMove.set(id, { type, strong, weak });
}

const groups = {
  dash: [33, 29, 34, 36, 37, 38, 98, 130, 205, 229, 332, 340, 364, 389, 416, 428, 442, 498, 537], // 冲撞与突进
  punch: [1, 5, 17, 21, 24, 183, 223, 276, 327, 395, 410, 418, 458, 609, 583], // 拳脚与连击
  slash: [10, 154, 163, 206, 210, 232, 337, 400, 404, 421, 440], // 爪击与斩击
  bite: [35, 44, 81, 122, 242, 305, 422, 423, 424], // 咬合与束缚
  fire: [7, 52, 53, 83, 257, 284, 394, 436, 481, 517], // 火焰
  water: [55, 56, 61, 145, 330, 352, 362, 401], // 水流与气泡
  electric: [9, 84, 85, 86, 87, 209, 435, 528], // 电流与雷击
  ice: [59, 62, 181, 196, 420, 524, 573], // 冰雪与冻结
  leaf: [22, 75, 76, 80, 345, 402, 572], // 藤蔓与飞叶
  earth: [28, 88, 89, 157, 246, 341, 350, 414, 426, 444, 479, 523], // 岩石与地面
  wind: [13, 16, 239, 314, 318, 403, 542], // 气流与风刃
  beam: [42, 63, 129, 255, 387, 406, 430, 585], // 能量弹与光束
  shadow: [109, 185, 247, 310, 325, 371, 372, 399, 506], // 幽灵与暗影
  dragon: [200, 407, 525], // 龙系冲击
  mind: [60, 93, 94, 95, 500], // 念力与幻象
  blast: [120, 153], // 爆炸
  sound: [45, 48, 103, 173, 304, 405, 555, 574], // 音波
  mist: [77, 78, 79, 92, 108, 123, 147, 230, 474], // 粉末与毒雾
  drain: [71, 72, 138, 141, 202, 577], // 吸取
  heal: [156, 234, 235, 236, 256, 287, 355], // 回复与净化
  boost: [14, 74, 97, 104, 106, 110, 111, 112, 133, 151, 254, 334, 336, 347, 349, 397, 417, 483], // 强化与防护
  taunt: [39, 43, 150, 184, 186, 204, 207, 281, 297, 445, 589, 608], // 动作与干扰
};
export const effects = new Map();
for (const [group, ids] of Object.entries(groups)) {
  for (const id of ids) effects.set(id, group);
}

function feedback(step, target) {
  const { flags, move, damage, kind, side, before, hp, status, previousStatus } = step;
  if (kind === 1 || kind === 3) return '接替上场';
  const messages = [];
  if (flags & 1) return '未命中';
  if (flags & 2) return '未生效';
  if (flags & 4) return '正在蓄力…';
  if (flags & 8) messages.push('击中要害！');
  // 只在录像确认直接伤害后提示克制，不用属性推断命中、特性或伤害。
  if (damage) {
    const cue = byMove.get(move);
    if (cue?.strong.includes(target.species)) messages.push('效果绝佳！');
    if (cue?.weak.includes(target.species)) messages.push('效果不佳…');
  }
  if (messages.length) return messages.join(' ');
  for (const i of [1 - side, side]) {
    if (status[i] !== previousStatus[i]) return status[i] ? '陷入' + statuses[status[i]] + '状态' : '异常状态解除';
  }
  if (hp[side] > before[side]) return '恢复了 ' + (hp[side] - before[side]) + ' 点体力';
  if (kind === 2 && before[side] > hp[side]) return '失去了 ' + (before[side] - hp[side]) + ' 点体力';
  return damage ? '造成 ' + damage + ' 点伤害' : '';
}

export function timeline({ events, moves, team }) {
  const active = [0, 2];
  const health = team.map((m) => m?.hp ?? null);
  const conditions = [0, 0, 0, 0];
  let duration = 0;
  const frames = events.map(([turn, kind, side, slot, move, flags, damage, h0, h1, s0, s1]) => {
    active[side] = side * 2 + slot;
    const name = team[active[side]].name;
    const skill = moves[move] || '招式';
    const action = kind === 0 ? name + '使用了' + skill : kind === 2 ? name + '的回合结束效果' : name + '登场';
    const group = effects.get(move) || 'dash';
    const ms =
      kind !== 0
        ? 900
        : flags & 7
          ? 1100
          : ['blast', 'beam', 'dragon', 'earth', 'shadow', 'electric', 'fire', 'water', 'ice'].includes(group)
            ? 1800
            : 1350;
    const step = {
      turn,
      kind,
      side,
      move,
      flags,
      damage,
      name,
      skill,
      group,
      type: byMove.get(move)?.type,
      active: [...active],
      hp: [h0, h1],
      status: [s0, s1],
      start: duration,
      ms,
      before: active.map((i) => health[i]),
      previousStatus: active.map((i) => conditions[i]),
      // 隐藏替补不代表已倒下。只把录像中确实归零的位置置灰。
      remaining: health.map((v) => v !== 0),
    };
    for (const i of [0, 1]) {
      health[active[i]] = step.hp[i];
      conditions[active[i]] = step.status[i];
    }
    duration += ms;
    step.message = feedback(step, team[active[1 - side]]);
    const fallen = active.filter((_, i) => step.before[i] && !step.hp[i]);
    step.faint = fallen.length
      ? (step.message ? ' ' : '') + fallen.map((i) => team[i].name).join('和') + '倒下了'
      : '';
    step.text = action + (flags & 7 ? '，' + step.message : flags & 8 ? '，击中要害' : '');
    return step;
  });
  return { frames, duration };
}

export const hitAt = (step) => (step.kind === 0 ? 0.56 : 0.22);
export function displayedHp(step, side, progress) {
  const fraction = Math.max(0, Math.min(1, (progress - hitAt(step)) / 0.25));
  return Math.round(step.before[side] + (step.hp[side] - step.before[side]) * fraction);
}
