'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { moves } = require('../src/team-catalog.json');
const team = [
  { species: 6, name: '喷火龙', hp: 156 },
  null,
  { species: 3, name: '妙蛙花', hp: 140 },
  { species: 149, name: '快龙', hp: 171 },
];

test('所有在册招式均有属性和特效，两个方向的绘制均能完成，空画布可降级', async () => {
  const { timeline, effects } = await import('../public/battle-replay.mjs');
  const { drawEffect } = await import('../public/battle-fx.mjs');
  const ids = Object.keys(moves).map(Number);
  assert.deepEqual(
    [...effects.keys()].sort((a, b) => a - b),
    ids,
  );
  assert.equal(new Set(effects.values()).size, 22);
  const { frames } = timeline({
    moves,
    team,
    events: ids.flatMap((id) => [0, 1].map((side) => [1, 0, side, 0, id, 0, 0, 156, 140, 0, 0])),
  });
  let depth = 0,
    marks = 0;
  const mark = (...values) => {
    assert.ok(values.every(Number.isFinite));
    marks++;
  };
  const ctx = {
    save() {
      depth++;
    },
    restore() {
      depth--;
    },
    clearRect() {},
    beginPath() {},
    fill() {},
    stroke() {},
    fillRect: mark,
    moveTo: mark,
    lineTo: mark,
    rotate: mark,
    translate: mark,
    ellipse(x, y, r, s, ...rest) {
      assert.ok(r >= 0 && s >= 0);
      mark(x, y, r, s, ...rest);
    },
  };
  for (const step of frames) {
    assert.ok(step.type, step.skill);
    marks = 0;
    drawEffect(null, step, 0.6);
    for (const p of [0, 0.36, 0.57, 0.75, 0.91, 1]) drawEffect(ctx, step, p);
    assert.equal(depth, 0);
    assert.ok(marks > 0, step.skill);
  }
});

test('v1 录像按事件还原体力、换人和隐藏替补，拖动不需重演前面回合', async () => {
  const { timeline, displayedHp } = await import('../public/battle-replay.mjs');
  const { frames, duration } = timeline({
    moves,
    team,
    events: [
      [1, 0, 0, 0, 53, 0, 140, 156, 0, 0, 0],
      [1, 3, 1, 1, 0, 0, 0, 156, 171, 0, 0],
      [2, 0, 1, 1, 85, 0, 30, 126, 171, 3, 0],
      [2, 2, 0, 0, 0, 0, 0, 117, 171, 3, 0],
      [3, 0, 0, 0, 156, 0, 0, 156, 171, 4, 0],
    ],
  });
  const [attack, replace, hit, end, heal] = frames;
  assert.deepEqual(attack.remaining, [true, true, true, true]);
  assert.deepEqual(
    attack.lines.map((l) => l.text),
    ['喷火龙使用了喷射火焰！', '效果拔群！', '妙蛙花倒下了！'],
  );
  assert.equal(replace.lines[0].text, '快龙上场！');
  assert.equal(replace.enterAt, 400);
  assert.equal(displayedHp(attack, 1, attack.contact + 80), 140);
  assert.equal(displayedHp(attack, 1, attack.contact + 220), 70);
  assert.equal(displayedHp(attack, 1, attack.contact + 360), 0);
  assert.deepEqual(replace.before, [156, 171]);
  assert.deepEqual(replace.active, [0, 3]);
  assert.deepEqual(replace.remaining, [true, true, false, true]);
  assert.deepEqual(hit.status, [3, 0]);
  assert.deepEqual(end.before, hit.hp);
  assert.deepEqual(heal.previousStatus, [3, 0]);
  assert.equal(heal.group, 'heal');
  assert.equal(displayedHp(heal, 0, heal.ms), 156);
  assert.equal(duration, heal.start + heal.ms);
  assert.deepEqual(attack.active, [0, 2]);
});

test('未命中、格挡、蓄力、要害与冷冻干燥克制提示采用录像标志及实际伤害', async () => {
  const { timeline } = await import('../public/battle-replay.mjs');
  const party = team.with(2, { species: 9, name: '水箭龟', hp: 140 });
  const { frames } = timeline({
    moves,
    team: party,
    events: [
      ...[1, 2, 4, 0].map((f) => [1, 0, 0, 0, 85, f, 0, 156, 140, 0, 0]),
      [2, 0, 0, 0, 573, 8, 40, 156, 100, 0, 0],
      [3, 0, 0, 0, 53, 0, 17, 156, 83, 0, 0],
      [4, 0, 0, 0, 9999, 0, 17, 156, 66, 0, 0],
    ],
  });
  assert.deepEqual(
    frames.slice(0, 4).map((e) => e.lines.at(-1).text),
    ['但是没有命中！', '喷火龙无法行动', '喷火龙正在蓄力！', '喷火龙使用了十万伏特！'],
  );
  assert.deepEqual(
    frames[4].lines.map((l) => l.text),
    ['喷火龙使用了冷冻干燥！', '击中要害！', '效果拔群！'],
  );
  assert.equal(frames[5].lines.at(-1).text, '效果不佳');
  assert.equal(frames[6].group, 'dash');
});

