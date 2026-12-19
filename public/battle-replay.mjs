// 只解读 v1、v2 录像，不模拟回合。跳转时直接读取这一步的快照，未登场的替补可以是 null。
import moveEffects from './battle-effects.json' with { type: 'json' };
import { impactFor } from './battle-motion.mjs';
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

const stats = ['物攻', '物防', '特攻', '特防', '速度', '命中', '闪避'];
const recovery = new Set(['wake', 'thaw', 'clear']);
export const CONTACT_FRAME = 0.56;
const clamp = (n) => Math.max(0, Math.min(1, n));

// v2 的标签由服务端读取掌机结算结果产生。这里仅负责按掌机的措辞展示。
function describe([tag, side, value, extra], names) {
  const name = names[side];
  switch (tag) {
    case 'ability':
      return name + '的' + value + '发动了！';
    case 'wake':
      return name + '醒来了！';
    case 'thaw':
      return name + '解冻了！';
    case 'clear':
      return name + '清醒了！';
    case 'flinch':
      return name + '畏缩了！';
    case 'sleep':
      return name + '睡得很熟';
    case 'frozen':
      return name + '被冻住了';
    case 'paralyzed':
      return name + '因麻痹无法行动';
    case 'selfHit':
      return name + '攻击了自己！';
    case 'rest':
      return name + '正在休息！';
    case 'failed':
      return '但是失败了！';
    case 'type':
      return value === 0 ? '没有效果' : value > 100 ? '效果拔群！' : '效果不佳';
    case 'hits':
      return '连续命中' + value + '次！';
    case 'stat':
      return name + '的' + stats[value] + (extra > 0 ? '提高了！' : '降低了！');
    case 'status':
      return name + '陷入' + statuses[value] + '状态！';
    case 'confused':
      return name + '陷入了混乱！';
    case 'bound':
      return name + '被紧束了！';
    case 'unbound':
      return name + '摆脱了紧束';
    case 'yawn':
      return name + '开始打瞌睡';
    case 'drain':
      return '吸取了' + value + '点体力';
    case 'heal':
      return name + '恢复了' + value + '点体力';
    case 'recoil':
      return name + '受到' + value + '点反作用力';
    case 'cured':
      return name + '的异常状态解除了';
    case 'ailment':
      return name + '因' + statuses[extra] + '失去了' + value + '点体力';
    case 'squeeze':
      return name + '受到' + value + '点紧束伤害';
    default:
      return '';
  }
}

// 旧录像缺失具体原因，只使用可见的变化。不能从麻痹图标推断这次无法行动的原因。
function legacyNotes(step, target) {
  const { kind, side, damage, move, hp, before, status, previousStatus } = step;
  const notes = [];
  const cue = byMove.get(move);
  if (damage && cue?.strong.includes(target.species)) notes.push(['type', 1 - side, 200]);
  if (damage && cue?.weak.includes(target.species)) notes.push(['type', 1 - side, 50]);
  if (kind === 0 || kind === 2)
    for (const i of [side, 1 - side]) {
      if (status[i] !== previousStatus[i]) notes.push([status[i] ? 'status' : 'cured', i, status[i]]);
      if (hp[i] > before[i]) notes.push(['heal', i, hp[i] - before[i]]);
    }
  return notes;
}

// 各时点均为本事件内的毫秒数。前摇、顿帧、扣血独立于播报时长，连击和特性不会拖慢招式。
function schedule(step, notes, names, actor, opening) {
  const { kind, flags, side, move, skill, damage } = step;
  const lines = [];
  let ms = step.roundStart ? 300 : 0;
  const say = (text, hold = 450, highlight = '') => {
    if (!text) return;
    lines.push({ at: ms, text, highlight });
    ms += hold;
  };
  for (const note of opening) say(describe(note, names));
  for (const note of notes) if (recovery.has(note[0])) say(describe(note, names));
  const after = notes.filter((n) => !recovery.has(n[0]));
  const failed = after.some((n) => n[0] === 'failed');
  step.actionAt = ms;
  step.contact = ms;
  step.impact = impactFor(step, notes);
  step.freeze = step.impact.freeze;
  step.drain = 280;
  if (kind === 1 || kind === 3) {
    step.enterAt = ms + 400;
    step.contact = step.enterAt;
    say(names[side] + '上场！', 700);
  } else if (kind === 2) {
    if (!after.length) {
      const loss = step.before[side] - step.hp[side];
      say(loss > 0 ? names[side] + '失去了' + loss + '点体力' : '回合结束');
    }
  } else if (flags & 2 && !failed) {
    // 只有真实出招才显示招式名，无法行动时不播攻击。
    if (!after.length) say(actor + '无法行动', 650);
  } else if (flags & 4) {
    say(actor + (move === 76 ? '正在聚集日光！' : '正在蓄力！'), 700);
  } else {
    step.visual = moveEffects[move];
    const longCast = ['beam', 'dragon', 'earth', 'shadow', 'electric', 'fire', 'water', 'ice', 'blast'].includes(
      step.group,
    );
    const launch = step.visual?.launch ?? (longCast ? 350 : 250);
    step.contact = ms + 150 + launch;
    // 二连踢只有一次合计伤害。旧录像没有连击标签，按该招固定两次命中处理。
    if (step.visual?.first && step.freeze && (notes.find(([tag]) => tag === 'hits')?.[2] ?? 2) === 2) {
      step.firstKickAt = ms + 150 + launch * step.visual.first;
      step.secondKickAt = ms + 150 + launch * step.visual.second;
    }
    // 顿帧越长，收尾越短，普通招式总时长不变。
    const tail = damage ? 230 - step.freeze : 150;
    say(
      actor + '使用了' + skill + '！',
      failed || flags & 1 ? 520 : 150 + launch + step.freeze + step.drain + tail,
      skill,
    );
    if (flags & 1) say('但是没有命中！');
    if (flags & 8) say('击中要害！');
  }
  for (const note of after) say(describe(note, names));
  if (!lines.length) say(kind === 2 ? '回合结束' : actor + '无法行动');
  const fallen = names.filter((_, i) => step.before[i] > 0 && step.hp[i] === 0);
  if (fallen.length) {
    ms = Math.max(ms, step.contact + step.freeze + step.drain + 200);
    say(fallen.join('和') + '倒下了！');
    step.exitAt = ms;
    ms += 300;
  }
  step.lines = lines;
  step.ms = ms;
}

