'use strict';
const { randomBytes } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { normalize, statsFor } = require('./player-teams');
const catalog = require('./team-catalog.json');

// 每场独立实例，不共享上一场的随机数状态和临时效果。编译只做一次。
let moduleCache;
function simulate(members, seed = randomBytes(4).readUInt32LE()) {
  moduleCache ??= new WebAssembly.Module(readFileSync(join(__dirname, 'battle-engine.wasm')));
  // WASM 只在结算时回报公开的演出细节，指针当场转为字符串，不保存内存地址。
  const notes = new Map();
  function stringAt(ptr) {
    const data = Buffer.from(engine.memory.buffer);
    const end = data.indexOf(0, ptr);
    if (ptr <= 0 || end < ptr || end - ptr > 128) throw Error('战斗播报异常');
    return data.toString('utf8', ptr, end);
  }
  function note(index, tag, side, value, extra) {
    const key = stringAt(tag);
    const row = [key, side];
    if (key === 'ability') row.push(stringAt(value));
    else if (value || extra || key === 'type') row.push(value);
    if (extra) row.push(extra);
    if (!notes.has(index)) notes.set(index, []);
    notes.get(index).push(row);
  }
  const engine = new WebAssembly.Instance(moduleCache, { replay: { note } }).exports;
  engine._initialize();
  const bytes = Buffer.from(engine.memory.buffer, engine.buffer(), 104);
  if (members.length !== 4) throw Error('对战队伍人数错误');
  // 与 NearbyBattle::encodeRoster 保持一致。旧登记也必须重新通过图鉴校验。
  const team = members.map((raw, slot) => {
    const m = normalize(raw);
    if (!m) throw Error('无效的登记数据');
    const start = slot * 24;
    [m.species, ...m.moves].forEach((v, i) => bytes.writeUInt16LE(v, start + 2 * i));
    bytes.writeUInt32LE(m.iv, start + 8);
    bytes.set([...m.ev, m.nature, m.affection, ...m.proficiency, m.gender], start + 12);
    return {
      species: m.species,
      name: catalog.species[m.species].name,
      stats: statsFor(m, 50),
      nature: m.nature,
      moves: m.moves,
      proficiency: m.proficiency,
      affection: m.affection,
    };
  });
  if (!engine.startBattle(seed)) throw Error('无法创建对战');
  const opening = notes.get(-1) || [];
  const events = [],
    moves = {};
  // 同一回合最多六个事件。僵局封顶，防止回复技能让服务器无限循环。
  for (let turn = 1; turn <= 100; turn++) {
    notes.clear();
    const length = engine.nextTurn();
    if (!length || length !== 21 + bytes[1] * 13) throw Error('回合数据异常');
    for (let i = 21; i < length; i += 13) {
      const move = bytes.readUInt16LE(i + 2);
      if (move) moves[move] = catalog.moves[move] || '#' + move;
      const event = [
        turn,
        bytes[i],
        bytes[i + 1] & 1,
        bytes[i + 1] >> 1,
        move,
        bytes[i + 4],
        bytes.readUInt16LE(i + 5),
        bytes.readUInt16LE(i + 7),
        bytes.readUInt16LE(i + 9),
        bytes[i + 11],
        bytes[i + 12],
      ];
      const details = notes.get((i - 21) / 13) || [];
      // 同时换人时，双方都已登场再触发入场特性。
      if (i + 13 === length && notes.has(-1)) details.push(...notes.get(-1));
      if (details.length) event.push(details);
      events.push(event);
    }
    if (bytes[0] || turn === 100)
      return { version: 2, opening, team, moves, events, turns: turn, outcome: bytes[0] || 3 };
  }
}

// 回放只发已登场的外观和体力，不暴露未上场替补、培养数值或未使用招式。
function playback({ version = 1, opening = [], team, moves, events, turns, outcome }, viewer = -1) {
  const shown = new Set([0, 2]);
  if (viewer === 0 || viewer === 1) shown.add(viewer * 2 + 1);
  for (const [, kind, side, slot] of events) if (kind === 3 || kind === 1) shown.add(side * 2 + slot);
  return {
    version,
    opening,
    team: team.map(({ species, name, stats }, i) => (shown.has(i) ? { species, name, hp: stats[0] } : null)),
    moves,
    events,
    turns,
    outcome,
  };
}
module.exports = { simulate, playback };
