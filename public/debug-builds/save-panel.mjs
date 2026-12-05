// 弹窗持有本次操作的备份数据，关闭后释放文件和下载地址。
export function openSavePanel(options) {
  const {device,name,getSession,connected,decode,release,setBusy} = options;
  const panel = document.createElement('dialog');
  panel.className = 'save-panel';
  panel.setAttribute('aria-labelledby','save-title');
  panel.innerHTML = '<div class="handle"></div><header><h2 id="save-title" tabindex="-1"></h2><button type="button" class="icon-button" aria-label="关闭">×</button></header><p class="save-message" aria-live="polite"></p><div class="save-body"></div><footer></footer>';
  const title = panel.querySelector('h2');
  const close = panel.querySelector('header button');
  const message = panel.querySelector('p');
  const body = panel.querySelector('.save-body');
  const footer = panel.querySelector('footer');
  let running = false, objectUrl, backup, fileName;
  let dismissing = false, operation;
  const token = crypto.randomUUID();
  const localDate = value => new Date(value).toLocaleString('zh-CN',{hour12:false});
  function screen(heading, description='') {
    title.textContent = heading;
    message.textContent = description;
    body.replaceChildren();
    footer.replaceChildren();
    title.focus({preventScroll:true});
  }
  function action(text,click,primary=true) {
    const b = document.createElement('button');
    b.className = 'action' + (primary ? ' primary' : '');
    b.textContent = text;
    b.onclick = click;
    footer.append(b);
  }
  function choice(label,description,path,click) {
    const b = document.createElement('button');
    b.className = 'choice save-choice';
    b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="'+path+'"/></svg><span><strong></strong><small></small></span><i aria-hidden="true">›</i>';
    b.querySelector('strong').textContent = label;
    b.querySelector('small').textContent = description;
    b.onclick = click;
    body.append(b);
  }
  function detail(main,sub) {
    const box = document.createElement('div');
    box.className = 'save-detail';
    const small = document.createElement('small');
    small.textContent = sub;
    box.append(main,small);
    body.append(box);
  }
  function progressView(heading) {
    screen(heading,'请保持 USB 连接。');
    const label = document.createElement('span');
    const bar = document.createElement('progress');
    bar.max = 100;
    bar.setAttribute('aria-label',heading);
    body.append(label,bar);
    return (text,n) => {
      bar.value = n;
      label.textContent = text+' · '+Math.floor(n)+'%';
    };
  }
  function dismiss() {
    if (running || dismissing) return;
    dismissing = true;
    if (history.state?.savePanel === token) history.back();
    else panel.close();
  }
  function onBack() {
    if (history.state?.savePanel === token) return;
    if (running) history.pushState({savePanel:token},'');
    else panel.close();
  }
  async function task(fn, retry, touchesUsb=true) {
    if (running) return;
    running = true;
    close.hidden = true;
    setBusy(true);
    try { await fn(); }
    catch (err) {
      if (touchesUsb) {
        try { await release(); } catch { /* 原始操作错误优先显示。 */ }
      }
      screen(operation === 'restore' ? '无法恢复' : '无法导出',err.name === 'NotFoundError' ? '未选择 USB 设备，可重新连接。' : err.message);
      action('关闭',()=>dismiss(),false);
      action('重试',retry);
    } finally {
      running = false;
      close.hidden = false;
      setBusy(false);
    }
  }
  function menu() {
    screen('存档管理');
    choice('导出备份','将设备上的存档和照片保存到本地','M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',startExport);
    if (device === 'waveshare-v2') {
      choice('迁移前备份','下载此浏览器为原设备保留的备份','M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',()=>capture(true));
    }
    choice('从备份恢复','选择本地备份，恢复到当前设备','M12 16V4m-5 5 5-5 5 5M4 15v5h16v-5',selectFile);
  }
  function startExport() {
    operation = 'export';
    if (connected()) { capture(); return; }
    screen('导出备份','用 USB 数据线连接'+name+'，再选择设备。');
    detail(name,'备份游戏存档和用户文件');
    action('选择 USB 设备',()=>capture());
  }
  function capture(original = false) {
    task(async()=>{
      const report = progressView(original ? '正在查找迁移前备份' : '正在导出');
      const io = await getSession();
      const file = original ? await io.migrationBackup() : await io.capture(device,report);
      const stamp = file.createdAt.replace(/[:.]/g,'-');
      fileName = device+(original ? '-migration-' : '-')+stamp+'.stickmon-backup';
      objectUrl = URL.createObjectURL(new Blob([JSON.stringify(file)],{type:'application/octet-stream'}));
      const archive = Object.keys(file.partitions).join('、');
      function save() {
        const link = document.createElement('a');
        link.href = objectUrl;
        link.download = fileName;
        document.body.append(link);
        link.click();
        link.remove();
        screen('已发起下载','请在浏览器下载记录中确认文件已保存。');
        detail(name+' · '+localDate(file.createdAt),fileName);
        action('再次保存',save,false);
        action('完成',()=>dismiss());
      }
      screen('备份已就绪','文件可能包含设备凭据，请妥善保管。');
      detail(name+' · '+localDate(file.createdAt),'已读取并校验 '+archive);
      action('保存备份文件',save);
    },original ? ()=>capture(true) : startExport);
  }
  function selectFile() {
    operation = 'restore';
    screen('从备份恢复','选择之前导出的 .stickmon-backup 文件。');
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.stickmon-backup,application/octet-stream,application/json';
    input.hidden = true;
    body.append(input);
    input.onchange = () => {
      const file = input.files[0];
      if (!file) return;
      task(async()=>{
        screen('正在校验备份');
        backup = await decode(file,device);
        fileName = file.name;
        if (connected()) await inspect();
        else connectOriginal();
      },selectFile,connected());
    };
    action('选择备份文件',()=>input.click());
  }
  function connectOriginal() {
    screen('连接原设备','请连接导出这份备份时使用的'+name+'。');
    detail(name+' · '+localDate(backup.createdAt),fileName);
    action('选择 USB 设备',()=>task(inspect,connectOriginal));
  }
  async function inspect() {
    screen('正在核对设备和分区布局');
    const io = await getSession();
    await io.checkRestore(backup);
    const legacyBrain = backup.areas?.some(area => area.label === 'brainfs');
    let warning = '恢复将覆盖设备当前的游戏存档和用户文件（含照片）。';
    if (backup.legacy) warning = '这是旧版备份，将仅覆盖设备的 NVS 存档和设置。';
    if (legacyBrain) warning = '将覆盖游戏存档及旧 brainfs 分区中的全部文件。';
    screen('恢复这份备份？',warning);
    detail('设备和分区布局已匹配',name+' · '+localDate(backup.createdAt)+' · '+fileName);
    action('取消',()=>dismiss(),false);
    action('确认恢复',()=>task(async()=>{
      const result = await io.restore(backup,progressView('正在恢复'));
      await release();
      screen('恢复完成',result.manualResetRequired ? '回读校验通过。请按 RESET 或重新插拔设备。' : '已写回原设备，回读校验通过。');
      action('完成',()=>dismiss());
    },connectOriginal));
  }
  close.onclick = () => dismiss();
  panel.oncancel = event => { event.preventDefault(); dismiss(); };
  panel.onclose = () => {
    removeEventListener('popstate',onBack);
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    panel.remove();
  };
  document.body.append(panel);
  history.pushState({savePanel:token},'');
  addEventListener('popstate',onBack);
  panel.showModal();
  if (options.original) capture(true);
  else menu();
}
