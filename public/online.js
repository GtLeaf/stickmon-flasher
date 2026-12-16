/**
 * 实时在线数：生成持久 clientId，每 30s 心跳一次，
 * 把返回的在线数写入页面上所有 .online-count 元素。
 */
(function () {
  var KEY = 'sm_client_id';
  var cid = null;
  try {
    cid = localStorage.getItem(KEY);
    if (!cid) {
      cid = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now());
      localStorage.setItem(KEY, cid);
    }
  } catch (_) {
    cid = 'anon-' + String(Math.random()).slice(2);
  }

  function render(n) {
    var els = document.querySelectorAll('.online-count');
    for (var i = 0; i < els.length; i++) els[i].textContent = n;
  }

  function beat() {
    fetch('/api/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: cid }),
    })
      .then(function (r) { return r.json(); })
      .then(function (d) { if (typeof d.online === 'number') render(d.online); })
      .catch(function () { /* 网络异常时静默，下轮重试 */ });
  }

  // 避开首屏静态资源及作品数据的请求高峰。
  setTimeout(() => {
    beat();
    setInterval(beat, 30000);
  }, 2500);
})();
