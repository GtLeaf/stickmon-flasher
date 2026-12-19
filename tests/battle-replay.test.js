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
    scale: mark,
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
  assert.equal(displayedHp(attack, 1, attack.contact + attack.freeze), 140);
  assert.equal(displayedHp(attack, 1, attack.contact + attack.freeze + 140), 70);
  assert.equal(displayedHp(attack, 1, attack.contact + attack.freeze + 280), 0);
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
  assert.equal(frames[5].freeze, 40);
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
  assert.equal(displayedHp(first, 1, first.contact + first.freeze), 140);
  assert.equal(effectProgress(first, first.contact), effectProgress(first, first.contact + first.freeze - 1));
  assert.equal(displayedHp(first, 1, first.contact + first.freeze + 280), 120);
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

test('命中分五档，击倒优先于要害和克制，未命中和回合末伤害不震动', async () => {
  const { timeline } = await import('../public/battle-replay.mjs');
  const { shakeAt, battlePose } = await import('../public/battle-motion.mjs');
  for (const [rate, flags, hp, freeze, distance, shake] of [
    [50, 0, 120, 40, 5, 1],
    [100, 0, 120, 65, 10, 2],
    [200, 0, 120, 85, 16, 3],
    [200, 8, 120, 110, 22, 5],
    [200, 8, 0, 130, 26, 6],
  ]) {
    const event = [1, 0, 0, 0, 33, flags, 140 - hp, 156, hp, 0, 0, rate === 100 ? [] : [['type', 1, rate]]];
    const [step] = timeline({ team, moves, version: 2, events: [event] }).frames;
    assert.deepEqual(step.impact, { freeze, distance, shake });
    const hit = step.contact;
    for (const i of [0, 1]) {
      assert.deepEqual(battlePose(step, hit, i), battlePose(step, hit + freeze - 1, i));
    }
    assert.deepEqual(shakeAt(step, hit), [0, 0]);
    assert.equal(shakeAt(step, hit + freeze)[0], shake);
    assert.equal(battlePose(step, hit + freeze + 130, 1).x, distance);
    assert.equal(battlePose(step, hit + freeze + 310, 1).x, 0);
    assert.deepEqual(shakeAt(step, hit + freeze + 310), [0, 0]);
  }
  const events = [
    ...[1, 2, 4].map((flags) => [1, 0, 0, 0, 33, flags, 0, 156, 140, 0, 0]),
    [1, 2, 1, 0, 0, 0, 0, 156, 130, 0, 1],
    [2, 0, 0, 0, 33, 2, 0, 146, 130, 0, 1, [['selfHit', 0]]],
  ];
  for (const step of timeline({ team, moves, version: 2, events }).frames) {
    assert.equal(step.freeze, 0);
    assert.deepEqual(shakeAt(step, step.contact + 30), [0, 0]);
    assert.equal(battlePose(step, step.contact + 130, 1 - step.side).x, 0);
  }
});

test('近战左右对称，远程后坐，地震纵向震动，伤害数字按录像时钟弹出消失', async () => {
  const { timeline } = await import('../public/battle-replay.mjs');
  const { battlePose, shakeAt, popupAt } = await import('../public/battle-motion.mjs');
  const { frames } = timeline({
    team,
    moves,
    version: 2,
    events: [
      [1, 0, 0, 0, 33, 0, 20, 156, 120, 0, 0],
      [1, 0, 1, 0, 33, 0, 20, 136, 120, 0, 0],
      [2, 0, 0, 0, 53, 0, 20, 136, 100, 0, 0],
      [2, 0, 1, 0, 89, 0, 20, 116, 100, 0, 0],
    ],
  });
  const [a, b, fire, quake] = frames;
  assert.equal(battlePose(a, a.contact - 100, 0).x, -8);
  assert.equal(battlePose(a, a.contact, 0).x, 36);
  assert.equal(battlePose(b, b.contact, 1).x, -36);
  assert.equal(battlePose(a, a.ms, 1).breath, battlePose(b, 0, 1).breath);
  assert.equal(battlePose(fire, fire.actionAt + 265, 0).x, -8);
  assert.equal(battlePose(quake, quake.contact - 110, 1).y, -18);
  assert.deepEqual(shakeAt(quake, quake.contact + quake.freeze), [0, 2]);
  assert.equal(popupAt(-1).opacity, 0);
  assert.equal(popupAt(0).scale, 0.7);
  assert.equal(popupAt(75).scale, 1.2);
  assert.deepEqual(popupAt(480), { scale: 1, y: 0, opacity: 0 });
});

