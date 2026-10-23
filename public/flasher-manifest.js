'use strict';
// esp-web-tools 10.4.0 不检查 manifest HTTP 状态；错误 JSON 会在识别芯片后导致未捕获异常。
(function(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.StickMonManifest = api;
})(typeof window === 'undefined' ? globalThis : window, function() {
  function validate(manifest) {
    const invalid = () => { throw new Error('invalid_manifest'); };
    if (!manifest || !Array.isArray(manifest.builds) || !manifest.builds.length) invalid();
    for (const build of manifest.builds) {
      if (!build || typeof build.chipFamily !== 'string' || !build.chipFamily.trim()
        || !Array.isArray(build.parts) || !build.parts.length) invalid();
      for (const part of build.parts) {
        if (!part || typeof part.path !== 'string' || !part.path.trim()
          || !Number.isSafeInteger(part.offset) || part.offset < 0 || part.offset > 0xffffffff) invalid();
      }
    }
    return manifest;
  }

  function createGuard(nativeFetch, { baseUrl, messages, timeoutMs = 30000 }) {
    const errors = new Map();
    const absolute = input => new URL(input instanceof Request ? input.url : String(input), baseUrl);
    function errorFor(input) {
      try { return errors.get(absolute(input).href); } catch { return undefined; }
    }
    async function guardedFetch(input, init) {
      let url;
      try { url = absolute(input); } catch { return nativeFetch(input, init); }
      const method = init?.method || (input instanceof Request ? input.method : 'GET');
      if (method.toUpperCase() !== 'GET' || url.origin !== new URL(baseUrl).origin
        || !/^\/api\/firmwares\/[^/]+\/manifest\.json$/.test(url.pathname)) return nativeFetch(input, init);

      errors.delete(url.href);
      const controller = new AbortController();
      const callerSignal = init?.signal || (input instanceof Request ? input.signal : undefined);
      const abort = () => controller.abort(callerSignal.reason);
      if (callerSignal?.aborted) abort();
      else callerSignal?.addEventListener('abort', abort, { once: true });
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error(messages.timeout);
          controller.abort(error); reject(error);
        }, timeoutMs);
      });
      try {
        const load = (async () => {
          const response = await nativeFetch(input, { ...init, cache: 'no-store', signal: controller.signal });
          let manifest;
          try { manifest = await response.clone().json(); }
          catch {
            const error = new Error(response.ok ? messages.invalid : `${messages.http}（HTTP ${response.status}）`);
            if (!response.ok) error.status = response.status;
            throw error;
          }
          if (!response.ok) {
            // 只保留后台错误说明，避免下载地址或邀请令牌进入错误日志与埋点。
            const detail = typeof manifest?.error === 'string' ? manifest.error
              .replace(/https?:\/\/\S+/gi, '[URL]').replace(/(?:testToken|token)=[^\s&]+/gi, 'token=[hidden]')
              .replace(/[\u0000-\u001f]/g, ' ').slice(0, 240) : '';
            const error = new Error(`${messages.http}（HTTP ${response.status}）${detail ? '：' + detail : ''}`);
            error.status = response.status;
            throw error;
          }
          try { validate(manifest); } catch { throw new Error(messages.invalid); }
          return response;
        })();
        return await Promise.race([load, timeout]);
      } catch (error) {
        const failure = error?.status || [messages.invalid, messages.timeout].includes(error?.message)
          ? error : new Error(messages.failed, { cause: error });
        errors.set(url.href, failure.message);
        throw failure;
      } finally {
        clearTimeout(timer);
        callerSignal?.removeEventListener('abort', abort);
      }
    }
    return { fetch: guardedFetch, errorFor };
  }
  return { validate, createGuard };
});
