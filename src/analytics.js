'use strict';
/**
 * 埋点接收与 PostHog 转发。
 * POSTHOG_PROJECT_TOKEN 未配置时保留本地校验链路，便于开发环境调试而不向外发送数据。
 */

const crypto = require('node:crypto');

const MAX_EVENTS = 20;
const MAX_BATCH_BYTES = 32 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EVENT_RE = /^[a-z][a-z0-9_]{1,63}$/;
const PROPERTY_RE = /^[a-z][a-z0-9_]{0,63}$/;

const EVENT_NAMES = new Set([
  'page_view', 'page_session_started', 'page_content_ready', 'page_performance',
  'page_session_heartbeat', 'page_session_ended', 'capability_checked',
  'firmware_list_loaded', 'firmware_list_failed', 'firmware_flash_clicked',
  'install_dialog_opened', 'install_started', 'install_phase_changed',
  'install_succeeded', 'install_failed', 'install_cancelled',
  'manifest_requested', 'bin_download_finished', 'bin_download_failed',
  'simulator_open_clicked', 'simulator_ready', 'simulator_first_input',
  'simulator_heartbeat', 'simulator_closed', 'simulator_session_ended',
  'simulator_load_failed', 'slide_impression', 'slide_changed',
  'ad_impression', 'ad_clicked', 'ad_preview_opened', 'ad_closed',
  'debug_opened', 'serial_connected', 'serial_connect_failed',
  // 多游戏 × 多设备：切换游戏/设备组合
  'combo_selected',
]);

const TOKEN = String(process.env.POSTHOG_PROJECT_TOKEN || '').trim();
const DEBUG = process.env.ANALYTICS_DEBUG === '1';
const DEFAULT_HOST = 'https://us.i.posthog.com';
const seenEventIds = new Map();

setInterval(() => {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const [eventId, receivedAt] of seenEventIds) {
    if (receivedAt < cutoff) seenEventIds.delete(eventId);
  }
}, 10 * 60 * 1000).unref();

function getPosthogEndpoint() {
  const raw = String(process.env.POSTHOG_HOST || DEFAULT_HOST).trim().replace(/\/+$/, '');
  try {
    const url = new URL(raw);
    if (!['https:', 'http:'].includes(url.protocol)) throw new Error('invalid protocol');
    return `${url.origin}/batch/`;
  } catch {
    return `${DEFAULT_HOST}/batch/`;
  }
}

function validValue(value) {
  if (typeof value === 'string') return value.length <= 128;
  if (typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
  if (Array.isArray(value)) {
    return value.length <= 8 && value.every((item) => typeof item === 'string' && item.length <= 128);
  }
  return false;
}

function validateEvent(event, index) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return `events[${index}] 必须是对象`;
  if (typeof event.event !== 'string' || !EVENT_RE.test(event.event) || !EVENT_NAMES.has(event.event)) {
    return `events[${index}].event 不在白名单中`;
  }
  if (typeof event.event_id !== 'string' || !UUID_RE.test(event.event_id)) {
    return `events[${index}].event_id 必须是 UUID`;
  }
  if (event.schema_version !== 1) return `events[${index}].schema_version 不支持`;
  if (typeof event.anonymous_id !== 'string' || event.anonymous_id.length < 1 || event.anonymous_id.length > 200) {
    return `events[${index}].anonymous_id 无效`;
  }
  if (typeof event.session_id !== 'string' || event.session_id.length < 1 || event.session_id.length > 200) {
    return `events[${index}].session_id 无效`;
  }
  if (typeof event.occurred_at !== 'string' || !Number.isFinite(Date.parse(event.occurred_at))) {
    return `events[${index}].occurred_at 无效`;
  }
  if (!event.properties || typeof event.properties !== 'object' || Array.isArray(event.properties)) {
    return `events[${index}].properties 必须是对象`;
  }
  for (const [key, value] of Object.entries(event.properties)) {
    if (!PROPERTY_RE.test(key) || !validValue(value)) return `events[${index}].properties.${key} 类型或长度无效`;
  }
  return null;
}