test('双行播报保留上一回合，回拖不显示未来消息', async () => {
  const { timeline, speechAt } = await import('../public/battle-replay.mjs');
  const { log, frames } = timeline({
    team,
    moves,
    version: 2,
    events: [
      [1, 0, 0, 0, 33, 0, 20, 156, 120, 0, 0],
      [1, 0, 1, 0, 33, 0, 20, 136, 120, 0, 0],
      [2, 0, 0, 0, 53, 0, 20, 136, 100, 0, 0],
    ],
  });
  assert.equal(speechAt(log, 0, 0).rows[2].text, '对战开始！');
  const gap = speechAt(log, 2, frames[2].start);
  assert.equal(gap.progress, 1);
  assert.deepEqual(gap.rows.slice(1), log.slice(0, 2));
  const next = speechAt(log, 3, log[2].at + 60);
  assert.equal(next.progress, 0.5);
  assert.deepEqual(next.rows.slice(1), log.slice(1, 3));
  assert.equal(next.rows[2].highlight, moves[53]);
  assert.equal(speechAt(log, 1, log[0].at).rows.at(-1), log[0]);
  assert.equal(speechAt(log, 1, log[0].at).rows[1].text, '对战开始！');
});

test('战斗立绘区分近景背面和远景正面，缺少配对图沿用原图', async (t) => {
  const { spritePaths } = await import('../public/battle-sprites.mjs');
  const { battleSpriteIds } = require('../scripts/build-web');
  const fs = require('node:fs');
  const path = require('node:path');
  const folder = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'battle-pairs-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  assert.deepEqual(battleSpriteIds(folder), []);
  for (const face of ['front', 'back']) {
    fs.mkdirSync(path.join(folder, face));
    fs.writeFileSync(path.join(folder, face, '6.png'), '');
  }
  fs.writeFileSync(path.join(folder, 'front', '9.png'), '');
  const pairs = new Set(battleSpriteIds(folder));
  assert.deepEqual([...pairs], [6]);
  assert.equal(spritePaths(6, 0, pairs).source, '/assets/battle-sprites/back/6.png');
  assert.equal(spritePaths(6, 1, pairs).source, '/assets/battle-sprites/front/6.png');
  assert.equal(spritePaths(9, 0, pairs).source, '/assets/team-icons/back/9.png');
  assert.equal(spritePaths(9, 1, pairs).source, '/assets/team-icons/9.png');
  fs.writeFileSync(path.join(folder, 'front', '9.gif'), '');
  assert.deepEqual(battleSpriteIds(folder, '.gif'), []);
  fs.writeFileSync(path.join(folder, 'back', '9.gif'), '');
  const gifs = new Set(battleSpriteIds(folder, '.gif'));
  assert.deepEqual([...gifs], [9]);
  assert.equal(spritePaths(9, 0, pairs, gifs).gif, '/assets/battle-sprites/back/9.gif');
  assert.equal(spritePaths(9, 1, pairs, gifs).gif, '/assets/battle-sprites/front/9.gif');
  assert.equal(spritePaths(6, 1, pairs, gifs).gif, null);
  assert.deepEqual(battleSpriteIds(folder), [6]);
});

