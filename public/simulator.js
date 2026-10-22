/**
 * 模拟器入口（多游戏 × 多设备）
 * 点击入口按钮 → 手风琴展开面板 → 懒加载 iframe（当前组合的模拟器产物）
 * 再次点击会销毁 iframe，停止 WASM / 音频 / 定时器，语义等同设备关机
 * iframe 内是 Emscripten 编译的真实游戏代码，与页面脚本完全隔离
 *
 * 多组合：index.html 通过 window.StickMonSimulator.setTarget({...}) 指定
 * 当前组合的模拟器入口（src）与游戏/设备名；切换组合时若面板开着会先销毁。
 * 埋点统一附带 game / device 属性，便于按组合拆分分析。
 */

(function () {
  'use strict';

  const entryBox = document.getElementById('sim-entry');
  const entryBtn = document.getElementById('sim-entry-btn');
  const entryText = entryBtn && entryBtn.querySelector('.sim-entry-text');
  const panel = document.getElementById('sim-panel');
  if (!entryBtn || !panel) return;
  const A = window.StickMonAnalytics || {
    track: () => {},
    createId: () => `${Date.now()}-${Math.random()}`,
    flushBeacon: () => {},
  };

  // 默认目标（兼容旧调用：未 setTarget 时指向 StickMon × StickS3）
  let target = {
    src: '/assets/sim/index.html',
    gameSlug: 'stickmon',
    deviceSlug: 'sticks3',
    gameName: 'StickMon',
    deviceName: 'StickS3',
  };

  let iframe = null;
  let open = false;
  let session = null;
  let closing = null;
  let closeReply = null;
  let targetRevision = 0;
  const warning = document.createElement('p');
  warning.className = 'sim-warning';
  warning.setAttribute('role', 'status');
  warning.hidden = true;
  panel.after(warning);

  function comboProps() {
    return { game: target.gameSlug, device: target.deviceSlug };
  }

  function activeMs(now = Date.now()) {
    if (!session) return 0;
    return Math.max(0, Math.round(session.activeMs + (session.activeStart === null ? 0 : now - session.activeStart)));
  }

  function hiddenMs(now = Date.now()) {
    if (!session) return 0;
    return Math.max(0, Math.round(session.hiddenMs + (session.hiddenStart === null ? 0 : now - session.hiddenStart)));
  }

  function settleActive(now = Date.now()) {
    if (!session || session.activeStart === null) return;
    session.activeMs += now - session.activeStart;
    session.activeStart = null;
  }

  function emitHeartbeat() {
    if (!session || !session.ready || !open) return;
    A.track('simulator_heartbeat', {
      ...comboProps(),
      simulator_session_id: session.id,
      active_ms: activeMs(),
      hidden_ms: hiddenMs(),
      input_count: session.inputCount,
      last_input_type: session.lastInputType || 'none',
    });
    A.flushBeacon();
  }

  function endSession(reason) {
    if (!session || session.ended) return;
    const now = Date.now();
    settleActive(now);
    if (session.hiddenStart !== null) {
      session.hiddenMs += now - session.hiddenStart;
      session.hiddenStart = null;
    }
    session.ended = true;
    const event = reason === 'user_closed' ? 'simulator_closed' : 'simulator_session_ended';
    A.track(event, {
      ...comboProps(),
      simulator_session_id: session.id,
      active_ms: activeMs(now),
      hidden_ms: hiddenMs(now),
      input_count: session.inputCount,
      last_input_type: session.lastInputType || 'none',
      close_reason: reason,
    });
    A.flushBeacon();
    clearTimeout(session.loadTimer);
  }

  function handleSimulatorMessage(event) {
    if (!iframe || event.source !== iframe.contentWindow || event.origin !== location.origin) return;
    const data = event.data;
    if (!data || data.source !== 'stickmon-simulator' || !session) return;
    if (data.type === 'resize') {
      if (Number.isFinite(data.height)) {
        const height = Math.max(280, Math.min(1600, Math.ceil(data.height)));
        iframe.style.height = `${height}px`;
        panel.style.setProperty('--sim-height', `${height}px`);
      }
      return;
    }
    if (data.type === 'closed') {
      if (closeReply && data.requestId === closeReply.requestId) closeReply.resolve(data.saved === true);
      return;
    }
    if (data.type === 'ready') {
      if (session.ready) return;
      session.ready = true;
      session.lifecycleVersion = data.lifecycleVersion === 1 ? 1 : 0;
      session.readyAt = Date.now();
      session.activeStart = document.visibilityState === 'visible' ? session.readyAt : null;
      A.track('simulator_ready', {
        ...comboProps(),
        simulator_session_id: session.id,
        load_ms: Math.max(0, session.readyAt - session.openedAt),
        simulator_version: typeof data.simulatorVersion === 'string' ? data.simulatorVersion : 'web',
      });
      return;
    }
    if (data.type === 'load_failed') {
      if (!session.ended && !session.ready && !session.loadFailed) {
        session.loadFailed = true;
        A.track('simulator_load_failed', {
          ...comboProps(),
          error_code: 'runtime_error',
          load_ms: Math.max(0, Date.now() - session.openedAt),
        });
        A.flushBeacon();
      }
      return;
    }
    if (data.type !== 'input' || !session.ready || session.ended) return;
    session.inputCount += 1;
    session.lastInputType = ['button', 'keyboard', 'shake', 'touch'].includes(data.inputType) ? data.inputType : 'button';
    if (!session.firstInput) {
      session.firstInput = true;
      A.track('simulator_first_input', {
        ...comboProps(),
        simulator_session_id: session.id,
        input_type: session.lastInputType,
        first_input_ms: Math.max(0, Date.now() - session.readyAt),
      });
    }
  }

  window.addEventListener('message', handleSimulatorMessage);
  document.addEventListener('visibilitychange', () => {
    if (!session || !session.ready || session.ended) return;
    const now = Date.now();
    if (document.visibilityState === 'hidden') {
      if (iframe && session.lifecycleVersion) iframe.contentWindow.postMessage({source:'stickmon-host',type:'pause'}, location.origin);
      settleActive(now);
      if (session.hiddenStart === null) session.hiddenStart = now;
      emitHeartbeat();
    } else {
      if (session.hiddenStart !== null) {
        session.hiddenMs += now - session.hiddenStart;
        session.hiddenStart = null;
      }
      session.activeStart = now;
      if (iframe && session.lifecycleVersion) iframe.contentWindow.postMessage({source:'stickmon-host',type:'resume'}, location.origin);
    }
  });
  window.addEventListener('pagehide', () => {
    if (open) endSession('pagehide');
  }, { once: true });

  function openPanel() {
    if (closing) return;
    warning.hidden = true;
    panel.style.removeProperty('--sim-height');
    A.track('simulator_open_clicked', { ...comboProps(), open_source: 'entry_button' });
    session = {
      id: A.createId(),
      openedAt: Date.now(),
      readyAt: 0,
      activeStart: null,
      hiddenStart: null,
      activeMs: 0,
      hiddenMs: 0,
      inputCount: 0,
      lastInputType: null,
      firstInput: false,
      ready: false,
      loadFailed: false,
      ended: false,
      loadTimer: null,
    };
    if (!iframe) {
      iframe = document.createElement('iframe');
      iframe.src = target.src;
      iframe.className = 'sim-iframe';
      iframe.setAttribute('title', `${target.gameName} · ${target.deviceName} 模拟器`);
      iframe.setAttribute('allow', 'autoplay');
      iframe.addEventListener('error', () => {
        if (!session || session.ended || session.ready || session.loadFailed) return;
        session.loadFailed = true;
        A.track('simulator_load_failed', {
          ...comboProps(),
          error_code: 'iframe_error',
          load_ms: Math.max(0, Date.now() - session.openedAt),
        });
        A.flushBeacon();
      }, { once: true });
      panel.appendChild(iframe);
    }
    session.loadTimer = setTimeout(() => {
      if (!session || session.ready || session.loadFailed || !open) return;
      session.loadFailed = true;
      A.track('simulator_load_failed', {
        ...comboProps(),
        error_code: 'runtime_timeout',
        load_ms: Math.max(0, Date.now() - session.openedAt),
      });
      A.flushBeacon();
    }, 60000);
    panel.classList.add('open');
    entryBtn.classList.add('active');
    entryBtn.setAttribute('aria-expanded', 'true');
    entryBtn.setAttribute('aria-label', `关闭 ${target.gameName} 模拟器（设备关机）`);
    open = true;
  }

  function closePanel() {
    if (closing) return closing;
    if (!open) return Promise.resolve();
    const currentFrame = iframe;
    // Older Stick bundles do not implement the save handshake.
    const needsSave = currentFrame && session && session.ready && session.lifecycleVersion === 1;
    closing = (async () => {
      entryBtn.disabled = true;
      if (needsSave) {
        const saved = await new Promise(resolve => {
          const requestId = A.createId();
          const timer = setTimeout(() => resolve(false), 2000);
          closeReply = {requestId, resolve: value => {clearTimeout(timer); resolve(value);}};
          currentFrame.contentWindow.postMessage({source:'stickmon-host',type:'close',requestId}, location.origin);
        });
        closeReply = null;
        if (!saved) {
          warning.textContent = '试玩进度未能确认保存，下次打开将恢复最近一次成功保存的进度。';
          warning.hidden = false;
        }
      }
      endSession('user_closed');
      panel.classList.remove('open');
      entryBtn.classList.remove('active');
      entryBtn.setAttribute('aria-expanded', 'false');
      entryBtn.removeAttribute('aria-label');
      if (currentFrame) currentFrame.remove();
      iframe = null;
      open = false;
    })().finally(() => {closing = null; entryBtn.disabled = false;});
    return closing;
  }

  entryBtn.addEventListener('click', () => {
    if (open) closePanel();
    else openPanel();
  });

  function renderEntryText() {
    if (entryText) entryText.textContent = `试玩 ${target.deviceName || target.gameName}`;
  }

  // 多组合入口：切换当前模拟器目标。面板开着时先销毁（等同关机），再指向新组合。
  window.StickMonSimulator = {
    async setTarget(next) {
      if (!next || !next.src) return;
      const revision = ++targetRevision;
      if (open) await closePanel();
      if (revision !== targetRevision) return;
      target = {
        src: next.src,
        gameSlug: next.gameSlug || 'unknown',
        deviceSlug: next.deviceSlug || 'unknown',
        gameName: next.gameName || '模拟器',
        deviceName: next.deviceName || '',
      };
      renderEntryText();
    },
    isOpen: () => open,
    close: () => { ++targetRevision; return closePanel(); },
  };
  renderEntryText();
})();
