'use strict';
/**
 * 全局熔断器：防分布式流量攻击（僵尸网络）导致流量成本失控。
 *
 * 与 per-IP 频控（ratelimit.js）互补：
 *   per-IP 频控防单个来源滥用；熔断器防"每个 IP 都不超限、总量爆表"的攻击。
 *
 * 两道闸（均可用环境变量调整）：
 *   1. 全局请求速率：GLOBAL_REQ_PER_MIN（默认 1200 次/分钟，约 20/s）
 *   2. 全局日出口字节：GLOBAL_DAILY_EGRESS_MB（默认 2048MB/天，仅统计源站出站，
 *      不含对象存储侧——存储侧已有 per-IP 每日配额 + 600s 签名 TTL）
 *
 * 熔断时"保核心、断大头"：模拟器产物（2.1MB）与刷机下载链路 503，
 * 首页 / API JSON / 小静态资源 / 管理端保持可用（每次 <20KB）。
 * 自动恢复：速率闸随滑窗回落即恢复；日字节闸跨日自动重置。
 *
 * 内存实现（单进程部署），重启清零，与 ratelimit 同等语义。
 */

const REQ_WINDOW_MS = 60 * 1000;
const MAX_REQ_PER_MIN = Math.max(10, Number(process.env.GLOBAL_REQ_PER_MIN || 1200));
const MAX_DAILY_EGRESS = Math.max(1, Number(process.env.GLOBAL_DAILY_EGRESS_MB || 2048)) * 1024 * 1024;

let reqTimestamps = [];
let egressBytes = 0;
let egressDay = today();
let trippedReq = false;
let trippedEgress = false;

function today() {
  return new Date().toISOString().slice(0, 10);
}

function rollDay() {
  const d = today();
  if (d === egressDay) return;
  egressDay = d;
  egressBytes = 0;
  if (trippedEgress) {
    trippedEgress = false;
    console.log('[circuit] 跨日重置：日出口流量熔断已恢复');
  }
}

/** 每个入站请求调用（含 404 / 攻击流量），返回速率闸是否熔断 */
function trackRequest() {
  rollDay();
  const now = Date.now();
  const cutoff = now - REQ_WINDOW_MS;
  while (reqTimestamps.length && reqTimestamps[0] <= cutoff) reqTimestamps.shift();
  reqTimestamps.push(now);
  // 攻击态下数组可能膨胀，定期截断（保留最近窗口足够计数即可）
  if (reqTimestamps.length > MAX_REQ_PER_MIN * 3) {
    reqTimestamps = reqTimestamps.slice(-MAX_REQ_PER_MIN * 2);
  }
  const tripped = reqTimestamps.length > MAX_REQ_PER_MIN;
  if (tripped && !trippedReq) {
    console.warn(`[circuit] 全局请求速率超限（>${MAX_REQ_PER_MIN}/min），重资源已熔断`);
  } else if (!tripped && trippedReq) {
    console.log('[circuit] 全局请求速率回落，熔断已恢复');
  }
  trippedReq = tripped;
  return tripped;
}

/** 响应结束时记账源站出站字节 */
function trackEgress(bytes) {
  rollDay();
  egressBytes += bytes;
  if (egressBytes > MAX_DAILY_EGRESS && !trippedEgress) {
    trippedEgress = true;
    console.warn(`[circuit] 全局日出口流量超限（>${Math.round(MAX_DAILY_EGRESS / 1048576)}MB），重资源已熔断至次日`);
  }
}

function isTripped() {
  return trippedReq || trippedEgress;
}

/** 重资源守卫中间件：熔断时 503（模拟器产物 / 刷机下载链路挂载） */
function heavyGuard(req, res, next) {
  if (!isTripped()) return next();
  res.setHeader('Retry-After', trippedEgress ? 3600 : 60);
  res.status(503).json({ error: '站点流量过大，已进入限流保护，请稍后再试' });
}

/** 出站字节记账中间件：挂载在 /assets 静态资源之前 */
function egressMeter(req, res, next) {
  res.on('finish', () => {
    if (res.statusCode !== 200) return;
    const len = Number(res.getHeader('content-length')) || 0;
    if (len > 0) trackEgress(len);
  });
  next();
}

/** 管理端可读的当前状态 */
function stats() {
  rollDay();
  return {
    tripped: isTripped(),
    trippedReq,
    trippedEgress,
    reqPerMin: reqTimestamps.length,
    reqPerMinCap: MAX_REQ_PER_MIN,
    egressTodayMB: +(egressBytes / 1048576).toFixed(1),
    egressDailyCapMB: Math.round(MAX_DAILY_EGRESS / 1048576),
  };
}

module.exports = { trackRequest, trackEgress, heavyGuard, egressMeter, stats, isTripped };
