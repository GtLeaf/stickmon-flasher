// 与谷仓发布工具使用同一把 P-256 发布公钥。调试包可以没有签名，仍走常规刷入。
const releaseKey = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEMZusVtBwmMl5mVJWThpbcPTtYvnqed4uJZrGtCDnSp0RJ6CE2Qba2If8kAgk0y2EXPPl6A/AeC0LrGzYIUIAkg==';
const digest = /^[0-9a-f]{64}$/;
const decode = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));

// OpenSSL 输出 DER，WebCrypto 的 ECDSA 输入为等宽的 r、s。
function signatureBytes(encoded) {
  const der = decode(encoded);
  if (der[0] !== 0x30 || der[1] !== der.length - 2) throw Error();
  let pos = 2;
  const raw = new Uint8Array(64);
  for (const end of [32,64]) {
    if (der[pos++] !== 2) throw Error();
    const size = der[pos++];
    let value = der.subarray(pos, pos + size);
    pos += size;
    if (!size || value.length !== size || value[0] >= 128) throw Error();
    if (value[0] === 0 && size > 1) value = value.subarray(1);
    if (value.length > 32) throw Error();
    raw.set(value,end-value.length);
  }
  if (pos !== der.length) throw Error();
  return raw;
}

export async function signedResourceIdentity(manifest, publicKey = releaseKey) {
  const env = manifest.resourceEnvelope;
  if (manifest.saveMigration !== 'sdgoods-lite-1' || !env || env.development ||
      typeof env.payload !== 'string' || env.payload.length > 8192 ||
      typeof env.signature !== 'string' || env.signature.length > 128) return;
  try {
    const bytes = decode(env.payload);
    const algo = {name:'ECDSA',namedCurve:'P-256'};
    const key = await crypto.subtle.importKey('spki',decode(publicKey),algo,false,['verify']);
    if (!await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'},key,signatureBytes(env.signature),bytes)) return;
    const p = JSON.parse(new TextDecoder().decode(bytes));
    const file = target => manifest.files.find(f => f.targets.includes(target));
    if (p.target === 'sdgoods' && p.layout_id === 'sdgoods-32m-lite-v1' && p.content_abi === 1 &&
        p.resource_size === file('resources').size && p.resource_sha256 === file('resources').sha256 &&
        p.partition_table_sha256 === file('@partitions').sha256 &&
        p.app_sha256 === file('ota_0').sha256 && p.app_sha256 === file('ota_1').sha256 &&
        digest.test(p.resource_manifest_sha256) && digest.test(p.index_sha256)) {
      return {manifest:p.resource_manifest_sha256,index:p.index_sha256};
    }
  } catch { /* 无法证明资源包身份，改用设备上的闪存摘要。 */ }
}

// 调用前已验证所有文件的 SHA-256 并从真实分区表解析地址。带签名的包不降级。
export async function targetResourceIdentity({manifest,images}) {
  if (manifest.schema !== 2 || manifest.saveMigration !== 'sdgoods-lite-1' || manifest.flashMB !== 32) return;
  if (Object.hasOwn(manifest,'resourceEnvelope')) return signedResourceIdentity(manifest);
  try {
    const {debugResourceIdentity} = await import('./sdgoods-debug-identity.mjs');
    return await debugResourceIdentity(images);
  } catch { /* 旧包或未知格式仍可按设备闪存摘要核对。 */ }
}

// 仅在用户选择刷机后、复位进入下载模式之前查询。应答只在本次连接中使用。
export async function queryResourceIdentity(port, timeoutMs = 2000, startupMs = 30000) {
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), b=>b.toString(16).padStart(2,'0')).join('');
  const prefix = 'SMON RESOURCES '+nonce+' ';
  const request = new TextEncoder().encode('\nSMON-RESOURCES '+nonce+'\n');
  let reader, writer, opened, timer, retry, writing = false;
  try {
    await port.open({baudRate:115200,bufferSize:65536});
    opened = true;
    reader = port.readable.getReader();
    writer = port.writable.getWriter();
    let expire;
    const timeout = new Promise(resolve=>{ expire = resolve; });
    timer = setTimeout(expire,timeoutMs);
    let sawBoot = false;
    const send = async () => {
      if (writing) return;
      writing = true;
      try { await writer.write(request); } catch { /* 无应答时按时回退。 */ }
      finally { writing = false; }
    };
    void send();
    retry = setInterval(send,750);
    const decoder = new TextDecoder();
    let partial = '';
    for (;;) {
      const chunk = await Promise.race([reader.read(),timeout]);
      if (!chunk || chunk.done) return;
      const lines = (partial+decoder.decode(chunk.value,{stream:true})).split('\n');
      partial = lines.pop();
      if (partial.length > 512) partial = '\0';
      for (const line of lines) {
        if (!sawBoot && (line.includes('ESP-ROM:esp32s3') || line.includes('Project name:     stickmon_sdgoods'))) {
          sawBoot = true;
          clearTimeout(timer);
          timer = setTimeout(expire,startupMs);
        }
        if (!line.startsWith(prefix)) continue;
        const fields = line.slice(prefix.length).replace(/\r$/,'').split(' ');
        if (fields.length === 3 && /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(fields[0]) &&
            digest.test(fields[1]) && digest.test(fields[2])) return {mac:fields[0],manifest:fields[1],index:fields[2]};
        return;
      }
    }
  } catch { /* 旧固件或无应用串口，继续原 ROM 连接流程。 */ }
  finally {
    clearTimeout(timer); clearInterval(retry);
    try { await reader?.cancel(); } catch { /* 拔线 */ }
    reader?.releaseLock();
    writer?.releaseLock();
    if (opened) await port.close();
  }
}
