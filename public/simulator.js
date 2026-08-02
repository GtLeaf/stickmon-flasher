/**
 * StickMon WASM 模拟器入口
 * 点击入口按钮 → 手风琴展开面板 → 懒加载 iframe（/sim/index.html）
 * 再次点击会销毁 iframe，停止 WASM / 音频 / 定时器，语义等同设备关机
 * iframe 内是 Emscripten 编译的真实游戏代码，与页面脚本完全隔离
 */

(function () {
  'use strict';

  const entryBtn = document.getElementById('sim-entry-btn');
  const panel = document.getElementById('sim-panel');
  if (!entryBtn || !panel) return;

  let iframe = null;
  let open = false;

  function openPanel() {
    if (!iframe) {
      iframe = document.createElement('iframe');
      iframe.src = '/assets/sim/index.html';
      iframe.className = 'sim-iframe';
      iframe.setAttribute('title', 'StickMon 模拟器');
      iframe.setAttribute('allow', 'autoplay');
      panel.appendChild(iframe);
    }
    panel.classList.add('open');
    entryBtn.classList.add('active');
    entryBtn.setAttribute('aria-expanded', 'true');
    entryBtn.setAttribute('aria-label', '关闭 StickMon 模拟器（设备关机）');
    open = true;
  }

  function closePanel() {
    panel.classList.remove('open');
    entryBtn.classList.remove('active');
    entryBtn.setAttribute('aria-expanded', 'false');
    entryBtn.removeAttribute('aria-label');
    if (iframe) {
      iframe.remove();
      iframe = null;
    }
    open = false;
  }

  entryBtn.addEventListener('click', () => {
    if (open) closePanel();
    else openPanel();
  });
})();
