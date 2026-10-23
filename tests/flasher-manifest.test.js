'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/flasher-manifest.js'), 'utf8');
const baseUrl = 'https://flasher.example.test/?preview=fw';
const manifestPath = '/api/firmwares/fw/manifest.json';
const messages = { timeout: '清单下载超时', invalid: '清单格式错误', http: '无法获取固件清单', failed: '清单下载失败' };
function manifest() {
  return { name: 'StickMon', version: '1', new_install_prompt_erase: false,
    builds: [{ chipFamily: 'ESP32-S3', parts: [{ path: '/files/fw/firmware.bin?token=secret', offset: 0x20000 }] }] };
}
function fixture(nativeFetch) {
  const timers = new Map(); let nextTimer = 0;
  const mod = { exports: {} };
  vm.runInNewContext(source, { module: mod, exports: mod.exports, URL, Request, AbortController,
    setTimeout: (callback, delay) => { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
    clearTimeout: id => timers.delete(id) });
  const guard = mod.exports.createGuard(nativeFetch, { baseUrl, messages });
  return { ...mod.exports, ...guard, timers, expire() {
    assert.equal(timers.size, 1);
    const [id, timer] = timers.entries().next().value; timers.delete(id);
    assert.equal(timer.delay, 30000); timer.callback();
  } };
}

test('错误 HTTP JSON 在进入芯片安装前拒绝，保留后台说明和 HTTP 状态', async () => {
  for (const status of [409, 429, 503]) {
    const detail = status === 409 ? '固件偏移不安全，请重新上传完整包' : '请稍后重试';
    const api = fixture(async () => Response.json({ error: detail }, { status }));
    await assert.rejects(api.fetch(manifestPath), error => {
      assert.equal(error.status, status); assert.match(error.message, new RegExp('HTTP ' + status));
      assert.ok(error.message.includes(detail)); return true;
    });
    assert.ok(api.errorFor(manifestPath).includes(detail)); assert.equal(api.timers.size, 0);
  }
});

test('反代返回非 JSON 错误页时保留 HTTP 状态，成功响应的非 JSON 内容视为无效清单', async () => {
  const failed = fixture(async () => new Response('<html>Service Unavailable</html>', { status: 503 }));
  await assert.rejects(failed.fetch(manifestPath), error => {
    assert.equal(error.status, 503); assert.match(error.message, /HTTP 503/); return true;
  });
  const malformed = fixture(async () => new Response('<html>unexpected</html>'));
  await assert.rejects(malformed.fetch(manifestPath), error => error.message === messages.invalid);
});

test('HTTP 200 的畸形清单不能继续安装，校验每个构建和分区入口', async () => {
  const valid = manifest();
  const invalid = [null, [], {}, { error: '错误 JSON' }, { builds: [] }, { builds: {} },
    { builds: [null] }, { builds: [{ chipFamily: '', parts: valid.builds[0].parts }] },
    { builds: [{ chipFamily: 'ESP32-S3', parts: [] }] }, { builds: [{ chipFamily: 'ESP32-S3', parts: {} }] },
    ...[null, {}, { path: '', offset: 0 }, { path: 123, offset: 0 }, { path: 'firmware.bin', offset: -1 },
      { path: 'firmware.bin', offset: 1.5 }, { path: 'firmware.bin', offset: '65536' },
      { path: 'firmware.bin', offset: 0x100000000 }].map(part => ({ builds: [{ chipFamily: 'ESP32-S3', parts: [part] }] })),
    { builds: [valid.builds[0], { chipFamily: 'ESP32-S3', parts: [] }] },
  ];
  for (const value of invalid) {
    const api = fixture(async () => Response.json(value));
    await assert.rejects(api.fetch(manifestPath), error => error.message === messages.invalid);
    assert.equal(api.errorFor(manifestPath), messages.invalid); assert.equal(api.timers.size, 0);
  }
  const api = fixture(async () => {});
  for (const offset of [NaN, Infinity, -Infinity]) assert.throws(() => api.validate({ builds: [{ chipFamily: 'ESP32-S3', parts: [{ path: 'x', offset }] }] }));
  assert.equal(api.validate(valid), valid);
  assert.equal(api.validate({ builds: [{ chipFamily: 'ESP32-S3', parts: [{ path: 'x', offset: 0xffffffff }] }] }).builds[0].parts[0].offset, 0xffffffff);
});

test('正常内测清单保留原响应、令牌和请求参数，库仍能读取响应内容', async () => {
  const value = manifest(), response = Response.json(value), tokenUrl = manifestPath + '?token=invite';
  let received;
  const api = fixture(async (input, init) => { received = { input, init }; return response; });
  const request = new Request(new URL(tokenUrl, baseUrl));
  const result = await api.fetch(request, { credentials: 'same-origin', headers: { 'X-Test': '1' } });
  assert.equal(result, response); assert.equal(response.bodyUsed, false);
  assert.deepEqual(await result.json(), value); assert.equal(received.input, request);
  assert.equal(received.init.credentials, 'same-origin'); assert.equal(received.init.headers['X-Test'], '1');
  assert.equal(received.init.cache, 'no-store'); assert.equal(received.init.signal.aborted, false);
  assert.equal(api.errorFor(tokenUrl), undefined); assert.equal(api.timers.size, 0);
});

test('清单 fetch 没有响应时 30 秒超时并中止请求', async () => {
  let signal;
  const api = fixture(async (_input, init) => { signal = init.signal; return new Promise(() => {}); });
  const pending = api.fetch(manifestPath); api.expire();
  await assert.rejects(pending, error => error.message === messages.timeout);
  assert.equal(signal.aborted, true); assert.equal(api.errorFor(manifestPath), messages.timeout);
  assert.equal(api.timers.size, 0);
});

test('清单响应体挂起同样受总超时限制', async () => {
  let signal;
  const api = fixture(async (_input, init) => {
    signal = init.signal;
    return { ok: true, status: 200, clone: () => ({ json: () => new Promise(() => {}) }) };
  });
  const pending = api.fetch(manifestPath);
  await Promise.resolve(); api.expire();
  await assert.rejects(pending, error => error.message === messages.timeout);
  assert.equal(signal.aborted, true); assert.equal(api.errorFor(manifestPath), messages.timeout);
});

test('其他来源、路径或非 GET 请求原样转发，不增加清单校验和定时器', async () => {
  const response = Response.json({ error: '这是其他业务的响应' }, { status: 503 });
  const cases = [
    ['/api/firmwares', undefined], ['/files/fw/firmware.bin', undefined],
    ['https://other.example.test' + manifestPath, undefined],
    [manifestPath, { method: 'POST', body: 'data' }],
    [new Request(new URL(manifestPath, baseUrl), { method: 'POST' }), undefined],
    [manifestPath + '/extra', { cache: 'force-cache' }],
  ];
  for (const [input, init] of cases) {
    let received;
    const api = fixture(async (...args) => { received = args; return response; });
    assert.equal(await api.fetch(input, init), response);
    assert.equal(received[0], input); assert.equal(received[1], init);
    assert.equal(api.timers.size, 0); assert.equal(api.errorFor(input), undefined);
  }
});

test('清单错误按完整 URL 隔离，重试成功清除旧错误且日志隐藏凭据', async () => {
  let failing = true;
  const api = fixture(async () => failing ? Response.json({ error: '下载 https://objects.test/firmware?token=secret 失败 token=secret' }, { status: 503 }) : Response.json(manifest()));
  const url = manifestPath + '?token=secret';
  await assert.rejects(api.fetch(url));
  assert.ok(api.errorFor(url).includes('HTTP 503')); assert.ok(!api.errorFor(url).includes('secret'));
  assert.equal(api.errorFor(manifestPath + '?token=different'), undefined);
  failing = false; assert.equal((await api.fetch(url)).status, 200);
  assert.equal(api.errorFor(url), undefined);
});

test('网络异常使用安全文案隐藏 URL，原始异常仅保留在 cause', async () => {
  const original = new Error('https://flasher.example.test/manifest.json?token=secret network failed');
  const api = fixture(async () => { throw original; });
  await assert.rejects(api.fetch(manifestPath), error => {
    assert.equal(error.message, messages.failed); assert.equal(error.cause, original); return true;
  });
  assert.equal(api.errorFor(manifestPath), messages.failed); assert.equal(api.timers.size, 0);
});

test('调用方取消信号传递给底层请求，对外保持安全清单错误文案', async () => {
  const caller = new AbortController(); let signal;
  const api = fixture(async (_input, init) => {
    signal = init.signal;
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  const pending = api.fetch(manifestPath, { signal: caller.signal });
  caller.abort(new Error('用户已取消'));
  await assert.rejects(pending, error => error.message === messages.failed && error.cause.message === '用户已取消');
  assert.equal(signal.aborted, true); assert.equal(api.errorFor(manifestPath), messages.failed);
  assert.equal(api.timers.size, 0);
});
