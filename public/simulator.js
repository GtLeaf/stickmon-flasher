/**
 * StickMon 浏览器模拟器
 * Canvas 160×80 像素，3x 放大显示
 * 设备外壳 CSS 绘制，M5StickS3 红色主题
 * 交互：A 键喂食 / B 键洗澡 / 长按探索
 */

(function () {
  'use strict';

  const SCREEN_W = 160;
  const SCREEN_H = 80;
  const SCALE = 3;

  // ============ 精灵：用 Canvas 原语绘制像素宠物 ============
  function drawPet(ctx, frame, state) {
    const cx = 80, cy = 48; // 宠物中心
    let bounceY = 0;
    let eyeH = 4;
    let mouthArc = 0;

    if (state === 'idle') {
      bounceY = Math.sin(frame * 0.08) * 3;
      mouthArc = 0.1;
    } else if (state === 'happy') {
      bounceY = Math.sin(frame * 0.2) * 6;
      eyeH = 2;
      mouthArc = 0.6;
    } else if (state === 'clean') {
      bounceY = 0;
      eyeH = 2;
      mouthArc = 0.4;
    } else if (state === 'explore') {
      const t = frame % 80;
      if (t < 40) { bounceY = 0; mouthArc = 0.2; }
      else { bounceY = Math.sin((t - 40) * 0.3) * 4; mouthArc = 0.5; }
    }

    const y = cy + bounceY;

    // 身体（椭圆）
    ctx.fillStyle = '#F5A623';
    ctx.beginPath();
    ctx.ellipse(cx, y, 14, 12, 0, 0, Math.PI * 2);
    ctx.fill();

    // 耳朵 / 触角
    ctx.fillStyle = '#E8911A';
    ctx.beginPath();
    ctx.ellipse(cx - 10, y - 14, 4, 6, -0.3, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(cx + 10, y - 14, 4, 6, 0.3, 0, Math.PI * 2);
    ctx.fill();

    // 眼睛
    ctx.fillStyle = '#FFF';
    ctx.fillRect(cx - 7, y - 5, 6, eyeH + 2);
    ctx.fillRect(cx + 1, y - 5, 6, eyeH + 2);
    ctx.fillStyle = '#222';
    ctx.fillRect(cx - 5, y - 4, 3, eyeH);
    ctx.fillRect(cx + 3, y - 4, 3, eyeH);

    // 嘴
    ctx.strokeStyle = '#C0392B';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(cx, y + 3, 4, mouthArc, Math.PI - mouthArc);
    ctx.stroke();

    // 小脚
    ctx.fillStyle = '#E8911A';
    ctx.fillRect(cx - 8, y + 10, 5, 4);
    ctx.fillRect(cx + 3, y + 10, 5, 4);

    // happy 特效：星星
    if (state === 'happy') {
      ctx.fillStyle = '#FFD700';
      for (let i = 0; i < 3; i++) {
        const sx = cx - 20 + (frame * 2 + i * 30) % 60;
        const sy = y - 22 + Math.sin(frame * 0.3 + i) * 5;
        drawStar(ctx, sx, sy, 3);
      }
    }

    // clean 特效：水滴
    if (state === 'clean') {
      ctx.strokeStyle = '#5DADE2';
      ctx.lineWidth = 1;
      for (let i = 0; i < 3; i++) {
        const dx = cx - 15 + i * 15;
        const dy = y - 18 + Math.sin(frame * 0.3 + i) * 4;
        ctx.beginPath();
        ctx.moveTo(dx, dy);
        ctx.lineTo(dx - 2, dy + 4);
        ctx.stroke();
      }
    }
  }

  function drawStar(ctx, x, y, r) {
    ctx.beginPath();
    for (let i = 0; i < 5; i++) {
      const a = (i * 4 * Math.PI) / 5 - Math.PI / 2;
      const px = x + Math.cos(a) * r;
      const py = y + Math.sin(a) * r;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fill();
  }

  // ============ 游戏状态机 ============
  function createGame() {
    return {
      state: 'idle',      // idle | happy | clean | explore
      stateTimer: 0,      // 特殊状态剩余帧数
      hunger: 80,         // 0-100，越低越饿
      clean: 80,          // 0-100，越低越脏
      frame: 0,
      msg: '',
      msgTimer: 0,
    };
  }

  function updateGame(g, action) {
    if (g.stateTimer > 0) {
      g.stateTimer--;
      if (g.stateTimer === 0) {
        g.state = 'idle';
        g.msg = '';
        g.msgTimer = 0;
      }
    }

    if (g.state !== 'idle') return; // 特殊状态中不接受操作

    if (action === 'feed') {
      g.state = 'happy';
      g.stateTimer = 90; // ~3 秒 @30fps
      g.hunger = Math.min(100, g.hunger + 25);
      g.msg = '好吃！';
      g.msgTimer = 60;
    } else if (action === 'shower') {
      g.state = 'clean';
      g.stateTimer = 90;
      g.clean = Math.min(100, g.clean + 25);
      g.msg = '干净了~';
      g.msgTimer = 60;
    } else if (action === 'explore') {
      g.state = 'explore';
      g.stateTimer = 80;
      g.hunger = Math.max(0, g.hunger - 10);
      g.msg = '探索中...';
      g.msgTimer = 60;
    }

    // 自然衰减（每帧）
    g.hunger = Math.max(0, g.hunger - 0.03);
    g.clean = Math.max(0, g.clean - 0.02);
  }

  // ============ 渲染主循环 ============
  function renderFrame(ctx, game) {
    const g = game;
    g.frame++;

    // 自然衰减
    if (g.state === 'idle') {
      g.hunger = Math.max(0, g.hunger - 0.03);
      g.clean = Math.max(0, g.clean - 0.02);
    }

    // 状态计时器
    if (g.stateTimer > 0) {
      g.stateTimer--;
      if (g.stateTimer === 0) { g.state = 'idle'; g.msg = ''; g.msgTimer = 0; }
    }
    if (g.msgTimer > 0) g.msgTimer--;

    // 清屏（深灰背景，模拟 TFT 屏）
    ctx.fillStyle = '#1a1a2e';
    ctx.fillRect(0, 0, SCREEN_W, SCREEN_H);

    // 状态栏
    const barY = 3;
    const barH = 5;
    const barW = 50;
    // 饥饿条
    ctx.fillStyle = '#333';
    ctx.fillRect(5, barY, barW, barH);
    ctx.fillStyle = g.hunger > 30 ? '#27AE60' : '#E74C3C';
    ctx.fillRect(5, barY, barW * (g.hunger / 100), barH);
    // 清洁条
    ctx.fillStyle = '#333';
    ctx.fillRect(SCREEN_W - barW - 5, barY, barW, barH);
    ctx.fillStyle = '#3498DB';
    ctx.fillRect(SCREEN_W - barW - 5, barY, barW * (g.clean / 100), barH);

    // 标签
    ctx.fillStyle = '#666';
    ctx.font = '7px monospace';
    ctx.fillText('FOOD', 5, barY + barH + 6);
    ctx.fillText('CLEAN', SCREEN_W - barW - 5, barY + barH + 6);

    // 宠物
    drawPet(ctx, g.frame, g.state);

    // 提示文字
    if (g.msg && g.msgTimer > 0) {
      ctx.fillStyle = '#FFF';
      ctx.font = '8px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(g.msg, SCREEN_W / 2, SCREEN_H - 5);
      ctx.textAlign = 'start';
    }

    // 底部提示（空闲时）
    if (g.state === 'idle' && !g.msg) {
      ctx.fillStyle = '#555';
      ctx.font = '6px monospace';
      ctx.textAlign = 'center';
      ctx.fillText('[A] 喂食  [B] 洗澡  [按住A] 探索', SCREEN_W / 2, SCREEN_H - 5);
      ctx.textAlign = 'start';
    }
  }

  // ============ 初始化模拟器 DOM ============
  function createSimulator(container) {
    // 设备外壳
    const shell = document.createElement('div');
    shell.className = 'sim-shell';
    shell.innerHTML = `
      <div class="sim-device">
        <div class="sim-screen-wrap">
          <canvas class="sim-canvas" width="${SCREEN_W}" height="${SCREEN_H}"></canvas>
          <button class="sim-rotate-handle" title="拖动旋转视角" aria-label="旋转视角"></button>
        </div>
        <div class="sim-buttons">
          <button class="sim-btn sim-btn-a" id="sim-btn-a">A</button>
          <button class="sim-btn sim-btn-b" id="sim-btn-b">B</button>
        </div>
        <div class="sim-brand">STICK S3</div>
      </div>
    `;
    container.appendChild(shell);

    // Canvas 上下文
    const canvas = shell.querySelector('.sim-canvas');
    canvas.width = SCREEN_W;
    canvas.height = SCREEN_H;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = false;

    // 游戏状态
    const game = createGame();

    // 渲染循环 (30fps)
    let animId;
    function loop() {
      renderFrame(ctx, game);
      animId = requestAnimationFrame(loop);
    }
    animId = requestAnimationFrame(loop);

    // 按键事件
    const btnA = shell.querySelector('#sim-btn-a');
    const btnB = shell.querySelector('#sim-btn-b');

    let pressTimer = null;
    let isLongPress = false;

    btnA.addEventListener('pointerdown', () => {
      isLongPress = false;
      pressTimer = setTimeout(() => {
        isLongPress = true;
        updateGame(game, 'explore');
      }, 600);
    });

    btnA.addEventListener('pointerup', () => {
      if (pressTimer) clearTimeout(pressTimer);
      if (!isLongPress) updateGame(game, 'feed');
      pressTimer = null;
    });

    btnA.addEventListener('pointerleave', () => {
      if (pressTimer) clearTimeout(pressTimer);
      pressTimer = null;
    });

    btnB.addEventListener('pointerdown', () => {
      updateGame(game, 'shower');
    });

    // 旋转拖拽
    let rotateX = 0, rotateY = 0;
    const rotateHandle = shell.querySelector('.sim-rotate-handle');
    const deviceEl = shell.querySelector('.sim-device');
    let dragging = false, dragStartX, dragStartY, startRotX, startRotY;

    rotateHandle.addEventListener('pointerdown', (e) => {
      dragging = true;
      dragStartX = e.clientX;
      dragStartY = e.clientY;
      startRotX = rotateX;
      startRotY = rotateY;
      e.preventDefault();
      e.stopPropagation();
    });

    window.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - dragStartX;
      const dy = e.clientY - dragStartY;
      rotateY = startRotY + dx * 0.3;
      rotateX = startRotX - dy * 0.3;
      rotateX = Math.max(-30, Math.min(30, rotateX));
      rotateY = Math.max(-40, Math.min(40, rotateY));
      deviceEl.style.transform =
        `perspective(600px) rotateX(${rotateX}deg) rotateY(${rotateY}deg)`;
    });

    window.addEventListener('pointerup', () => {
      dragging = false;
    });

    return {
      destroy() {
        cancelAnimationFrame(animId);
        shell.remove();
      },
    };
  }

  // ============ 入口按钮 ============
  function initEntrance() {
    const btn = document.getElementById('sim-entry-btn');
    if (!btn) return;

    btn.addEventListener('click', () => {
      // 如果已存在模拟器，切换展开/收起
      const panel = document.getElementById('sim-panel');
      if (!panel) return;

      const existing = document.getElementById('sim-container');
      if (existing) {
        const open = panel.classList.contains('open');
        if (open) {
          panel.classList.remove('open');
          btn.innerHTML = '<span class="sim-entry-icon">▸</span> 体验 StickMon';
        } else {
          panel.classList.add('open');
          btn.innerHTML = '<span class="sim-entry-icon">▾</span> 收起模拟器';
        }
        return;
      }

      // 创建容器
      const container = document.createElement('div');
      container.id = 'sim-container';
      container.className = 'sim-container';

      // 将容器插入到 sim-panel 中，然后展开
      const panel = document.getElementById('sim-panel');
      if (panel) {
        panel.appendChild(container);
        // 下一帧展开（让浏览器先渲染 0 高度状态再过渡）
        requestAnimationFrame(() => {
          panel.classList.add('open');
        });
      }
      btn.innerHTML = '<span class="sim-entry-icon">▾</span> 收起模拟器';

      createSimulator(container);
    });
  }

  // 页面加载后初始化
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initEntrance);
  } else {
    initEntrance();
  }
})();