export function timeline({ version = 1, events, moves, team, opening = [], outcome }, viewer = -1) {
  const active = [0, 2];
  const health = team.map((m) => m?.hp ?? null);
  const conditions = [0, 0, 0, 0];
  const log = [];
  const rounds = [];
  let duration = 0,
    stopped = 0;
  const frames = events.map(
    ([turn, kind, side, slot, move, flags, damage, h0, h1, s0, s1, details = []], index) => {
      const roundStart = events[index - 1]?.[0] !== turn;
      // 各回合长短不同，进度条只按回合序号索引第一条事件。
      if (roundStart) rounds.push(index);
      active[side] = side * 2 + slot;
      const names = active.map((i) => team[i].name);
      if (names[0] === names[1]) {
        names[0] = '进攻方的' + names[0];
        names[1] = '防守方的' + names[1];
      }
      const actor = viewer >= 0 && side !== viewer ? '对手' : names[side];
      const step = {
        turn,
        kind,
        side,
        move,
        flags,
        damage,
        skill: moves[move] || '招式',
        group: effects.get(move) || 'dash',
        type: byMove.get(move)?.type,
        active: [...active],
        hp: [h0, h1],
        status: [s0, s1],
        start: duration,
        motionStart: duration - stopped,
        before: active.map((i) => health[i]),
        previousStatus: active.map((i) => conditions[i]),
        remaining: health.map((v) => v !== 0),
        roundStart,
        round: rounds.length,
      };
      const notes = version >= 2 ? details : legacyNotes(step, team[active[1 - side]]);
      schedule(step, notes, names, actor, index === 0 ? opening : []);
      for (const i of [0, 1]) {
        health[active[i]] = step.hp[i];
        conditions[active[i]] = step.status[i];
      }
      if (index === events.length - 1 && outcome) {
        const text =
          outcome === 3
            ? '双方战成平局！'
            : viewer < 0
              ? (outcome === 1 ? '进攻方' : '防守方') + '胜利！'
              : outcome === viewer + 1
                ? '战斗胜利！'
                : '战斗失败！';
        step.lines.push({ at: step.ms, text });
        step.ms += 1000;
      } else if (events[index + 1] && events[index + 1][0] !== turn) step.ms += 350;
      for (const line of step.lines) {
        log.push({ at: duration + line.at, turn, text: line.text, highlight: line.highlight });
        line.count = log.length;
      }
      stopped += step.freeze;
      duration += step.ms;
      return step;
    },
  );
  return { frames, duration, log, rounds };
}

export function displayedHp(step, side, elapsed) {
  const ratio = clamp((elapsed - step.contact - step.freeze) / step.drain);
  const from = step.before[side],
    to = step.hp[side];
  return from + Math.trunc((to - from) * ratio);
}

// 只重映射技能自身的进度。0.56 是攻击特效的接触点，停在火花出现的第一帧。
export function effectProgress(step, elapsed) {
  const age = elapsed - step.actionAt;
  if (age < 0) return 1;
  if (step.enterAt != null) return elapsed < step.enterAt ? 1 : clamp((elapsed - step.enterAt) / 300);
  if (step.kind === 2) return clamp(age / 400);
  if (step.flags & 2) return 1;
  if (step.flags & 4) return clamp(age / 640);
  if (age < 150) return 1;
  if (elapsed < step.contact) return (CONTACT_FRAME * (age - 150)) / (step.contact - step.actionAt - 150);
  const hit = step.freeze ? CONTACT_FRAME + 0.035 : CONTACT_FRAME;
  return hit + (1 - hit) * clamp((elapsed - step.contact - step.freeze) / step.drain);
}

// 播报按全局序号取最近两句，回合提示和换人期间也保留上一句。
const intro = { text: '对战开始！' };
export function speechAt(log, count, time) {
  const current = log[count - 1];
  const row = (index) => (index === -1 ? intro : log[index]);
  return {
    rows: [row(count - 3), row(count - 2), current ?? intro],
    progress: current ? clamp((time - current.at) / 120) : 1,
  };
}