function posthogEvent(event) {
  return {
    event: event.event,
    timestamp: event.occurred_at,
    properties: {
      ...event.properties,
      distinct_id: event.anonymous_id,
      session_id: event.session_id,
      event_id: event.event_id,
      schema_version: event.schema_version,
      // 按 PostHog 文档关闭匿名事件的 person profile 处理，避免额外创建用户画像。
      $process_person_profile: false,
    },
  };
}

async function forward(events) {
  if (!TOKEN) return { configured: false, ok: true };
  if (!events.length) return { configured: true, ok: true };
  if (typeof fetch !== 'function') return { configured: true, ok: false };
  try {
    const response = await fetch(getPosthogEndpoint(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: TOKEN, historical_migration: false, batch: events.map(posthogEvent) }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      console.warn(`[analytics] PostHog 返回 HTTP ${response.status}`);
      return { configured: true, ok: false };
    }
    return { configured: true, ok: true };
  } catch (error) {
    console.warn('[analytics] PostHog 转发失败:', error.message);
    return { configured: true, ok: false };
  }
}

function logAccepted(events, forwarding) {
  if (!DEBUG) return;
  const names = events.map((event) => event.event).join(', ');
  console.info(`[analytics] accepted=${events.length} forwarding=${forwarding} events=[${names}]`);
}

async function handleEvents(req, res) {
  const body = req.body;
  if (!body || !Array.isArray(body.events) || body.events.length < 1 || body.events.length > MAX_EVENTS) {
    return res.status(400).json({ ok: false, error: `events 数量必须为 1-${MAX_EVENTS}` });
  }
  if (Buffer.byteLength(JSON.stringify(body), 'utf8') > MAX_BATCH_BYTES) {
    return res.status(413).json({ ok: false, error: '埋点批次超过 32KB' });
  }
  for (let i = 0; i < body.events.length; i += 1) {
    const error = validateEvent(body.events[i], i);
    if (error) return res.status(400).json({ ok: false, error });
  }

  const duplicates = [];
  const events = body.events.filter((event) => {
    // 旧页面仍可能混发串口连接失败事件，只丢弃这一项，保留同批的其他事件。
    if (event.event === 'serial_connect_failed') return false;
    if (seenEventIds.has(event.event_id)) {
      duplicates.push(event.event_id);
      return false;
    }
    seenEventIds.set(event.event_id, Date.now());
    return true;
  }).map((event) => ({
    ...event,
    received_at: new Date().toISOString(),
  }));
  logAccepted(events, !!TOKEN);

  // Coze 在响应结束后可能立即挂起实例，转发必须在请求生命周期内完成。
  // 浏览器上报本身不阻塞业务流程；失败返回 503，由客户端保留原 event_id 重试。
  const result = await forward(events);
  if (TOKEN && !result.ok) {
    events.forEach((event) => seenEventIds.delete(event.event_id));
    res.setHeader('Retry-After', '5');
    return res.status(503).json({
      ok: false,
      accepted: 0,
      duplicates: duplicates.length,
      forwarding: true,
      forwarded: false,
      error: 'posthog_forward_failed',
    });
  }

  return res.status(202).json({
    ok: true,
    accepted: events.length,
    duplicates: duplicates.length,
    forwarding: result.configured,
    forwarded: result.configured && result.ok,
  });
}

/** 记录服务端事实事件（无访客上下文时使用固定 server distinct_id）。 */
function recordServerEvent(event, properties = {}) {
  if (!EVENT_NAMES.has(event)) return;
  const item = {
    event,
    event_id: crypto.randomUUID(),
    schema_version: 1,
    anonymous_id: 'server',
    session_id: 'server',
    occurred_at: new Date().toISOString(),
    properties,
  };
  const error = validateEvent(item, 0);
  if (error) {
    console.warn('[analytics] 服务端事件未通过校验:', error);
    return;
  }
  logAccepted([item], !!TOKEN);
  void forward([item]);
}

module.exports = {
  handleEvents,
  recordServerEvent,
  EVENT_NAMES,
  MAX_EVENTS,
  MAX_BATCH_BYTES,
};
