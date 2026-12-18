// 只读取应用串口。打开、读循环和关闭共用同一次任务，交出端口前等待它结束。
export function createSerialReader(onText, onState, onConnected) {
  let active;
  async function read(job, port) {
    let opened = false;
    let reason = '设备已断开';
    const decoder = new TextDecoder();
    try {
      await port.open({ baudRate: 115200, bufferSize: 65536 });
      opened = true;
      if (job.stopping) return;
      job.reader = port.readable.getReader();
      onState('已连接，等待设备日志');
      onConnected?.();
      while (!job.stopping) {
        const {value, done} = await job.reader.read();
        if (done) break;
        const text = decoder.decode(value, {stream:true});
        if (text) onText(text);
      }
    } catch (error) {
      reason = opened ? '设备已断开。' + error.message : '无法打开串口。' + error.message;
    } finally {
      const tail = decoder.decode();
      if (tail) onText(tail);
      job.reader?.releaseLock();
      try {
        if (opened) await port.close();
      } catch (error) {
        if (job.stopping) throw error;
        reason += '。' + error.message;
      } finally {
        active = undefined;
        if (!job.stopping) onState(reason, true);
      }
    }
  }
  return {
    start(port) {
      if (active) return;
      const job = active = {stopping:false};
      onState('正在打开串口…');
      job.done = read(job, port);
      return job.done;
    },
    async stop() {
      const job = active;
      if (!job) return;
      job.stopping = true;
      try { await job.reader?.cancel(); } catch { /* 拔线后读流可能已关闭。 */ }
      await job.done;
    },
  };
}

export function createMonitorPanel(panel, reconnect, onLost) {
  const output = panel.querySelector('pre');
  const status = panel.querySelector('.monitor-status');
  const pause = panel.querySelector('.monitor-pause');
  const retry = panel.querySelector('.monitor-reconnect');
  const copy = panel.querySelector('.monitor-copy');
  let text = '', paused = false, timer, receiving = false;
  function draw() {
    clearTimeout(timer);
    timer = undefined;
    const scrollTop = output.scrollTop;
    output.textContent = text;
    output.scrollTop = paused ? scrollTop : output.scrollHeight;
  }
  const reader = createSerialReader(chunk => {
    // 限制长时间运行的内存占用，也能处理持续没有换行的输出。
    text = (text + chunk).slice(-262144);
    if (!receiving) { status.textContent = '正在接收设备日志'; receiving = true; }
    if (!timer) timer = setTimeout(draw, 80);
  }, (message, lost) => {
    status.textContent = message;
    if (lost) { retry.hidden = false; onLost(); }
  });
  retry.onclick = reconnect;
  pause.onclick = () => {
    paused = !paused;
    pause.textContent = paused ? '恢复滚动' : '暂停滚动';
    pause.setAttribute('aria-pressed', String(paused));
    draw();
  };
  panel.querySelector('.monitor-clear').onclick = () => { text = ''; draw(); };
  copy.onclick = async () => {
    try { await navigator.clipboard.writeText(text); status.textContent = '已复制日志'; }
    catch {
      draw();
      const selection = getSelection(), range = document.createRange();
      range.selectNodeContents(output);
      selection.removeAllRanges();
      selection.addRange(range);
      status.textContent = '已选中日志，请复制';
    }
  };
  return {
    get visible() { return !panel.hidden; },
    get hasLog() { return Boolean(text); },
    show(port) {
      panel.hidden = false;
      retry.hidden = Boolean(port);
      receiving = false;
      if (port) reader.start(port);
      else status.textContent = '设备已断开';
    },
    async stop() {
      panel.hidden = true;
      await reader.stop();
      draw();
    },
    async unplug() {
      await reader.stop();
      status.textContent = '设备已断开';
      retry.hidden = false;
      draw();
    },
  };
}
