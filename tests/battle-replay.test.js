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
  assert.match(attack.message, /效果绝佳/);
  assert.match(attack.faint, /妙蛙花倒下/);
  assert.equal(displayedHp(attack, 1, 0.4), 140);
  assert.equal(displayedHp(attack, 1, 0.685), 70);
  assert.equal(displayedHp(attack, 1, 0.9), 0);
  assert.deepEqual(replace.before, [156, 171]);
  assert.deepEqual(replace.active, [0, 3]);
  assert.deepEqual(replace.remaining, [true, true, false, true]);
  assert.deepEqual(hit.status, [3, 0]);
  assert.deepEqual(end.before, hit.hp);
  assert.deepEqual(heal.previousStatus, [3, 0]);
  assert.equal(heal.group, 'heal');
  assert.equal(displayedHp(heal, 0, 1), 156);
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
    frames.slice(0, 4).map((e) => e.message),
    ['未命中', '未生效', '正在蓄力…', ''],
  );
  assert.equal(frames[4].message, '击中要害！ 效果绝佳！');
  assert.equal(frames[5].message, '效果不佳…');
  assert.equal(frames[6].group, 'dash');
});
