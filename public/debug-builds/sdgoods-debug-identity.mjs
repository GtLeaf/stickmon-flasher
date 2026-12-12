// 仅识别谷仓 32 MiB 对齐布局下由 ESP-IDF spiffsgen 顺序生成的只读镜像。
// 不支持的格式交回设备逐块比较，不根据 ZIP 中自报的两个摘要跳过写入。
const pageSize = 512, blockSize = 4096, bankSize = 0x18e0000;
const decoder = new TextDecoder('utf-8',{fatal:true});
const hex = bytes => Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
const sha = async bytes => hex(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)));
const view = bytes => new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);

function nameAt(bytes,start) {
  const field = bytes.subarray(start,start+160);
  const end = field.indexOf(0);
  if (end <= 0) throw Error('资源文件名无效');
  return decoder.decode(field.subarray(0,end));
}

function unpackBank(bytes) {
  if (bytes?.length !== bankSize) return;
  const data = view(bytes), files = new Map();
  let file, used, pointer, page, nextIndex, indexEnd;
  for (let block=0; block<bankSize; block+=blockSize) {
    // 每个擦除块的首张页是查找表，末尾魔数还包含剩余块数。
    if (data.getUint16(block+508,true) !== (0x729 ^ ((bankSize-block)/blockSize))) return;
    for (let slot=1; slot<8; slot++) {
      const id = data.getUint16(block+(slot-1)*2,true);
      if (id === 0xffff) continue;
      const at = block+slot*pageSize;
      if (data.getUint16(at,true) !== id) return;
      const span = data.getUint16(at+2,true);
      if (id & 0x8000) {
        if (bytes[at+4] !== 0xf8) return;
        if (span === 0) {
          if ((file && used !== file.length) || id !== (0x8001+files.size) || files.size >= 4098) return;
          const size = data.getUint32(at+8,true), name = nameAt(bytes,at+13);
          if (size > bankSize-at || bytes[at+12] !== 1 || files.has(name)) return;
          file = new Uint8Array(size);
          files.set(name,file);
          used = page = 0;
          nextIndex = 1;
          pointer = at+177; // 8 字节页头、长度、类型、160 字节文件名、4 字节元数据
        } else {
          // 大文件的索引可能跨页。前一张索引页的 16 位指针用完后才能换页。
          if (!file || id !== 0x8000+files.size || span !== nextIndex ||
              pointer+2 <= indexEnd || used >= file.length) return;
          nextIndex++;
          pointer = at+8;
        }
        indexEnd = at+pageSize;
      } else {
        if (!file || used >= file.length || pointer+2 > indexEnd || id !== files.size || span !== page || bytes[at+4] !== 0xfc ||
            data.getUint16(pointer,true) !== at/pageSize) return;
        const count = Math.min(pageSize-5,file.length-used);
        file.set(bytes.subarray(at+5,at+5+count),used);
        used += count;
        pointer += 2;
        page++;
      }
    }
  }
  if (file && used === file.length) return files;
}

function appMatches(app,manifest,index) {
  const text = new TextDecoder('latin1').decode(app);
  const prefix = 'SMON-RESOURCE-ID-v1\0';
  const at = text.indexOf(prefix);
  if (at !== -1) return at === text.lastIndexOf(prefix) && text.startsWith(prefix+manifest+'\0'+index+'\0',at);
  // 早期调试包只有两个独立的 C 字符串，多个编译单元可能各留一份。
  const literals = new Set(text.match(/[0-9a-f]{64}(?=\0)/g));
  return literals.size === 2 && literals.has(manifest) && literals.has(index);
}

export async function debugResourceIdentity(images) {
  // 两个 OTA 槽必须指向同一个已校验的应用文件。
  const image = address => images.find(item=>item.address === address)?.data;
  const app = image(0x20000);
  if (!app || app !== image(0x320000)) return;
  const files = unpackBank(image(0x710000));
  const raw = files?.get('/bank-manifest.json'), idx = files?.get('/files.idx');
  if (!raw || raw.length >= 2048 || !idx || idx.length < 16) return;
  const bank = JSON.parse(decoder.decode(raw));
  const manifest = await sha(raw), index = await sha(idx);
  const count = bank.file_count, header = view(idx);
  if (bank.format !== 'stickmon-resource-bank-v1' || bank.layout_id !== 'sdgoods-32m-lite-v1' ||
      bank.target !== 'sdgoods' || bank.schema !== 1 || bank.content_abi !== 1 || bank.root !== '/packs/dev' ||
      bank.bank_size !== bankSize || bank.index_sha256 !== index || !appMatches(app,manifest,index) ||
      count < 1 || count !== files.size-2 || idx.length !== 16+196*count ||
      decoder.decode(idx.subarray(0,4)) !== 'SMFI' || header.getUint16(4,true) !== 1 ||
      header.getUint16(6,true) !== 196 || header.getUint32(8,true) !== count || header.getUint32(12,true) !== 0) return;
  // 与设备开机检查相同，确认每个索引项都能找到内容相符的文件。
  files.delete('/bank-manifest.json');
  files.delete('/files.idx');
  let previous = '';
  for (let at=16; at<idx.length; at+=196) {
    const path = nameAt(idx,at), payload = files.get('/'+path);
    if (!payload || path <= previous || payload.length !== header.getUint32(at+160,true) ||
        await sha(payload) !== hex(idx.subarray(at+164,at+196))) return;
    previous = path;
  }
  return {manifest,index};
}
