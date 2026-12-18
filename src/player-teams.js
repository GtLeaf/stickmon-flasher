'use strict';
const crypto = require('node:crypto');
const catalog = require('./team-catalog.json');

const LEVEL = catalog.level;
const revision = () => crypto.randomBytes(8).toString('hex');
const integer = (value, max) => Number.isInteger(value) && value >= 0 && value <= max;
const list = (items, count, max) => Array.isArray(items) && items.length === count && items.every(v => integer(v, max));

// 与掌机 Species.cpp 的 statFor 同步，每一步都按整数截断。
// 顺序为体力、攻击、防御、特攻、特防、速度。体力取上限。
function statsFor(member, level) {
  const base = catalog.species[member.species]?.base;
  const nature = catalog.natures[member.nature];
  if (!base || !nature) return null;
  return base.map((value, index) => {
    const iv = (member.iv >>> (index * 5)) & 31;
    const raw = Math.floor((value * 2 + iv + Math.floor(member.ev[index] / 4)) * level / 100);
    if (index === 0) return raw + level + 10;
    const stat = raw + 5;
    if (nature.boost === nature.lower) return stat;
    if (index === nature.boost) return Math.floor(stat * 110 / 100);
    if (index === nature.lower) return Math.floor(stat * 90 / 100);
    return stat;
  });
}

// 仅保存对战所需的字段，按固件图鉴校验种类、固定招式及可保留的特殊招式。
function normalize(member) {
  if (!member || typeof member !== 'object') return null;
  const { species, level, moves, iv, ev, nature, affection, proficiency, gender } = member;
  const entry = integer(species, 65535) && catalog.species[species];
  if (!entry || !integer(level, 100) || !level || !list(moves, 3, 65535) ||
      moves[0] !== entry.basic || (moves[1] && moves[1] === moves[2]) ||
      moves.slice(1).some(id => id && !entry.special.includes(id)) ||
      !integer(iv, 0x3fffffff) || !list(ev, 6, 252) || ev.reduce((a,b) => a+b) > 510 ||
      !integer(nature, 24) || !integer(affection, 255) || !list(proficiency, 3, 100) ||
      !integer(gender, 2)) return null;
  // 兼容尚未发送能力值的旧固件，显式携带时必须与图鉴计算结果一致。
  const stats = statsFor(member, level);
  if (!stats || (member.stats !== undefined && (!list(member.stats, 6, 65535) ||
      stats.some((v, i) => v !== member.stats[i])))) return null;
  return { species, level, moves, iv, ev, nature, affection, proficiency, gender, stats };
}

function registerTeams(router, device, db, { current, write, handle, reject, byKey }) {
  const get = owner => db.prepare('SELECT * FROM player_teams WHERE account_id=?').get(owner);
  device.post('/team/preview', handle((req, res) => {
    const d = byKey(res.locals.key);
    if (!d) return res.json({ state: 'unbound' });
    res.json({ state: 'ready', username: d.username, binding: d.id, revision: get(d.account_id)?.revision || '' });
  }));

  device.post('/team', handle((req, res) => {
    const d = byKey(res.locals.key);
    if (!d) return res.json({ state: 'unbound' });
    const { members, binding, level, revision: expected } = req.body;
    if (binding !== d.id) return res.json({ state: 'changed' });
    if (level !== LEVEL || !Array.isArray(members) || members.length !== 4) return res.json({ state: 'invalid' });
    const team = members.map(normalize);
    if (team.includes(null) || new Set(team.map(m => m.species)).size !== 4) return res.json({ state: 'invalid' });
    // 确认期间若网页改名、撤下、另一台设备上传或换绑，旧请求不得覆盖新数据。
    if (expected !== (get(d.account_id)?.revision || '')) return res.json({ state: 'changed' });
    write(() => {
      db.prepare(`INSERT INTO player_teams(account_id,revision,device_id,device_name,members,updated_at)
        VALUES(?,?,?,?,?,?) ON CONFLICT(account_id) DO UPDATE SET revision=excluded.revision,
        device_id=excluded.device_id, device_name=excluded.device_name,
        members=excluded.members, updated_at=excluded.updated_at`)
        .run(d.account_id, revision(), d.id, d.name, JSON.stringify(team), Date.now());
    });
    res.json({ state: 'registered' });
  }));

  router.get('/team', handle((req, res) => {
    const owner = current(req).id;
    const team = get(owner);
    if (!team) return res.json({ team: null });
    const device = db.prepare('SELECT name FROM player_devices WHERE id=? AND account_id=?').get(team.device_id, owner);
    res.json({ team: {
      name: team.name, revision: team.revision, updatedAt: team.updated_at,
      deviceName: device?.name || team.device_name, level: LEVEL,
      members: JSON.parse(team.members).map(member => {
        const { species, level, moves, nature, proficiency } = member;
        return {
          species, name: catalog.species[species]?.name || '#' + species, level,
          nature, natureName: catalog.natures[nature]?.name,
          stats: member.stats ?? statsFor(member, level), battleStats: statsFor(member, LEVEL),
          moves: moves.filter(Boolean).map(id => catalog.moves[id] || '#' + id),
          proficiency: proficiency.filter((_, i) => moves[i]),
        };
      }),
    } });
  }));

  for (const action of ['rename', 'withdraw']) {
    router.post('/team/' + action, handle((req, res) => {
      const owner = current(req).id;
      const team = get(owner);
      if (!team || req.body.revision !== team.revision) reject(409, '队伍已变更，请刷新后重试');
      const { name } = req.body;
      if (action === 'rename' && (typeof name !== 'string' || !name.trim() ||
          [...name.trim()].length > 20 || /[\p{Cc}\p{Cf}]/u.test(name))) reject(400, '队名需要 1–20 个可见字符');
      write(() => {
        if (action === 'rename') db.prepare('UPDATE player_teams SET name=?, revision=? WHERE account_id=?')
          .run(name.trim(), revision(), owner);
        else db.prepare('DELETE FROM player_teams WHERE account_id=?').run(owner);
      });
      res.json({ ok: true });
    }));
  }
}

module.exports = { registerTeams, normalize, statsFor };
