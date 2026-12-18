'use strict';
(() => {
  const list = document.getElementById('detect-list'), search = document.getElementById('detect-search');
  const message = document.getElementById('detect-list-status'), more = document.getElementById('detect-more');
  const labels = {pending:'等待设备结果', insecure:'页面不是安全上下文', unsupported:'浏览器未提供串口功能',
    policy:'页面限制串口权限', cancelled:'用户取消选择设备', busy:'串口正在使用', failed:'检测失败'};
  const stages = {browser:'浏览器环境',select:'选择设备',connect:'连接串口',identity:'读取设备信息',table:'读取分区表'};
  const hex = value => '0x'+value.toString(16).toUpperCase();
  function el(tag,text) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    return node;
  }
  function render(record) {
    const item = el('details'), summary = el('summary'), row = el('span');
    item.className = 'detect-record'; row.className = 'detect-row';
    const outcome = el('span',record.status === 'read' ? record.layout : labels[record.status]);
    if (record.status === 'failed') outcome.className = 'failed';
    const browser = record.browser;
    row.append(el('time',new Date(record.time).toLocaleString('zh-CN')),el('b',record.id), outcome,
      el('span',browser.name.split(' ')[0]+' · '+browser.os));
    summary.append(row); item.append(summary);
    const detail = el('div'); detail.className='detect-detail';
    detail.append(el('p',browser.name+' · '+browser.os+' · '+(browser.secure?'安全上下文':'非安全上下文')+
      (browser.transport === 'usb' ? ' · WebUSB' : ' · Web Serial '+(browser.serial?'可用':'不可用'))+
      (browser.policy===false?' · 权限策略禁止串口':'')));
    if (record.chip) detail.append(el('p',[record.chip,record.bytes && record.bytes/1048576+' MiB',record.checksum].filter(Boolean).join(' · ')));
    if (record.status !== 'read') detail.append(el('p','检测阶段：'+stages[record.stage]));
    if (record.error) detail.append(el('p',record.error));
    if (record.resetWarning) detail.append(el('p','自动重启未确认，请手动重启设备。'));
    if (record.entries) {
      const partitions = el('details'), table = el('table');
      table.className='matrix-table';
      partitions.append(el('summary','查看分区表'));
      const header = table.createTHead().insertRow();
      for (const name of ['名称','类型 / 子类型','起始地址','大小','标志']) header.append(el('th',name));
      const body = table.createTBody();
      for (const e of record.entries) {
        const tr = body.insertRow();
        for (const value of [e.label,hex(e.type)+' / '+hex(e.subtype),hex(e.offset),e.size/1024+' KiB',hex(e.flags)]) tr.append(el('td',value));
      }
      partitions.append(table); detail.append(partitions);
    }
    const copy = el('button','复制检测记录');
    copy.className = 'btn secondary small';
    copy.onclick = async () => {
      const lines = [Array.from(row.children, node => node.textContent).join(' · '),
        ...Array.from(detail.querySelectorAll('p'), node => node.textContent),
        ...Array.from(detail.querySelectorAll('tr'), tr => Array.from(tr.cells, td => td.textContent).join('  '))];
      const text = lines.join('\n');
      try { await navigator.clipboard.writeText(text); copy.textContent = '已复制'; }
      catch {
        let field = detail.querySelector('textarea');
        if (!field) {
          field = el('textarea');
          field.readOnly = true;
          field.setAttribute('aria-label','检测记录');
          field.value = text;
          detail.append(field);
        }
        field.select();
        copy.textContent = '请长按复制';
      }
    };
    detail.append(copy);
    item.append(detail); return item;
  }
  let next=null, seq=0, timer;
  async function load(append=false) {
    const version=++seq;
    const number=search.value.trim();
    if (!append) {list.replaceChildren();next=null;}
    more.classList.add('hidden');
    if (number && !/^D?\d{1,15}$/i.test(number)) {message.textContent='请输入有效的反馈编号';return;}
    message.textContent='正在读取…';
    const params=new URLSearchParams();
    if (number) params.set('number',number);
    if (append && next) params.set('before',next);
    try {
      const res=await fetch('/api/admin/device-diagnostics?'+params,{headers:{'X-Requested-With':'fetch'}});
      if (!res.ok) throw Error(res.status===401?'请重新登录':'读取失败，请重试');
      const data=await res.json();
      if (version!==seq) return;
      list.append(...data.records.map(render)); next=data.next;
      message.textContent=list.childElementCount?'':number?'没有找到该编号':'暂无检测记录';
    } catch(error) {if (version===seq) message.textContent=error.message;}
    if (version===seq) more.classList.toggle('hidden',!next);
  }
  more.onclick=()=>load(true);
  search.oninput=()=>{seq++;clearTimeout(timer);timer=setTimeout(()=>load(),180);};
  window.loadDeviceDiagnostics=()=>load();
})();
