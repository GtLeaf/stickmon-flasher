/**
 * StickMon WASM 模拟器入口
 * 点击入口按钮 → 手风琴展开面板 → 懒加载 iframe（/sim/index.html）
 * iframe 内是 Emscripten 编译的真实游戏代码，与页面脚本完全隔离
 */

(function () {
  'use strict';

  const entryBtn = document.getElementById('sim-entry-btn');
  const panel = document.getElementById('sim-panel');
  if (!entryBtn || !panel) return;

  let loaded = false;
  let open = false;

  function openPanel() {
    if (!loaded) {
      const iframe = document.createElement('iframe');
      iframe.src = '/assets/sim/index.html?v=3';
      iframe.className = 'sim-iframe';
      iframe.setAttribute('title', 'StickMon 模拟器');
      iframe.setAttribute('allow', 'autoplay');
      panel.appendChild(iframe);
      loaded = true;
    }
    panel.classList.add('open');
    entryBtn.classList.add('active');
    open = true;
  }

  function closePanel() {
    panel.classList.remove('open');
    entryBtn.classList.remove('active');
    open = false;
  }

  entryBtn.addEventListener('click', () => {
    if (open) closePanel();
    else openPanel();
  });
})();
