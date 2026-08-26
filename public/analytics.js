/**
 * StickMon 埋点客户端：匿名会话、页面性能、批量上报。
 * 业务页面通过 window.StickMonAnalytics.track() 记录事件；埋点失败不影响主流程。
 */
(function () {
  'use strict';

  const ENDPOINT = '/api/events';
  const BATCH_SIZE = 20;
  const QUEUE_LIMIT = 100;
  const FLUSH_MS = 5000;
  const SESSION_TIMEOUT_MS = 30 * 60 * 1000;
  const ANONYMOUS_KEY = 'stickmon_analytics_id';
  const SESSION_KEY = 'stickmon_analytics_session';
  const pageStartedAt = Date.now();
  const perfStartedAt = typeof performance !== 'undefined' ? performance.now() : 0;
  const queue = [];
  const pending = new Set();
  let anonymousId;
  let sessionId;
  let sessionStartReason;
  let inFlight = false;
  let pageEnded = false;
  let contentReady = false;
  let contentReadyMs = null;
  let fcpMs = null;
  let lcpMs = null;
  let visibleStart = document.visibilityState === 'visible' ? Date.now() : null;
  let hiddenStart = document.visibilityState === 'hidden' ? Date.now() : null;
  let activeMs = 0;
  let hiddenMs = 0;
  let interactionCount = 0;

  function makeId() {
    try {
      if (crypto.randomUUID) return crypto.randomUUID();
      if (crypto.getRandomValues) {
        const bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const hex = [...bytes].map((n) => n.toString(16).padStart(2, '0')).join('');
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      }
    } catch { /* 隐私模式或不安全上下文可能禁用 crypto */ }
    const hex = () => Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0');
    return `${hex()}-${hex().slice(0, 4)}-4${hex().slice(1, 4)}-8${hex().slice(1, 4)}-${hex()}${hex().slice(0, 4)}`;
  }

  function getAnonymousId() {
    try {
      const existing = localStorage.getItem(ANONYMOUS_KEY);
      if (existing) return existing;
      const created = makeId();
      localStorage.setItem(ANONYMOUS_KEY, created);
      return created;
    } catch {
      return makeId();
    }
  }

  function getSession() {
    const now = Date.now();
    try {
      const raw = sessionStorage.getItem(SESSION_KEY);
      const previous = raw ? JSON.parse(raw) : null;
      if (previous && previous.id && Number.isFinite(previous.lastActivity)) {
        if (now - previous.lastActivity <= SESSION_TIMEOUT_MS) {
          sessionId = previous.id;
          sessionStartReason = 'return';
        } else {
          sessionId = makeId();
          sessionStartReason = 'timeout';
        }
      } else {
        sessionId = makeId();
        sessionStartReason = 'new';
      }
      sessionStorage.setItem(SESSION_KEY, JSON.stringify({ id: sessionId, lastActivity: now }));
    } catch {
      sessionId = makeId();
      sessionStartReason = 'new';
    }
    return sessionId;
  }

  anonymousId = getAnonymousId();
  getSession();

  function browserFamily() {
    const ua = navigator.userAgent || '';
    if (/Edg\//.test(ua)) return 'Edge';
    if (/OPR\//.test(ua)) return 'Opera';
    if (/Chrome\//.test(ua)) return 'Chrome';
    if (/Firefox\//.test(ua)) return 'Firefox';
    if (/Safari\//.test(ua) && !/Chrome\//.test(ua)) return 'Safari';
    return 'Other';
  }

  function viewportClass() {
    return window.matchMedia && window.matchMedia('(max-width: 767px)').matches ? 'mobile' : 'desktop';
  }

  function touchSession() {
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify({ id: sessionId, lastActivity: Date.now() }));
    } catch { /* 会话存储不可用时退化为内存会话 */ }
  }

  function validPropertyValue(value) {
    if (typeof value === 'string') return value.length <= 128;
    if (typeof value === 'boolean') return true;
    if (typeof value === 'number') return Number.isFinite(value);
    if (Array.isArray(value)) {
      return value.length <= 8 && value.every((item) => typeof item === 'string' && item.length <= 128);
    }
    return false;
  }

  function cleanProperties(properties) {
    const output = {};
    if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return output;
    for (const [key, value] of Object.entries(properties)) {
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(key) || !validPropertyValue(value)) continue;
      output[key] = value;
    }
    return output;
  }

  function enqueue(payload) {
    if (queue.length >= QUEUE_LIMIT) queue.splice(0, queue.length - QUEUE_LIMIT + 1);
    queue.push(payload);
    if (queue.length >= BATCH_SIZE) flush();
  }

  function sendBatch(batch, useBeacon) {
    const body = JSON.stringify({ events: batch });
    if (useBeacon && navigator.sendBeacon) {
      try {
        const accepted = navigator.sendBeacon(ENDPOINT, new Blob([body], { type: 'application/json' }));
        if (accepted) return Promise.resolve(true);
      } catch { /* sendBeacon 失败时回退到 keepalive fetch */ }
    }
    return fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    }).then((res) => res.ok).catch(() => false);
  }

  function flush(useBeacon) {
    if (!queue.length || (inFlight && !useBeacon)) return;
    if (useBeacon) {
      // 页面离开时最多发出 5 个批次，兼顾 Beacon 队列容量和最后一段会话数据。
      for (let i = 0; i < 5 && queue.length; i += 1) {
        const batch = queue.splice(0, BATCH_SIZE);
        void sendBatch(batch, true).then((ok) => {
          if (!ok) queue.unshift(...batch.slice(-QUEUE_LIMIT));
        });
      }
      return;
    }
    const batch = queue.splice(0, BATCH_SIZE);
    inFlight = true;
    void sendBatch(batch, false).then((ok) => {
      if (!ok) queue.unshift(...batch.slice(-QUEUE_LIMIT));
    }).finally(() => {
      inFlight = false;
      if (queue.length >= BATCH_SIZE) flush();
    });
  }

  function currentActiveMs(now = Date.now()) {
    return Math.max(0, Math.round(activeMs + (visibleStart === null ? 0 : now - visibleStart)));
  }

  function currentHiddenMs(now = Date.now()) {
    return Math.max(0, Math.round(hiddenMs + (hiddenStart === null ? 0 : now - hiddenStart)));
  }

  function track(event, properties) {
    if (typeof event !== 'string' || !/^[a-z][a-z0-9_]{1,63}$/.test(event)) return null;
    touchSession();
    const payload = {
      event,
      event_id: makeId(),
      schema_version: 1,
      anonymous_id: anonymousId,
      session_id: sessionId,
      occurred_at: new Date().toISOString(),
      properties: cleanProperties({
        page_version: window.STICKMON_PAGE_VERSION || 'dev',
        browser_family: browserFamily(),
        viewport_class: viewportClass(),
        ...properties,
      }),
    };
    enqueue(payload);
    return payload.event_id;
  }

  function markContentReady(firmwareCount) {
    if (contentReady) return;
    contentReady = true;
    contentReadyMs = Math.max(0, Math.round(performance.now() - perfStartedAt));
    track('page_content_ready', {
      firmware_count: Number.isFinite(firmwareCount) ? firmwareCount : 0,
      ready_ms: contentReadyMs,
    });
  }

  function recordPerformance() {
    const navigation = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
    track('page_performance', {
      fcp_ms: fcpMs === null ? undefined : Math.round(fcpMs),
      lcp_ms: lcpMs === null ? undefined : Math.round(lcpMs),
      content_ready_ms: contentReadyMs === null ? undefined : contentReadyMs,
      navigation_type: navigation && navigation.type ? navigation.type : 'unknown',
    });
  }

  function endPage(reason) {
    if (pageEnded) return;
    const now = Date.now();
    if (visibleStart !== null) {
      activeMs += now - visibleStart;
      visibleStart = null;
    }
    if (hiddenStart !== null) {
      hiddenMs += now - hiddenStart;
      hiddenStart = null;
    }
    recordPerformance();
    track('page_session_ended', {
      active_ms: Math.round(activeMs),
      hidden_ms: Math.round(hiddenMs),
      session_duration_ms: Math.max(0, now - pageStartedAt),
      end_reason: reason,
    });
    pageEnded = true;
    flush(true);
  }

  function onVisibilityChange() {
    const now = Date.now();
    if (document.visibilityState === 'hidden') {
      if (visibleStart !== null) {
        activeMs += now - visibleStart;
        visibleStart = null;
      }
      if (hiddenStart === null) hiddenStart = now;
      track('page_session_heartbeat', {
        active_ms: Math.round(activeMs),
        hidden_ms: currentHiddenMs(now),
        interaction_count: interactionCount,
      });
      flush(true);
    } else {
      if (hiddenStart !== null) {
        hiddenMs += now - hiddenStart;
        hiddenStart = null;
      }
      visibleStart = now;
      touchSession();
    }
  }

  function registerInteraction() {
    interactionCount += 1;
    touchSession();
  }

  try {
    const fcpObserver = new PerformanceObserver((list) => {
      const entry = list.getEntries().find((item) => item.name === 'first-contentful-paint');
      if (entry) fcpMs = entry.startTime;
    });
    fcpObserver.observe({ type: 'paint', buffered: true });
  } catch { /* 浏览器不支持 PerformanceObserver 时跳过 */ }
  try {
    const lcpObserver = new PerformanceObserver((list) => {
      const entries = list.getEntries();
      if (entries.length) lcpMs = entries[entries.length - 1].startTime;
    });
    lcpObserver.observe({ type: 'largest-contentful-paint', buffered: true });
  } catch { /* 浏览器不支持 LCP 时跳过 */ }

  document.addEventListener('visibilitychange', onVisibilityChange);
  document.addEventListener('pointerdown', registerInteraction, { capture: true, passive: true });
  document.addEventListener('keydown', registerInteraction, { capture: true, passive: true });
  window.addEventListener('pagehide', () => endPage('pagehide'), { once: true });
  setInterval(() => {
    if (pageEnded || document.visibilityState !== 'visible') return;
    track('page_session_heartbeat', {
      active_ms: currentActiveMs(),
      hidden_ms: currentHiddenMs(),
      interaction_count: interactionCount,
    });
    flush();
  }, 30000);
  setInterval(() => flush(), FLUSH_MS);

  track('page_view', { path: location.pathname, referrer_source: document.referrer ? 'internal_or_external' : 'direct' });
  track('page_session_started', { start_reason: sessionStartReason });
  track('capability_checked', {
    webserial_supported: 'serial' in navigator,
    https_supported: location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname),
    browser_family: browserFamily(),
    viewport_class: viewportClass(),
  });

  window.StickMonAnalytics = {
    track,
    flush: () => flush(false),
    flushBeacon: () => flush(true),
    markContentReady,
    createId: makeId,
    getAnonymousId: () => anonymousId,
    getSessionId: () => sessionId,
    getActiveMs: currentActiveMs,
    getHiddenMs: currentHiddenMs,
  };
})();
