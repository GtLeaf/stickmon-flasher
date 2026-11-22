'use strict';
const {parseUsbTable} = require('./firmware-layout');

const statuses = new Set(['pending', 'insecure', 'unsupported', 'policy', 'cancelled', 'busy', 'failed', 'read']);
const stages = ['browser', 'select', 'connect', 'identity', 'table'];
function bounded(value, max) {
  if (typeof value !== 'string' || value.length > max) throw Error('invalid string');
  return value;
}
function normalize(body) {
  const {key, status, browser, stage} = body;
  if (!/^[0-9a-f]{32}$/.test(bounded(key,32)) || !statuses.has(status) || !stages.includes(stage)) throw Error('invalid report');
  if (typeof browser.secure !== 'boolean' || typeof browser.serial !== 'boolean' ||
      ![true,false,null].includes(browser.policy)) throw Error('invalid browser');
  const report = {browser:{name:bounded(browser.name,64), os:bounded(browser.os,40),
    secure:browser.secure, serial:browser.serial, policy:browser.policy}, stage};
  if (body.error) report.error = bounded(body.error,240);
  if (body.resetWarning === true) report.resetWarning = true;
  if (body.chip) report.chip = bounded(body.chip,32);
  if (body.bytes != null) {
    if (!Number.isSafeInteger(body.bytes) || body.bytes < 1 || body.bytes > 0x40000000) throw Error('invalid flash size');
    report.bytes = body.bytes;
  }
  if (status !== 'read') return {key,status,report};
  if (!report.bytes || !report.chip || !/^[A-Za-z0-9+/]{4096}$/.test(bounded(body.table,4096))) throw Error('invalid table');
  const bytes = Buffer.from(body.table,'base64'); // first 0xc00 bytes at the ESP-IDF table address
  try {
    const entries = parseUsbTable(bytes, report.bytes / 1048576);
    report.entries = entries;
    report.checksum = bytes.readUInt16LE(entries.length * 32) === 0xebeb ? 'MD5 已验证' : '无 MD5 记录';
    const has = (label, subtype, offset, size) => entries.some(e => e.label === label && e.type === 1 &&
      e.subtype === subtype && e.offset === offset && e.size === size && !e.flags);
    if (has('photos',0x81,0xf20000,0xd0000) && has('resources',0x82,0x620000,0x900000)) report.layout = '独立 photos 分区';
    else if (has('brainfs',0x81,0xa30000,0x5d0000) && has('resources',0x82,0x620000,0x400000)) report.layout = '旧 brainfs 布局';
    else report.layout = '已读取分区表';
  } catch (error) {
    report.error = error.message.replace(/^partitions\.bin\s*/, '').replace(/，请重新上传.*$/, '').slice(0,240);
    return {key,status:'failed',report};
  }
  return {key,status,report};
}

function register(app, db, {apiLimiter, requireAdmin, backup}) {
  app.post('/api/device-diagnostics', apiLimiter, (req,res) => {
    let record;
    try { record = normalize(req.body); }
    catch { return res.status(400).json({error:'检测报告格式无效'}); }
    const {key,status,report} = record;
    // A delayed initial upload must never replace the final result.
    const result = db.prepare(`INSERT INTO device_diagnostics(request_key,created_at,status,report) VALUES(?,?,?,?)
      ON CONFLICT(request_key) DO UPDATE SET status=excluded.status, report=excluded.report
      WHERE device_diagnostics.status='pending' AND excluded.status!='pending'`).run(key,Date.now(),status,JSON.stringify(report));
    if (result.changes) backup();
    const row = db.prepare('SELECT id,status FROM device_diagnostics WHERE request_key=?').get(key);
    res.json({id:'D'+row.id, status:row.status});
  });
  app.get('/api/admin/device-diagnostics', apiLimiter, requireAdmin, (req,res) => {
    const number = String(req.query.number || '').trim();
    const before = Number(req.query.before || Number.MAX_SAFE_INTEGER);
    if ((number && !/^D?\d{1,15}$/i.test(number)) || !Number.isSafeInteger(before) || before<1)
      return res.status(400).json({error:'请输入有效的反馈编号'});
    const rows = number ? db.prepare('SELECT id,created_at,status,report FROM device_diagnostics WHERE id=?').all(Number(number.replace(/^D/i,''))) :
      db.prepare('SELECT id,created_at,status,report FROM device_diagnostics WHERE id<? ORDER BY id DESC LIMIT 31').all(before);
    res.set('Cache-Control','no-store').json({records:rows.slice(0,30).map(row=>({...JSON.parse(row.report),
      id:'D'+row.id, time:row.created_at, status:row.status})), next:rows.length>30 ? rows[29].id : null});
  });
}
module.exports = {register};
