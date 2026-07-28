'use strict';
/**
 * 实时在线人数统计（内存版）
 * - 前端每 15 秒 POST 一次心跳 /api/heartbeat
 * - 超过 OFFLINE_MS 未上报的客户端视为离线并剔除
 * - 注意：单实例内存统计，FaaS 多实例场景下各实例计数独立
 */
const OFFLINE_MS = 45_000;
const MAX_ID_LEN = 64;

const sessions = new Map(); // clientId -> lastSeen(ms)

function sweep() {
  const now = Date.now();
  for (const [id, ts] of sessions) {
    if (now - ts > OFFLINE_MS) sessions.delete(id);
  }
}

function beat(clientId) {
  if (typeof clientId === 'string' && clientId) {
    sessions.set(clientId.slice(0, MAX_ID_LEN), Date.now());
  }
  sweep();
  return sessions.size;
}

function count() {
  sweep();
  return sessions.size;
}

module.exports = { beat, count };