test('长短不同的回合各有一个起点，后手、状态、换人和胜负提示不额外占格', async () => {
  const { timeline, displayedHp, effectProgress } = await import('../public/battle-replay.mjs');
  const events = [
    [1, 0, 0, 0, 9, 0, 140, 156, 0, 0, 0],
    [1, 3, 1, 1, 0, 0, 0, 156, 171, 0, 0],
    [2, 0, 1, 1, 7, 0, 28, 128, 171, 0, 0],
    [2, 0, 0, 0, 24, 0, 59, 128, 112, 0, 3, [['hits', 0, 2]]],
    [2, 2, 1, 1, 0, 0, 0, 128, 102, 0, 3],
    [3, 0, 0, 0, 247, 0, 86, 128, 16, 0, 3],
  ];
  for (const version of [1, 2]) {
    const { frames, rounds, duration } = timeline({ team, moves, version, events, outcome: 1 });
    assert.deepEqual(rounds, [0, 2, 5]);
    assert.deepEqual(
      frames.map((f) => f.round),
      [1, 1, 2, 2, 2, 3],
    );
    assert.notEqual(frames[2].start, frames[5].start - frames[2].start);
    assert.ok(frames[rounds.at(-1)].start < duration);
    assert.equal(displayedHp(frames[5], 1, 0), 102);
    assert.equal(displayedHp(frames[2], 1, 0), 171);
    assert.equal(frames[2].active[1], 3);
    assert.equal(frames[0].active[1], 2);
    for (const i of rounds) {
      assert.equal(effectProgress(frames[i], 0), 1);
      assert.equal(frames[i].roundStart, true);
    }
    assert.deepEqual(timeline({ team, moves, version, events: events.slice(0, 1) }).rounds, [0]);
  }
});

test('四个专属招式共用回放时间，二连踢两次受击只扣一次合计伤害', async () => {
  const { timeline, displayedHp, effectProgress } = await import('../public/battle-replay.mjs');
  const { battlePose } = await import('../public/battle-motion.mjs');
  const { hitCues } = await import('../public/battle-audio.mjs');
  const { moveEffects } = await import('../public/battle-move-fx.mjs');
  for (const side of [0, 1]) {
    for (const [move, sound] of [
      [7, 'fire'],
      [9, 'volt'],
      [24, 'kick'],
      [247, 'shadow'],
    ]) {
      const attack = (flags = 0, notes = []) =>
        timeline({
          team,
          moves,
          version: 2,
          events: [
            [
              1,
              0,
              side,
              0,
              move,
              flags,
              flags ? 0 : 30,
              side && !flags ? 126 : 156,
              !side && !flags ? 110 : 140,
              0,
              0,
              notes,
            ],
          ],
        }).frames[0];
      const step = attack(0, move === 24 ? [['hits', side, 2]] : []);
      const { contact, freeze } = step;
      assert.equal(typeof moveEffects[step.visual.style], 'function');
      assert.equal(effectProgress(step, contact), effectProgress(step, contact + freeze - 1));
      assert.equal(displayedHp(step, 1 - side, contact + freeze), team[(1 - side) * 2].hp);
      assert.equal(displayedHp(step, 1 - side, contact + freeze + step.drain), team[(1 - side) * 2].hp - 30);
      const cues = hitCues([step]);
      assert.deepEqual(cues.at(-1), { at: contact, sound });
      assert.equal(cues.length, move === 24 ? 2 : 1);
      if (move === 7 || move === 9) assert.equal(battlePose(step, contact, side).x, side ? -28 : 28);
      if (move === 24) {
        assert.deepEqual(cues[0], { at: contact - 150, sound });
        assert.equal(battlePose(step, step.firstKickAt + 40, 1 - side).x, side ? -6 : 6);
        assert.equal(displayedHp(step, 1 - side, step.firstKickAt + 40), team[(1 - side) * 2].hp);
        assert.equal(hitCues([attack(0, [['hits', side, 1]])]).length, 1);
      }
      for (const flags of [1, 2, 4]) {
        const skipped = attack(flags);
        assert.deepEqual(hitCues([skipped]), []);
        assert.equal(skipped.firstKickAt, undefined);
      }
    }
  }
});