test('普通回合含一次起手、两次出招和一次间隔，顿帧不扣血，结算前停留一秒', async () => {
  const { timeline, displayedHp, effectProgress } = await import('../public/battle-replay.mjs');
  const hit = [1, 0, 0, 0, 33, 0, 20, 156, 120, 0, 0];
  const { frames, duration, log } = timeline(
    {
      team,
      moves,
      version: 2,
      outcome: 1,
      events: [
        hit,
        [1, 0, 1, 0, 33, 0, 30, 126, 120, 0, 0],
        [2, 0, 0, 0, 53, 8, 120, 126, 0, 0, 0, [['type', 1, 200]]],
      ],
    },
    0,
  );
  const [first, second, last] = frames;
  assert.equal(first.actionAt, 300);
  assert.equal(second.actionAt, 0);
  assert.equal(last.start, 2470);
  assert.equal(first.contact - first.actionAt, 400);
  assert.equal(last.contact - last.actionAt, 500);
  assert.equal(displayedHp(first, 1, first.contact + 80), 140);
  assert.equal(effectProgress(first, first.contact), effectProgress(first, first.contact + 79));
  assert.equal(displayedHp(first, 1, first.contact + 360), 120);
  assert.deepEqual(
    log.map((l) => l.text),
    [
      '喷火龙使用了撞击！',
      '对手使用了撞击！',
      '喷火龙使用了喷射火焰！',
      '击中要害！',
      '效果拔群！',
      '妙蛙花倒下了！',
      '战斗胜利！',
    ],
  );
  assert.equal(duration - log.at(-1).at, 1000);
  assert.equal(last.exitAt + 300 + 1000, last.ms);
  assert.equal(effectProgress(last, last.exitAt), 1);
});

test('v2 未行动不播技能，能力、连击、回合末伤害随事件逐条播报', async () => {
  const { timeline, effectProgress } = await import('../public/battle-replay.mjs');
  const { frames, log } = timeline({
    team,
    moves,
    version: 2,
    opening: [
      ['ability', 0, '威吓'],
      ['stat', 1, 0, -1],
    ],
    events: [
      [
        1,
        0,
        0,
        0,
        24,
        0,
        10,
        156,
        130,
        3,
        0,
        [
          ['hits', 0, 2],
          ['ability', 1, '静电'],
          ['status', 0, 3],
        ],
      ],
      [1, 0, 1, 0, 33, 0, 11, 145, 130, 3, 1, [['status', 1, 1]]],
      [1, 2, 1, 0, 0, 0, 0, 145, 113, 3, 1, [['ailment', 1, 17, 1]]],
      [2, 0, 0, 0, 33, 2, 0, 145, 113, 3, 1, [['paralyzed', 0]]],
      [2, 0, 1, 0, 76, 4, 0, 145, 113, 3, 1],
    ],
  });
  assert.deepEqual(
    log.map((l) => l.text),
    [
      '喷火龙的威吓发动了！',
      '妙蛙花的物攻降低了！',
      '喷火龙使用了二连踢！',
      '连续命中2次！',
      '妙蛙花的静电发动了！',
      '喷火龙陷入麻痹状态！',
      '妙蛙花使用了撞击！',
      '妙蛙花陷入中毒状态！',
      '妙蛙花因中毒失去了17点体力',
      '喷火龙因麻痹无法行动',
      '妙蛙花正在聚集日光！',
    ],
  );
  assert.equal(effectProgress(frames[3], 400), 1);
  assert.equal(frames[2].roundStart, false);
  assert.equal(frames[3].roundStart, true);
  assert.ok(log.every((l, i) => !i || l.at > log[i - 1].at));
});

test('双方同时倒下只播报一次，退场结束才替补；旧录像不推测无法行动的具体原因', async () => {
  const { timeline } = await import('../public/battle-replay.mjs');
  const { frames, log } = timeline({
    moves,
    team: team.with(1, { name: '伊布', species: 133, hp: 111 }),
    events: [
      [1, 0, 0, 0, 153, 0, 140, 0, 0, 0, 0],
      [1, 3, 0, 1, 0, 0, 0, 111, 0, 0, 0],
      [1, 3, 1, 1, 0, 0, 0, 111, 171, 0, 0],
      [2, 0, 0, 1, 33, 2, 0, 111, 171, 0, 0],
    ],
  });
  assert.deepEqual(
    log.map((l) => l.text),
    ['喷火龙使用了大爆炸！', '喷火龙和妙蛙花倒下了！', '伊布上场！', '快龙上场！', '伊布无法行动'],
  );
  assert.equal(frames[0].exitAt + 300, frames[1].start);
  assert.deepEqual(frames[2].remaining, [false, true, false, true]);
});

test('实际 WASM 输出 v2 标签，事件前 11 项兼容旧版，未出场队员不公开', async () => {
  const { simulate, playback } = require('../src/battle-engine');
  const { species: catalog } = require('../src/team-catalog.json');
  const members = [1, 93, 197, 278].map((species, i) => {
    const info = catalog[species];
    const move = info.special[(i * 3) % info.special.length];
    return {
      species,
      level: 60,
      iv: 12,
      ev: [0, 2, 0, 4, 0, 0],
      nature: 3,
      gender: 1,
      affection: 50,
      proficiency: [40, move ? 90 : 0, 0],
      moves: [info.basic, move || 0, 0],
    };
  });
  const raw = simulate(members, 0);
  const view = playback(raw);
  assert.equal(view.version, 2);
  assert.equal(view.team[3], null);
  assert.deepEqual(view.events[1].slice(0, 11), [1, 0, 0, 0, 14, 0, 0, 58, 161, 0, 0]);
  assert.deepEqual(view.events[1][11], [['stat', 0, 0, 2]]);
  const { timeline } = await import('../public/battle-replay.mjs');
  assert.equal(timeline(view).log[2].text, '妙蛙种子的物攻提高了！');
  const old = playback({ ...raw, version: 1, events: raw.events.map((e) => e.slice(0, 11)) });
  assert.equal(old.version, 1);
  assert.equal(timeline(old).frames.length, view.events.length);
});
