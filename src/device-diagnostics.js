'use strict';
const {createHash} = require('node:crypto');
const md5 = bytes => createHash('md5').update(bytes).digest('hex');

const statuses = new Set(['pending', 'insecure', 'unsupported', 'policy', 'cancelled', 'busy', 'failed', 'read']);
const stages = ['browser', 'select', 'connect', 'identity', 'table'];
function bounded(value, max) {
  if (typeof value !== 'string' || value.length > max) throw Error('invalid string');
  return value;
}
async function normalize(body) {
  const {key, status, browser, stage, attempt = 0} = body;
  if (!Number.isSafeInteger(attempt) || attempt < 0) throw Error('invalid attempt');
  if (!/^[0-9a-f]{32}$/.test(bounded(key,32)) || !statuses.has(status) || !stages.includes(stage)) throw Error('invalid report');
  if (typeof browser.secure !== 'boolean' || typeof browser.serial !== 'boolean' ||
      ![true,false,null].includes(browser.policy)) throw Error('invalid browser');
  const report = {browser:{name:bounded(browser.name,64), os:bounded(browser.os,40),
    secure:browser.secure, serial:browser.serial, policy:browser.policy}, stage};
  if (['usb','serial'].includes(browser.transport)) report.browser.transport = browser.transport;
  if (body.error) report.error = bounded(body.error,240);
  if (body.resetWarning === true) report.resetWarning = true;
  if (body.chip) report.chip = bounded(body.chip,32);
  if (body.bytes != null) {
    if (!Number.isSafeInteger(body.bytes) || body.bytes < 1 || body.bytes > 0x40000000) throw Error('invalid flash size');
    report.bytes = body.bytes;
  }
  if (status !== 'read') return {key,attempt,status,report};
  if (!report.bytes || !report.chip || !/^[A-Za-z0-9+/]{4096}$/.test(bounded(body.table,4096))) throw Error('invalid table');
  // 报告只传 0xc00 字节的 ESP-IDF 分区表，不上传同一扇区的其余内容。
  const table = new Uint8Array(4096).fill(255);
  table.set(Buffer.from(body.table,'base64'));
  try {
    const {inspectSourceTable} = await import('../public/flash-core/source-table.mjs');
    const info = inspectSourceTable(table,{family:report.chip,flashSize:report.bytes},md5);
    report.entries = info.entries;
    report.checksum = info.checked ? 'MD5 已验证' : '无 MD5 记录';
    report.layout = info.description;
  } catch (error) {
    report.error = error.message.replace(/^partitions\.bin\s*/, '').replace(/，请重新上传.*$/, '').slice(0,240);
    return {key,attempt,status:'failed',report};
  }
  return {key,attempt,status,report};
}

function register(app, db, {apiLimiter, requireAdmin, backup}) {
  app.post('/api/device-diagnostics', apiLimiter, (req,res,next) => {
    normalize(req.body).then(record => saveReport(record,res),
      () => res.status(400).json({error:'检测报告格式无效'})).catch(next);
  });
  function saveReport({key,attempt,status,report},res) {
    // 兼容旧页面的预上报、用户取消和连接失败，不占用检测编号与最近 100 条名额。
    if (status !== 'read' && !(status === 'failed' && ['identity','table'].includes(report.stage))) {
      return res.json({ignored:true});
    }
    // 同一弹窗按尝试序号更新，迟到的请求和重复上报不能覆盖结果。
    const result = db.prepare(`INSERT INTO device_diagnostics(request_key,created_at,status,report,attempt) VALUES(?,?,?,?,?)
      ON CONFLICT(request_key) DO UPDATE SET status=excluded.status, report=excluded.report, attempt=excluded.attempt
      WHERE excluded.attempt > device_diagnostics.attempt OR
        (excluded.attempt=device_diagnostics.attempt AND device_diagnostics.status='pending' AND excluded.status!='pending')`).run(key,Date.now(),status,JSON.stringify(report),attempt);
    if (result.changes) backup();
    const row = db.prepare('SELECT id,status FROM device_diagnostics WHERE request_key=?').get(key);
    res.json({id:'D'+row.id, status:row.status});
  }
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