test('全图鉴按编号选择独立演出，轨迹、图形和音色都能实际使用', async () => {
  const recipes = require('../public/battle-effects.json');
  const { moveEffects } = await import('../public/battle-move-fx.mjs');
  const { motif } = await import('../public/battle-motifs.mjs');
  const { synthesize } = await import('../public/battle-tones.mjs');
  const { existsSync } = require('node:fs');
  const signatures = new Set(),
    stamps = new Set(),
    sounds = new Set();
  for (const [id, name] of Object.entries(moves)) {
    const { name: label, group, sound, launch, status, ...recipe } = recipes[id];
    assert.equal(label, name);
    assert.ok(group && launch > 0, name);
    assert.equal(typeof moveEffects[recipe.style], 'function', name);
    const signature = JSON.stringify(recipe);
    assert.ok(!signatures.has(signature), name);
    signatures.add(signature);
    if (recipe.motif) {
      assert.ok(recipe.count > 0 && recipe.size > 0 && recipe.finish, name);
      stamps.add(recipe.motif);
      stamps.add(recipe.finish);
    } else assert.ok(['punch', 'kick', 'orb'].includes(recipe.style), name);
    sounds.add(sound);
  }
  for (const name of stamps) {
    let drawn = false;
    const c = new Proxy(
      {},
      {
        get: (_, key) => () => {
          if (['fill', 'stroke', 'fillRect'].includes(key)) drawn = true;
        },
      },
    );
    motif(c, name, 0, 0, 10, '#fff');
    assert.ok(drawn, name);
  }
  const context = {
    createBuffer(_, length) {
      const samples = new Float32Array(length);
      return { getChannelData: () => samples };
    },
  };
  for (const sound of sounds) {
    const clip = synthesize(context, sound);
    if (!clip) assert.ok(existsSync(require.resolve('../public/battle-fx/' + sound + '.mp3')), sound);
    else {
      const samples = clip.getChannelData(0);
      assert.ok(samples.every((n) => Math.abs(n) <= 1) && samples.some((n) => Math.abs(n) > 0.01), sound);
    }
  }
});

test('连击按实际命中次数出声，最后一击才扣血，变化招式失败或未命中时静音', async () => {
  const { timeline, displayedHp } = await import('../public/battle-replay.mjs');
  const { hitCues } = await import('../public/battle-audio.mjs');
  const action = (move, damage, notes = [], flags = 0, version = 2) =>
    timeline({ version, moves, team, events: [[1, 0, 0, 0, move, flags, damage, 156, 140 - damage, 0, 0, notes]] })
      .frames[0];
  for (const move of [24, 42, 154, 350, 458]) {
    const count = move === 24 || move === 458 ? 2 : 5;
    const step = action(move, 35, [['hits', 0, count]]);
    const times = hitCues([step]).map((x) => x.at);
    assert.equal(times.length, count);
    assert.equal(times.at(-1), step.contact);
    assert.ok(times.every((at, i) => at > (times[i - 1] ?? step.actionAt)));
    for (const at of times) assert.equal(displayedHp(step, 1, at), 140);
    assert.equal(displayedHp(step, 1, step.contact + step.freeze + step.drain), 105);
    assert.equal(hitCues([action(move, 35)]).length, 1);
    assert.equal(hitCues([action(move, 35, [], 0, 1)]).length, move === 24 || move === 458 ? 2 : 1);
  }
  for (const move of [14, 79, 236]) {
    const step = action(move, 0);
    assert.equal(step.freeze, 0);
    assert.equal(hitCues([step]).length, 1);
    for (const flags of [1, 2, 4]) assert.deepEqual(hitCues([action(move, 0, [], flags)]), []);
    for (const note of [
      ['failed', 0],
      ['type', 1, 0],
    ])
      assert.deepEqual(hitCues([action(move, 0, [note])]), []);
  }
});

