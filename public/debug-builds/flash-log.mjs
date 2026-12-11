// 日志跟随本页的刷机操作，打开和关闭窗口都不触碰 USB 会话。
export function createFlashLog() {
  const dialog = document.querySelector('#flash-log');
  const lines = dialog.querySelector('#log-lines');
  const empty = dialog.querySelector('#log-empty');
  const target = dialog.querySelector('#log-target');
  const latest = dialog.querySelector('#log-latest');
  const copy = dialog.querySelector('#copy-log');
  const manual = dialog.querySelector('#log-manual-copy');
  const notice = dialog.querySelector('#log-copy-status');
  const clock = new Intl.DateTimeFormat('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  let attempt = 0;
  let lastKey;
  let following = true;
  let copyTimer;

  function append(text, { key, error = false } = {}) {
    let row = lines.lastElementChild;
    if (!row || !key || key !== lastKey) {
      row?.classList.remove('active');
      row = document.createElement('div');
      row.className = 'log-line';
      const time = document.createElement('time');
      row.append(time, document.createElement('span'));
      lines.append(row);
      empty.hidden = true;
      copy.disabled = false;
    }
    row.firstElementChild.textContent = clock.format(new Date());
    lastKey = key;
    row.classList.toggle('active', Boolean(key));
    row.classList.toggle('error', error);
    row.lastElementChild.textContent = text;
    if (dialog.open && following) lines.scrollTop = lines.scrollHeight;
  }

  function scrollToEnd() {
    following = true;
    latest.hidden = true;
    lines.scrollTop = lines.scrollHeight;
  }

  function syncDialog() {
    if (history.state?.flashLog) {
      if (!dialog.open) {
        dialog.showModal();
        scrollToEnd();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }

  function close() {
    if (history.state?.flashLog) history.back();
  }
  dialog.querySelector('#close-log').addEventListener('click', close);
  dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
  dialog.addEventListener('click', event => {
    if (event.target === dialog && event.clientY < dialog.getBoundingClientRect().top) close();
  });
  dialog.addEventListener('close', () => {
    clearTimeout(copyTimer);
    copy.classList.remove('copied');
    notice.textContent = '';
    manual.hidden = true;
    manual.value = '';
  });
  lines.addEventListener('scroll', () => {
    following = lines.scrollHeight - lines.clientHeight - lines.scrollTop < 12;
    latest.hidden = following;
  });
  latest.addEventListener('click', scrollToEnd);
  addEventListener('popstate', syncDialog);

  copy.addEventListener('click', async () => {
    const text = Array.from(lines.children, row =>
      row.firstElementChild.textContent + '  ' + row.lastElementChild.textContent).join('\n');
    clearTimeout(copyTimer);
    try {
      await navigator.clipboard.writeText(text);
      if (!dialog.open) return;
      manual.hidden = true;
      notice.textContent = '';
      copy.classList.add('copied');
      copyTimer = setTimeout(() => copy.classList.remove('copied'), 1500);
    } catch {
      if (!dialog.open) return;
      copy.classList.remove('copied');
      notice.textContent = '长按选中的文字即可复制。';
      manual.value = text;
      manual.hidden = false;
      manual.focus();
      manual.select();
    }
  });

  function setTarget(device, commit) {
    target.textContent = device + ' · ' + commit.slice(0, 8);
  }
  return {
    append,
    begin(device, commit) {
      setTarget(device, commit);
      append('第 ' + (++attempt) + ' 次尝试 · ' + target.textContent);
    },
    setTarget,
    get started() { return attempt > 0; },
    open() {
      if (!dialog.open) {
        history.pushState({ flashLog: true }, '');
        syncDialog();
      }
    },
  };
}
