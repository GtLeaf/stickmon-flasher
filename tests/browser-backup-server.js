'use strict';
// 仅供人工浏览器验证：独立本机端口、合成数据、无真实串口/固件写入。
const express=require('express');
const fs=require('node:fs');
const path=require('node:path');
const C=require('../public/device-backup-core');
const F=require('./helpers/device-backup-fixtures');
async function main() {
  const app=express(),root=path.resolve(__dirname,'../public');
  const device=F.device();
  const photos={label:'photos',type:1,subtype:0x81,offset:0xf20000,size:0xd0000};
  device.table=F.table([...C.parsePartitions(device.table,F.md5),photos]);
  const file=await C.capture(device,F.md5);
  // 动态导入同样只能使用合成设备，不能在测试页注册真实刷机组件。
  app.get('/assets/vendor/esp-web-tools/install-button.js',(_req,res)=>res.type('js').send(''));
  app.use('/assets',express.static(root));
  app.get('/test-only-driver.js',(_req,res)=>res.type('js').send(`
    const file=${JSON.stringify(file)};
    let writes=0, installs=0, downloads=0, marker=88;
    const report=()=>document.getElementById('test-hardware-state').textContent='测试设备（非实机） · 存档标记 '+marker+' · 写入 '+writes+' · 保存 '+downloads+' · 刷机入口 '+installs;
    Object.defineProperty(navigator,'serial',{value:{requestPort:async()=>({})}});
    window.showSaveFilePicker=async()=>{throw new Error('测试禁止使用文件保存选择器');};
    document.addEventListener('click',event=>{
      const link=event.target.closest('a[download]');
      if(link?.href.startsWith('blob:')){downloads++;report();}
    },true);
    window.connectDeviceBackup=async()=>{
      let data=Uint8Array.from(atob(file.nvs.base64),ch=>ch.charCodeAt(0));data[128]=marker;
      return {writeStarted:false,
        identity:async()=>({...file.chip}),
        async read(offset,size,progress) {
          if(offset===0x8000)return Uint8Array.from(atob(file.table.base64),ch=>ch.charCodeAt(0));
          if(offset===0x9000)return data.slice();
          if(offset===${photos.offset}&&size===${photos.size}){
            const raw=new Uint8Array(size).fill(255);raw[0]=42;raw[size-1]=126;
            progress?.(100);
            return raw;
          }
          throw new Error('测试设备收到意外读取请求');
        },
        async write(_offset,bytes){this.writeStarted=true;data=bytes.slice();marker=data[128];writes++;report();},
        close:async()=>({resetFailed:false})
      };
    };
    customElements.define('esp-web-install-button',class extends HTMLElement {connectedCallback(){this.addEventListener('click',()=>{installs++;report();});}});
    const controls=document.createElement('div');controls.style='border-top:1px solid #333;margin-top:20px;padding-top:12px';
    for(const [text,value] of [['载入有效测试备份',JSON.stringify(file)],['载入损坏测试备份','{'],['载入其他设备测试备份',JSON.stringify({...file,chip:{...file.chip,mac:'22:34:56:78:9a:bc'}})]]){
      const button=document.createElement('button');button.textContent=text;button.className='btn secondary small';
      button.onclick=async()=>{
        let content=value;
        if(text.includes('其他设备')){const changed=JSON.parse(value);delete changed.sha256;changed.sha256=await DeviceBackupCore.sha256(new TextEncoder().encode(DeviceBackupCore.canonical(changed)));content=JSON.stringify(changed);}
        const input=document.getElementById('backup-file'),transfer=new DataTransfer();
        transfer.items.add(new File([content],'synthetic.stickmon-backup',{type:'application/json'}));input.files=transfer.files;input.dispatchEvent(new Event('change'));
      };controls.appendChild(button);
    }
    document.getElementById('backup-dialog').appendChild(controls);
    document.getElementById('backup-file').click=()=>{};
    report();
  `));
  app.get('/',(_req,res)=>{
    let html=fs.readFileSync(path.join(root,'index.html'),'utf8');
    html=html.replace('<script type="module">','<p id="test-hardware-state" style="padding:8px;color:#ffd23f"></p><script type="module">\nimport "/assets/flasher-i18n.js";\nimport "/assets/save.mjs";\nimport "/test-only-driver.js";');
    res.type('html').send(html);
  });
  const game={slug:'stickmon',name:'StickMon 电子宠物机',tagline:'浏览器验证专用',description:''};
  const testSlug = process.env.TEST_DEVICE_SLUG || C.DEVICE;
  const devices=[{slug:testSlug,name:'微雪 AMOLED 1.8 V2',vendor:'Waveshare',chipFamily:'ESP32-S3',flashMb:16,screenDesc:'368 × 448 AMOLED'},{slug:'sticks3',name:'StickS3',chipFamily:'ESP32-S3',flashMb:8}];
  app.get('/api/games',(_req,res)=>res.json({games:[{...game,combos:devices.map(device=>({device,firmwareCount:1}))}]}));
  app.get('/api/combos/:g/:d',(req,res)=>res.json({game,device:devices.find(d=>d.slug===req.params.d),simulator:{available:false},firmwares:[{id:'synthetic',version:'0.0.0',name:'测试固件（不会连接设备）',chip:'ESP32-S3',totalSize:100,createdAt:Date.now(),downloads:0}]}));
  app.get('/api/slides',(_req,res)=>res.json({slides:[]}));
  app.get('/api/ads',(_req,res)=>res.json({ads:[]}));
  app.post('/api/heartbeat',(_req,res)=>res.json({online:1}));
  app.post('/api/events',(_req,res)=>res.sendStatus(204));
  app.listen(7118,'127.0.0.1',()=>console.log('仅合成设备测试：http://127.0.0.1:7118/?g=stickmon&d='+testSlug));
}
main().catch(error=>{console.error(error);process.exitCode=1;});