test('v22 图集、绘制指令和音效文件完整，全部 200 招都能选到包内素材', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { gunzipSync } = require('node:zlib');
  const pack = require('../public/battle-v22.json');
  const recipes = require('../public/battle-effects.json');
  const mapping = require('../scripts/battle-v22-moves.json');
  const read = (name) => fs.readFileSync(path.join(__dirname, '../public/battle-fx/v22', name));
  const programs = JSON.parse(gunzipSync(read(pack.tracks)));
  const png = read(pack.atlas);
  const { timeline } = await import('../public/battle-replay.mjs');
  const { soundCues } = await import('../public/battle-audio.mjs');
  assert.equal(Object.keys(mapping).length, 50);
  assert.equal(Object.keys(programs).length, 57);
  for (const [x, y, w, h, n] of Object.values(pack.rects)) {
    assert.ok(
      w > 0 &&
        h > 0 &&
        n > 0 &&
        x >= 0 &&
        y >= 0 &&
        x + w * n <= png.readUInt32BE(16) &&
        y + h <= png.readUInt32BE(20),
    );
  }
  for (const [id, animation] of Object.entries(programs)) {
    assert.equal(animation.hit, mapping[id.replace(/r$/, '')][1]);
    assert.ok(animation.credit && animation.frames[animation.hit]);
    for (const commands of animation.frames) {
      for (const [key, , x, y, w, h, rotation, opacity, cell] of commands) {
        assert.ok([x, y, w, h, rotation, opacity, cell].every(Number.isFinite));
        assert.ok(pack.rects[key] || key === 'USER' || key === 'TARGET', id + ' ' + key);
      }
    }
  }
  for (const clip of new Set(Object.values(pack.clips))) assert.ok(read(clip).length > 100);
  for (const [id, recipe] of Object.entries(recipes)) {
    if (!programs[id])
      for (const key of [recipe.motif, recipe.finish]) assert.ok(pack.rects[pack.motifs[key]], id + ' ' + key);
    const damage = recipe.status ? 0 : 15;
    const { frames } = timeline({
      moves,
      team,
      version: 2,
      events: [[1, 0, 0, 0, +id, 0, damage, 156, 140 - damage, 0, 0]],
    });
    const cues = soundCues(frames);
    assert.ok(cues.length, id);
    for (const cue of cues) {
      assert.ok(pack.clips[cue.sound], id + ' ' + cue.sound);
      assert.ok(cue.at >= frames[0].actionAt && cue.at < frames[0].ms && cue.pitch > 0 && cue.volume > 0, id);
    }
  }
});

test('v22 以命中为锚点，正反方向、顿帧、跳转、落空和多击遵循录像', async () => {
  const pack = require('../public/battle-v22.json');
  const { gunzipSync } = require('node:zlib');
  const table = JSON.parse(
    gunzipSync(require('node:fs').readFileSync(require.resolve('../public/battle-fx/v22/' + pack.tracks))),
  );
  const { timeline, effectProgress } = await import('../public/battle-replay.mjs');
  const { v22Frame, v22Pose } = await import('../public/battle-v22.mjs');
  const { soundCues } = await import('../public/battle-audio.mjs');
  function action(id, side = 0, flags = 0, notes = []) {
    return timeline({
      team,
      moves,
      version: 2,
      events: [[1, 0, side, 0, id, flags, flags || [39, 74].includes(id) ? 0 : 20, 156, 120, 0, 0, notes]],
    }).frames[0];
  }
  for (const side of [0, 1]) {
    const step = action(55, side);
    const draw = (ms) => v22Frame(step, effectProgress(step, ms), table);
    const hit = draw(step.contact);
    assert.equal(hit.commands, table[side ? '55r' : '55'].frames[hit.index]);
    assert.deepEqual(draw(step.contact + step.freeze - 1), hit);
    assert.equal(draw(0), null);
    assert.deepEqual(draw(step.contact), hit);
    for (const flags of [1, 2, 4]) {
      const skipped = action(55, side, flags);
      assert.equal(v22Frame(skipped, 0.6, table), null);
      assert.deepEqual(soundCues([skipped]), []);
    }
    const grow = action(74, side);
    assert.ok(v22Pose(v22Frame(grow, 0.56, table), grow, side).w > 1);
    for (const [id, count] of [
      [24, 2],
      [154, 5],
      [42, 3],
      [350, 4],
    ]) {
      const multi = action(id, side, 0, [['hits', side, count]]);
      assert.equal(soundCues([multi]).length, count);
      assert.equal(soundCues([multi]).at(-1).at, multi.contact);
    }
  }
});
