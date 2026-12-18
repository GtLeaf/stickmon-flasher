'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { table, md5, nvs } = require('./helpers/device-backup-fixtures');

const TABLE = 0x8000, NVS = 0x9000, SAVE = 0x620000, PHOTOS = 0x640000, RESOURCE = 0x710000, OLD = 0xf20000;
const PHOTO_SIZE = 0xd0000, MAC = '02:11:22:33:44:50';
const entries = [
  ['nvs',1,2,NVS,0x6000], ['otadata',1,0,0xf000,0x2000], ['phy_init',1,1,0x11000,0x1000],
  ['ota_0',0,16,0x20000,0x300000], ['ota_1',0,17,0x320000,0x300000],
  ['coredump',1,3,0xff0000,0x10000],
];
function layout(name) {
  if (name === 'blank') return new Uint8Array(0x1000).fill(255);
  const variable = {
    old:[['photos',1,0x81,OLD,PHOTO_SIZE],['resources',1,0x82,SAVE,0x900000]],
    new:[['gamesave',1,2,SAVE,0x20000],['photos',1,0x81,PHOTOS,PHOTO_SIZE],['resources',1,0x82,RESOURCE,0x8e0000]],
    unknown:[['other',1,0x81,OLD,PHOTO_SIZE]],
  };
  return table([...entries,...variable[name]].map(([label,type,subtype,offset,size])=>({label,type,subtype,offset,size})));
}
function fixture(source='old', target='new') {
  const flash = new Uint8Array(0x1000000).fill(255);
  flash.set(layout(source),TABLE);
  if (source !== 'blank') {
    flash.set(nvs(),NVS);
    flash.fill(19,OLD,OLD+PHOTO_SIZE);
    flash.fill(30,PHOTOS,PHOTOS+PHOTO_SIZE);
    flash.fill(27,SAVE,PHOTOS);
  }
  const writes = [];
  const io = {
    identity:async()=>({family:'ESP32-S3',mac:MAC,flashSize:flash.length}),
    read:async(at,size)=>flash.slice(at,at+size),
    digest:async(at,size)=>md5(flash.subarray(at,at+size)),
    async write(at,bytes){ writes.push(at); flash.set(bytes,at); },
  };
  const journal = {
    async get(){return structuredClone(this.pending);},
    async phase(){return this.step;},
    async create(mac,file,phase='backed-up'){
      assert.equal(mac,MAC);assert.equal(this.pending,undefined);this.pending=structuredClone(file);this.step=phase;
    },
    async mark(mac,sha,phase){assert.equal(mac,MAC);assert.equal(sha,this.pending.sha256);this.step=phase;},
    async finish(mac,sha,phase){
      assert.equal(mac,MAC);assert.equal(sha,this.pending.sha256);if(phase)assert.equal(phase,this.step);
      this.archive=this.pending;delete this.pending;delete this.step;
    },
  };
  const images = [
    [0,Uint8Array.of(1)], [TABLE,layout(target).subarray(0,0xc00)], [0xf000,Uint8Array.of(2)],
    [0x20000,Uint8Array.of(3)], [target==='old'?SAVE:RESOURCE,new Uint8Array(target==='old'?0x900000:0x8e0000).fill(21)],
  ].map(([address,data])=>({address,data,file:address.toString(16)+'.bin',label:'镜像'}));
  const args = {device:'waveshare-v2',io,journal,images,md5,validateSource:async()=>{}};
  async function prepare() {const {prepareFlash}=await import('../public/flash-core/migration.mjs');return prepareFlash(args);}
  async function install(){
    const plan=await prepare();
    for(const img of plan.images){
      await plan.beforeImage?.(img);
      await io.write(img.address,img.data);
      await plan.afterImage?.(img);
    }
    await plan.finish();
    return plan;
  }
  return {flash,io,writes,journal,args,prepare,install};
}
test('先回读持久备份、验证照片副本、清空新 gamesave，再写资源，最后提交分区表',async()=>{
  const f=fixture();
  const write=f.io.write;
  f.io.write=async(at,data)=>{
    assert.ok(f.journal.pending);
    if(at===RESOURCE) assert.equal(f.flash[PHOTOS],19);
    await write(at,data);
  };
  const plan=await f.install();
  assert.deepEqual(f.writes,[PHOTOS,SAVE,0,0xf000,0x20000,RESOURCE,TABLE]);
  assert.deepEqual(f.flash.slice(NVS,NVS+0x6000),nvs());
  assert.ok(f.flash.subarray(SAVE,PHOTOS).every(v=>v===255));
  assert.ok(f.flash.subarray(PHOTOS,RESOURCE).every(v=>v===19));
  assert.equal(f.journal.pending,undefined);
  assert.deepEqual(JSON.parse(await plan.originalBackup.text()),f.journal.archive);
});
test('已迁移设备更新时保留 gamesave、photos 与 NVS',async()=>{
  const f=fixture('new');
  const plan=await f.install();
  assert.equal(plan.migrated,false);
  assert.deepEqual(f.writes,[0,0xf000,0x20000,RESOURCE]);
  assert.equal(f.flash[SAVE],27);
  assert.equal(f.flash[PHOTOS],30);
  assert.deepEqual(f.flash.slice(NVS,NVS+0x6000),nvs());
});
test('微雪只有同表、可核对设备摘要的普通更新才能跳过相同资源',async()=>{
  for (const mode of ['same','table-tail','no-digest','migration','blank']) {
    const source = {migration:'old',blank:'blank'}[mode] || 'new';
    const f = fixture(source);
    const resource = f.args.images.at(-1).data;
    if (mode === 'blank') resource.fill(255);
    f.flash.set(resource,RESOURCE);
    if (mode === 'table-tail') f.flash[TABLE+4095] = 0;
    if (mode === 'no-digest') delete f.io.digest;
    const plan = await f.prepare();
    const writes = plan.images.filter(image=>image.address >= RESOURCE);
    assert.deepEqual(writes.map(image=>[image.address,image.data.length]),
      mode === 'same' ? [] : [[RESOURCE,resource.length]],mode);
    if (source !== 'new') assert.equal(plan.images.at(-1).address,TABLE);
  }
});
test('微雪合并连续变化块，分开写入远处的尾块，中断后重新比对实际闪存',async()=>{
  const f = fixture('new');
  const block = 0x40000;
  const resource = f.args.images.at(-1);
  const tail = resource.data.length - block/2;
  for (let pos=0; pos<resource.data.length; pos+=block) {
    resource.data.fill(pos/block+1,pos,Math.min(pos+block,resource.data.length));
  }
  f.flash.set(resource.data,RESOURCE);
  f.flash[RESOURCE+block] ^= 1;
  f.flash[RESOURCE+3*block-1] ^= 1;
  f.flash[RESOURCE+resource.data.length-1] ^= 1;
  const parts = plan => plan.images.filter(image=>image.address >= RESOURCE);
  const ranges = plan => parts(plan).map(image=>[image.address-RESOURCE,image.data.length]);
  const first = await f.prepare();
  assert.deepEqual(ranges(first),[[block,2*block],[tail,block/2]]);
  const [merged] = parts(first);
  assert.equal(md5(merged.data),md5(resource.data.subarray(block,3*block)));
  // 第一段写到第二块中途拔线。第二块最后一字节仍有差异。
  f.flash.set(merged.data.subarray(0,block+4096),merged.address);
  const retry = await f.install();
  assert.deepEqual(ranges(retry),[[2*block,block],[tail,block/2]]);
  assert.equal(md5(f.flash.subarray(RESOURCE,RESOURCE+resource.data.length)),md5(resource.data));
  assert.deepEqual(ranges(await f.prepare()),[]);
});
test('微雪整包不一致但逐块都报匹配时，禁止开始写入',async()=>{
  const f = fixture('new');
  const resource = f.args.images.at(-1).data;
  f.flash.set(resource,RESOURCE);
  f.flash[RESOURCE] ^= 1;
  const digest = f.io.digest;
  f.io.digest = async(at,size)=>at === RESOURCE && size === 0x40000
    ? md5(resource.subarray(0,size)) : digest(at,size);
  await assert.rejects(f.install,/资源摘要不一致/);
  assert.deepEqual(f.writes,[]);
});
test('微雪单块摘要误报相同时，增量写入后的整区校验必须拦截',async()=>{
  const f = fixture('new');
  const resource = f.args.images.at(-1).data;
  const block = 0x40000;
  f.flash.set(resource,RESOURCE);
  f.flash[RESOURCE] ^= 1;
  f.flash[RESOURCE+2*block] ^= 1;
  const digest = f.io.digest;
  const reads = [];
  f.io.digest = async(at,size)=>{
    reads.push([at,size]);
    if (at === RESOURCE && size === block) return md5(resource.subarray(0,block));
    return digest(at,size);
  };
  const plan = await f.prepare();
  assert.deepEqual(plan.images.filter(img=>img.address >= RESOURCE).map(img=>img.address),[RESOURCE+2*block]);
  for (const image of plan.images) await f.io.write(image.address,image.data);
  await assert.rejects(plan.finish(),/资源包校验失败/);
  assert.deepEqual(reads.at(-1),[RESOURCE,resource.length]);
});
test('微雪分块读取无效摘要或 USB 中断时停止，不能提前擦写主程序',async()=>{
  for (const mode of ['malformed','disconnect']) {
    const f = fixture('new');
    const digest = f.io.digest;
    f.io.digest = async(at,size)=>{
      if (at !== RESOURCE+0x40000) return digest(at,size);
      if (mode === 'disconnect') throw Error('USB 断开');
      return 'z'.repeat(32);
    };
    await assert.rejects(f.install,mode === 'disconnect' ? /USB 断开/ : /摘要/);
    assert.deepEqual(f.writes,[]);
  }
});
test('新布局降级、未知或不匹配设备、残留存档的空白表一律在擦写前拦截',async()=>{
  for(const [source,target,adjust] of [
    ['new','old'],['unknown','new'],['old','new',f=>{f.args.device='sdgoods';}],
    ['old','new',f=>{f.io.identity=async()=>({family:'ESP32',mac:MAC,flashSize:0x1000000});}],
    ['blank','new',f=>{f.flash[SAVE]=0;}], ['blank','new',f=>{f.flash[OLD]=0;}],
  ]) {
    const f=fixture(source,target); adjust?.(f);
    await assert.rejects(f.install);
    assert.deepEqual(f.writes,[]);
  }
});
test('拒绝缺失、额外、越界镜像和截短资源，备份或预检失败时保护旧布局',async()=>{
  const changes=[
    f=>f.args.images.pop(),
    f=>f.args.images.push({...f.args.images[0],address:NVS}),
    f=>{f.args.images[2].data=new Uint8Array(0x2001);},
    f=>{f.args.images.at(-1).data=new Uint8Array(1);},
    f=>{f.args.validateSource=()=>{throw Error('存档无法解码');};},
    f=>{f.journal.create=()=>{throw Error('磁盘空间不足');};},
    f=>{const get=f.journal.get.bind(f.journal);f.journal.get=async()=>{const p=await get();if(p)p.sha256='0'.repeat(64);return p;};},
    f=>{f.io.digest=async()=> '0'.repeat(32);},
  ];
  for(const change of changes){const f=fixture();change(f);await assert.rejects(f.install);assert.deepEqual(f.writes,[]);}
});
test('写入照片后设备摘要异常则停止，保留持久备份和旧分区表',async()=>{
  const f=fixture();
  const write=f.io.write;
  f.io.write=async(at,data)=>{await write(at,data);f.flash[at]^=1;};
  await assert.rejects(f.install);
  assert.deepEqual(f.writes,[PHOTOS]); assert.ok(f.journal.pending);
});
test('资源覆盖旧相册和分区表部分写入后均可从同一份备份继续',async()=>{
  for(const torn of [false,true]) {
    const f=fixture(), write=f.io.write;
    f.io.write=async(at,data)=>{
      if(at===TABLE){if(torn){f.flash.fill(255,TABLE,TABLE+0x1000);f.flash.set(data.subarray(0,47),TABLE);}throw Error('断电');}
      await write(at,data);
    };
    await assert.rejects(f.install,/断电/);
    assert.equal(f.flash[OLD],21);
    const original=f.journal.pending.sha256;
    f.io.write=write;f.writes.length=0;
    await f.install();
    assert.equal(f.flash[PHOTOS],19);assert.equal(f.journal.archive.sha256,original);
    assert.equal(f.writes.at(-1),TABLE);assert.ok(!f.writes.includes(PHOTOS));
  }
});
test('旧相册、NVS、设备标识或备份摘要不匹配时，禁止使用待完成备份',async()=>{
  for(const alter of [
    f=>{f.flash[OLD]^=1;},f=>{f.flash[NVS+128]^=1;},
    f=>{f.io.identity=async()=>({family:'ESP32-S3',mac:'02:11:22:33:44:51',flashSize:0x1000000});},
    f=>{f.journal.pending.sha256='0'.repeat(64);},
    f=>{f.flash.fill(0,TABLE,TABLE+32);f.flash[OLD]^=1;},
    f=>{f.flash.set(layout('unknown'),TABLE);},
  ]){
    const f=fixture(), write=f.io.write;
    f.io.write=()=>{throw Error('断电');};
    await assert.rejects(f.install,/断电/);
    alter(f);f.io.write=write;
    await assert.rejects(f.install); assert.deepEqual(f.writes,[]); assert.ok(f.journal.pending);
  }
});
test('分区表已提交、备份归档前中断时不清空正在使用的新 gamesave',async()=>{
  const f=fixture(), finish=f.journal.finish;
  f.journal.finish=()=>{throw Error('断电');};
  await assert.rejects(f.install,/断电/);
  f.flash[SAVE]=13;f.flash[NVS+128]=7;f.flash[PHOTOS]=11;f.journal.finish=finish;f.writes.length=0;
  const plan=await f.install();
  assert.equal(plan.migrated,false);assert.equal(f.flash[PHOTOS],11);assert.equal(f.flash[SAVE],13);assert.equal(f.flash[NVS+128],7);assert.ok(f.journal.archive);assert.ok(plan.originalBackup);
  assert.deepEqual(f.writes,[0,0xf000,0x20000,RESOURCE]);
});
test('全空白板首次安装可在资源覆盖旧相册地址后重试',async()=>{
  const f=fixture('blank');const write=f.io.write;
  f.io.write=async(at,data)=>{if(at===TABLE)throw Error('断电');await write(at,data);};
  await assert.rejects(f.install,/断电/);
  f.io.write=write;await f.install();
  assert.ok(f.flash.subarray(SAVE,RESOURCE).every(b=>b===255));
  assert.deepEqual(f.flash.subarray(TABLE,TABLE+0xc00),layout('new').subarray(0,0xc00));
});
test('清单顺序不影响刷入顺序，第一次写入前即可下载独立备份',async()=>{
  const f=fixture();f.args.images.reverse();
  let offered;
  f.args.onBackup=async blob=>{offered=await blob.text();assert.deepEqual(f.writes,[]);};
  const write=f.io.write;
  f.io.write=async(at,data)=>{assert.equal(JSON.parse(offered).sha256,f.journal.pending.sha256);await write(at,data);};
  await f.install();
  assert.deepEqual(f.writes,[PHOTOS,SAVE,0,0xf000,0x20000,RESOURCE,TABLE]);
});
test('没有设备 MD5 指令时逐字节回读，短读不会开始迁移',async()=>{
  const f=fixture();delete f.io.digest;
  const read=f.io.read;let calls=0;
  f.io.read=async(at,size)=>{
    const bytes=await read(at,size);
    return at===OLD && ++calls===2 ? bytes.subarray(0,size-1) : bytes;
  };
  await assert.rejects(f.install,/回读/);assert.deepEqual(f.writes,[]);
});
test('原机备份和新照片已校验时可修复恰好像无 MD5 历史分区表的写入前缀',async()=>{
  for(const length of [128,143,256]) {
    const f=fixture(), write=f.io.write;
    f.io.write=async(at,data)=>{
      if(at===TABLE){f.flash.fill(255,TABLE,TABLE+0x1000);f.flash.set(data.subarray(0,length),TABLE);throw Error('断电');}
      await write(at,data);
    };
    await assert.rejects(f.install,/断电/);
    f.io.write=write;
    await f.install();
    assert.equal(f.flash[PHOTOS],19);assert.ok(f.journal.archive);
  }
});
test('表已擦除时检查所有兼容硬件的玩家数据区，资源镜像不会覆盖遗留存档',async()=>{
  for(const [target,at] of [['old',SAVE],['old',PHOTOS],['old',0xa30000],['new',0xa30000]]) {
    const f=fixture('blank',target);f.flash[at]=1;
    await assert.rejects(f.install);assert.deepEqual(f.writes,[]);
  }
});
test('空白旧布局刷入资源后中断，可以重新连接并完成',async()=>{
  const f=fixture('blank','old'),write=f.io.write;
  f.io.write=async(at,data)=>{await write(at,data);if(at===SAVE)throw Error('断电');};
  await assert.rejects(f.install,/断电/);
  assert.deepEqual(f.flash.subarray(TABLE,TABLE+0xc00),layout('old').subarray(0,0xc00));
  f.io.write=write;await f.install();
});
test('谷仓 32 MiB 空表刷入新资源前会检查旧版低地址 userdata',async()=>{
  const f=fixture('blank');
  const rows=[...entries.slice(0,5),
    ['resources',1,0x83,0x620000,0x1800000],['userdata',1,0x83,0x1e20000,0x1c0000],
    ['resmeta',1,2,0x1fe0000,0x10000],['coredump',1,3,0x1ff0000,0x10000]];
  f.args.images[1].data=table(rows.map(([label,type,subtype,offset,size])=>({label,type,subtype,offset,size})));
  f.args.images[4].address=0x620000;
  f.args.images.push(...[0x320000,0x1fe0000].map(address=>({address,data:Uint8Array.of(1)})));
  f.args.device='sdgoods';
  f.io.identity=async()=>({family:'ESP32-S3',mac:MAC,flashSize:32*1048576});
  f.flash[OLD]=0x87;
  await assert.rejects(f.install,/仍有数据/);assert.deepEqual(f.writes,[]);
});
test('更换浏览器丢失迁移指针时，拒绝覆盖仅剩的已搬迁相册',async()=>{
  const {crc32}=require('node:zlib');
  const header=Buffer.alloc(36);
  [0,PHOTO_SIZE,4096,4096,16,16,2,32].forEach((value,i)=>header.writeUInt32LE(value,i*4));
  header.writeUInt32LE(crc32(header.subarray(0,32),0xffffffff),32);
  for(const target of ['old','new']) {
    const f=fixture('old',target);
    f.flash.set(header,RESOURCE-4096);
    await assert.rejects(f.install,/原浏览器/);
    assert.deepEqual(f.writes,[]);
    f.flash.copyWithin(OLD,PHOTOS,RESOURCE);
    await assert.rejects(f.install,/原浏览器/);
    assert.deepEqual(f.writes,[]);
  }
});
test('新采集的原件可在存档预检失败前下载，解除待迁移标记但保留归档',async()=>{
  const f=fixture();let copy;
  f.args.onBackup=async blob=>{copy=JSON.parse(await blob.text());};
  f.args.validateSource=()=>{assert.equal(copy.sha256,f.journal.pending.sha256);throw Error('无法解码旧存档');};
  await assert.rejects(f.install,/无法解码旧存档/);
  assert.deepEqual(f.writes,[]);assert.equal(f.journal.pending,undefined);
  assert.deepEqual(f.journal.archive,copy);
});
test('断电重试后预检失败，已进行过写入的迁移标记和原始备份均保留',async()=>{
  const f=fixture();f.io.write=()=>{throw Error('断电');};
  await assert.rejects(f.install,/断电/);
  const original=f.journal.pending.sha256;
  f.args.validateSource=()=>{throw Error('不兼容存档');};
  await assert.rejects(f.install,/不兼容存档/);
  assert.equal(f.journal.pending.sha256,original);assert.deepEqual(f.writes,[]);
});

test('备份写盘后尚未开始擦写时断开，下次采集原机最新 NVS 和照片',async()=>{
  const f=fixture();
  f.args.onBackup=()=>{throw Error('断开');};
  await assert.rejects(f.install,/断开/);
  const first=f.journal.pending;
  assert.equal(f.journal.step,'backed-up');
  f.flash[NVS+128]=49; f.flash[OLD+17]=225;
  delete f.args.onBackup;
  await f.install();
  assert.notEqual(f.journal.archive.sha256,first.sha256);
  assert.equal(f.flash[PHOTOS+17],225);
  assert.equal(f.flash[NVS+128],49);
});

test('回读校验后的每个擦写阶段持久记录先于真实写入',async()=>{
  const f=fixture(), phases=[];
  const write=f.io.write;
  f.io.write=async(at,data)=>{phases.push(f.journal.step);await write(at,data);};
  await f.install();
  assert.deepEqual(phases,['copying-photos','initializing-game','writing-firmware','writing-firmware',
    'writing-firmware','writing-firmware','writing-table']);
});

test('相册副本已经验证时，旧相册或原分区表发生变化都要保留现场',async()=>{
  for(const change of [f=>{f.flash[OLD+77]^=1;},f=>{f.flash[TABLE+0xe00]=10;}]) {
    const f=fixture();
    await f.prepare();
    change(f);
    f.writes.length=0;
    await assert.rejects(f.install);
    assert.deepEqual(f.writes,[]);assert.ok(f.journal.pending);
  }
});

async function cutWithBackup(at,partial) {
  const f=fixture(),write=f.io.write;
  f.io.write=async(address,data)=>{
    if(address===at){partial?.(f,data);throw Error('断开');}
    await write(address,data);
  };
  await assert.rejects(f.install,/断开/);
  f.args.recoveryFile=f.journal.pending;
  delete f.journal.pending;delete f.journal.step;
  f.writes.length=0;f.io.write=write;
  return f;
}

test('换浏览器后用同机备份续接照片、gamesave、资源和末次分区表写入',async()=>{
  for(const [at,partial] of [
    [PHOTOS,(f,data)=>f.flash.set(data.subarray(0,5555),PHOTOS)],
    [SAVE,(f,data)=>f.flash.set(data.subarray(0,4096),SAVE)],
    [RESOURCE,(f,data)=>{
      f.flash.set(data.subarray(0,OLD-RESOURCE+5000),RESOURCE);
      f.flash.fill(255,OLD+5000,OLD+8192);
    }],
    [TABLE,(f,data)=>{f.flash.fill(255,TABLE,TABLE+4096);f.flash.set(data.subarray(0,66),TABLE);}],
    [TABLE,f=>f.flash.fill(255,TABLE,TABLE+4096)],
  ]) {
    const f=await cutWithBackup(at,partial);
    const sha=f.args.recoveryFile.sha256;
    assert.equal((await f.install()).migrated,true);
    assert.equal(f.flash[PHOTOS],19);assert.equal(f.flash[SAVE],255);
    assert.deepEqual(f.flash.slice(NVS,NVS+0x6000),nvs());
    assert.equal(f.journal.archive.sha256,sha);
    if(at===TABLE) assert.deepEqual(f.writes,[TABLE]);
  }
});

test('导入原件前核对设备、摘要、原始 NVS、两份照片和写入前缀',async()=>{
  for(const corrupt of [
    f=>{f.args.recoveryFile.sha256='0'.repeat(64);},
    f=>{f.io.identity=async()=>({family:'ESP32-S3',mac:'02:11:22:33:44:51',flashSize:0x1000000});},
    f=>{f.flash[NVS+128]^=1;},
    f=>{f.flash[OLD+17]^=1;},
    f=>{f.flash[PHOTOS+17]^=1;},
    f=>{f.flash.set(layout('unknown'),TABLE);},
    f=>{f.flash.fill(255,TABLE,TABLE+4096);f.flash[TABLE]=0;},
    f=>{f.flash.fill(255,TABLE,TABLE+4096);f.flash[0x20000]^=1;},
  ]) {
    const f=await cutWithBackup(TABLE);
    corrupt(f);
    await assert.rejects(f.install);assert.deepEqual(f.writes,[]);assert.equal(f.journal.pending,undefined);
  }
});

test('旧资源仅部分写入时排除更新过的照片字节，保留原机和独立备份',async()=>{
  const f=await cutWithBackup(RESOURCE,(device,data)=>{
    device.flash.set(data.subarray(0,OLD-RESOURCE+36),RESOURCE);
    device.flash[OLD+100]=28;
  });
  await assert.rejects(f.install,/旧相册/);assert.deepEqual(f.writes,[]);assert.equal(f.journal.pending,undefined);
});

test('v25 的旧式指针以实际介质恢复，已经搬迁的相册不能掩盖新写入的照片',async()=>{
  for(const changed of [true,false]){
    const f=await cutWithBackup(TABLE);
    f.journal.step='legacy';f.journal.pending=f.args.recoveryFile;delete f.args.recoveryFile;
    if(changed){
      f.flash[OLD+100]=28;
      await assert.rejects(f.install,/旧相册/);assert.deepEqual(f.writes,[]);
    } else {
      await f.install();assert.equal(f.flash[PHOTOS+100],19);assert.ok(f.journal.archive);
    }
  }
});

test('NVS 损坏时可下载准确的原始区字节，再释放未写入的标记',async()=>{
  const f=fixture();f.flash[NVS]=1;
  let original;
  f.args.onBackup=async blob=>{original=JSON.parse(await blob.text());};
  await assert.rejects(f.install,/存档分区/);
  assert.equal(Buffer.from(original.partitions.nvs,'base64')[0],1);
  assert.equal(f.journal.pending,undefined);assert.deepEqual(f.journal.archive,original);
  assert.deepEqual(f.writes,[]);
});

test('新版设备没有待迁移记录时要求走普通更新，禁止用历史原件重建现场',async()=>{
  const f=await cutWithBackup(TABLE);
  f.flash.set(layout('new'),TABLE);
  f.flash[PHOTOS]=193;f.flash[SAVE]=90;
  await assert.rejects(f.install,/直接更新/);
  assert.deepEqual(f.writes,[]);assert.equal(f.journal.pending,undefined);
  assert.equal(f.flash[PHOTOS],193);assert.equal(f.flash[SAVE],90);
});

test('重复刷资源时更早的扇区再次断电，须用完整固件和逐扇区证据核实两次擦写',async()=>{
  for(const extraChange of [false,true]){
    const f=await cutWithBackup(RESOURCE,(device,data)=>{
      device.flash.set(data.subarray(0,OLD-RESOURCE+16384+83),RESOURCE);
      device.flash.fill(255,OLD+16384+83,OLD+20480);
    });
    f.flash.fill(255,RESOURCE+1821,RESOURCE+4096);
    if(extraChange){
      f.flash[RESOURCE+10000]=28;
      await assert.rejects(f.install,/旧相册/);assert.deepEqual(f.writes,[]);assert.equal(f.journal.pending,undefined);
    } else {
      await f.install();assert.equal(f.flash[PHOTOS],19);assert.ok(f.journal.archive);
    }
  }
});

test('外部原件与旧地址相同但新相册已变化，没有 WL 标记也不能覆盖',async()=>{
  const f=await cutWithBackup(RESOURCE);
  f.flash[PHOTOS+318]^=1;
  await assert.rejects(f.install,/新相册/);
  assert.equal(f.journal.pending,undefined);
  assert.deepEqual(f.writes,[]);
});

function factoryBoard(rows = [
  {label:'nvs',type:1,subtype:2,offset:NVS,size:0x5000},
  {label:'factory',type:0,subtype:0,offset:0x10000,size:0x300000},
  {label:'storage',type:1,subtype:0x82,offset:0x310000,size:0xcf0000},
]) {
  const f = fixture('unknown');
  f.flash.set(table(rows),TABLE);
  f.flash[rows.find(e=>e.type===0).offset]=0xe9;
  f.flash[0x320000]=1;
  f.flash[0xff0000]=3;
  f.args.packageId='firmware-1';
  const create=f.journal.create;
  f.journal.create=async function(mac,file,phase,id){
    await create.call(this,mac,file,phase);
    this.packageId=id;
  };
  f.journal.target=async function(){return this.packageId;};
  f.confirmations=0;
  f.args.confirmInstall=async()=>{f.confirmations++;return true;};
  return {...f,rows,get count(){return f.confirmations;}};
}

// 用户反馈的微雪出厂布局。分区摘要没有 flags，覆盖普通和只读两种 NVS。
function largeFactory(flags=0) {
  return factoryBoard([
    {label:'nvsfactory',type:1,subtype:2,offset:NVS,size:200*1024,flags},
    {label:'nvs',type:1,subtype:2,offset:0x3b000,size:840*1024},
    {label:'otadata',type:1,subtype:0,offset:0x10d000,size:8192},
    {label:'phy_init',type:1,subtype:1,offset:0x10f000,size:4096},
    {label:'model',type:1,subtype:0x82,offset:0x110000,size:960*1024},
    {label:'factory',type:0,subtype:0,offset:0x200000,size:8192*1024},
    {label:'storage',type:1,subtype:0x82,offset:0xa00000,size:6144*1024},
  ]);
}

test('微雪首次安装：200 + 840 KiB 出厂 NVS 分块预检，确认前不写入',async()=>{
  for (const flags of [0,2]) {
    const f=largeFactory(flags);
    const progress=[];
    f.args.report=(label,p)=>{if(label==='正在检查原有固件和存档') progress.push(p);};
    const read=f.io.read;
    const reads=[];
    f.io.read=async(at,size,step)=>{
      reads.push([at,size]);
      return read(at,size,step);
    };
    let prompted=false;
    f.args.confirmInstall=async()=>{
      prompted=true;
      assert.deepEqual(f.writes,[]);
      assert.equal(f.journal.pending,undefined);
      assert.ok(reads.every(([,size])=>size<=256*1024));
      assert.ok(reads.some(([at,size])=>at+size===0x10d000));
      assert.equal(progress[0],0);
      assert.ok(progress.some(p=>p>0 && p<100));
      assert.equal(progress.at(-1),100);
      return flags===2;
    };
    if (flags===2) {
      await f.install();
      assert.equal(f.writes.at(-1),TABLE);
      assert.deepEqual(f.flash.slice(TABLE,TABLE+4096),layout('new'));
    } else {
      await assert.rejects(f.install(),/取消/);
      assert.deepEqual(f.writes,[]);
    }
    assert.ok(prompted);
  }
});

test('微雪首次安装：其他固件的通用分区名和超过 2 MiB 的 NVS 也可进入确认',async()=>{
  const f=factoryBoard([
    {label:'factory',type:0,subtype:0,offset:0x10000,size:0x1f0000},
    {label:'config',type:1,subtype:2,offset:0x200000,size:0x300000},
    {label:'resources',type:1,subtype:0x82,offset:0x500000,size:0x500000},
  ]);
  await f.install();
  assert.equal(f.count,1);
  assert.equal(f.writes.at(-1),TABLE);
});

test('微雪首次安装：分块边界、只读区、分区末尾的存档和不支持的标记均受保护',async()=>{
  for (const change of [
    f=>f.flash.set(Buffer.from('state_a\0'),NVS+32),
    f=>f.flash.set(Buffer.from('save_archive'),NVS+256*1024-5),
    f=>f.flash.set(Buffer.from('room_photo'),0x3b000-2),
    f=>f.flash.set(Buffer.from('StickMon'),0x10d000-8),
    f=>f.flash.set(Buffer.from('StickMon'),0x200000+80),
    ...[1,3,4].map(flags=>f=>f.flash.set(table(f.rows.map((e,i)=>i ? e : {...e,flags})),TABLE)),
  ]) {
    const f=largeFactory(2);
    change(f);
    await assert.rejects(f.install(),/已停止安装/);
    assert.equal(f.count,0);
    assert.deepEqual(f.writes,[]);
    assert.equal(f.journal.pending,undefined);
  }
});

test('微雪首次安装：大分区覆盖旧资源头或相册尾时，仍按实际地址检查',async()=>{
  const {idfCrc}=await import('../public/flash-core/preflight-extract.mjs');
  for (const kind of ['资源','相册']) {
    const f=factoryBoard([
      {label:'factory',type:0,subtype:0,offset:0x10000,size:0x600000},
      {label:'data',type:1,subtype:2,offset:0x610000,size:0x120000},
    ]);
    const view=new DataView(f.flash.buffer);
    if (kind==='资源') {
      view.setUint16(SAVE+252,0x0529^256^(0x900000/4096),true);
    } else {
      const at=RESOURCE-4096;
      view.setUint32(at+4,PHOTO_SIZE,true);
      view.setUint32(at+8,4096,true);
      view.setUint32(at+12,4096,true);
      view.setUint32(at+20,16,true);
      view.setUint32(at+32,idfCrc(f.flash.subarray(at,at+32)),true);
    }
    await assert.rejects(f.install(),/已停止安装/);
    assert.equal(f.count,0);
    assert.deepEqual(f.writes,[]);
  }
});

test('微雪首次安装：确认期间大分区最后一块变化也禁止写入',async()=>{
  const f=largeFactory(2);
  let prompted=false;
  f.args.confirmInstall=async()=>{prompted=true;f.flash[0x10d000-1]^=1;return true;};
  await assert.rejects(f.install(),/已停止安装/);
  assert.ok(prompted);
  assert.deepEqual(f.writes,[]);
  assert.equal(f.journal.pending,undefined);
});

test('微雪首次安装：整机原始镜像逐段校验，取消不留写入和迁移记录',async()=>{
  const f=factoryBoard();
  f.args.confirmInstall=async({backup})=>{
    const progress=[];
    const blob=await backup(p=>progress.push(p));
    assert.deepEqual(new Uint8Array(await blob.arrayBuffer()),f.flash);
    assert.equal(blob.size,16*1048576);
    assert.equal(progress.at(-1),100);
    return false;
  };
  await assert.rejects(f.install(),/取消/);
  assert.deepEqual(f.writes,[]);
  assert.equal(f.journal.pending,undefined);
});

test('微雪首次安装：仅在确认和持久化成功后初始化，原表最后替换',async()=>{
  const f=factoryBoard();
  const write=f.io.write;
  f.io.write=async(at,data)=>{
    assert.equal(f.count,1);
    assert.ok(f.journal.pending.initialTable);
    assert.equal(f.journal.packageId,f.args.packageId);
    assert.deepEqual(f.flash.slice(TABLE,TABLE+4096),table(f.rows));
    await write(at,data);
  };
  const plan=await f.install();
  assert.equal(plan.migrated,false);
  assert.equal(f.writes.at(-1),TABLE);
  assert.deepEqual(f.flash.slice(TABLE,TABLE+4096),layout('new'));
  assert.ok(f.flash.slice(NVS,0xf000).every(b=>b===255));
  assert.ok(f.flash.slice(SAVE,RESOURCE).every(b=>b===255));
  assert.equal(f.flash[OLD],21);
  assert.equal(f.journal.pending,undefined);
});

test('微雪首次安装：存档痕迹、坏表、手动恢复、不同目标或未接入的入口均不能触发初始化',async()=>{
  for (const change of [
    f=>f.flash.set(Buffer.from('stickmon'),NVS+72),
    f=>f.flash.set(Buffer.from('state_a\0'),SAVE+0x1f048),
    f=>f.flash.set(Buffer.from('SAVE-B  BIN'),OLD+32),
    f=>f.flash.set(Buffer.from('StickMon'),0x20000+48),
    f=>f.flash.set(table([...f.rows.slice(0,2),{...f.rows[2],label:'gamesave'}]),TABLE),
    f=>f.flash.set(table(f.rows.slice(0,1)),TABLE),
    f=>{ f.flash[0x10000]=255; },
    f=>{ f.flash[TABLE+111]^=1; },
    f=>{ f.flash[TABLE+4095]=7; },
    f=>{ f.args.recoveryFile={format:'stickmon-device-backup'}; },
    f=>{ f.args.device='sdgoods'; },
    f=>{ f.args.images[1].data=layout('old'); },
    f=>{ delete f.args.confirmInstall; },
    f=>{ f.args.images.pop(); },
    f=>{ f.flash.fill(255,TABLE,TABLE+4096); },
  ]) {
    const f=factoryBoard();
    change(f);
    await assert.rejects(f.install());
    assert.equal(f.count,0);
    assert.deepEqual(f.writes,[]);
  }
});

test('微雪首次安装：弹窗期间更换设备、读取备份损坏或无法持久化均禁止写入',async()=>{
  for (const change of [
    f=>{ f.args.confirmInstall=async()=>{f.flash[SAVE]^=1;return true;}; },
    f=>{ f.args.confirmInstall=async()=>{f.flash[TABLE]^=1;return true;}; },
    f=>{ f.args.confirmInstall=async()=>{f.io.identity=async()=>({mac:'aa:bb:cc:dd:ee:ff'});return true;}; },
    f=>{ f.args.confirmInstall=async({backup})=>{f.io.digest=async()=>'';await backup(()=>{});return true;}; },
    f=>{ f.journal.create=async()=>{throw Error('存储已满');}; },
    f=>{ f.journal.target=async()=>undefined; },
  ]) {
    const f=factoryBoard();
    change(f);
    await assert.rejects(f.install());
    assert.deepEqual(f.writes,[]);
  }
});

test('微雪首次安装：初始化断线重新确认，固件或分区表写到一半只允许同一包续刷',async()=>{
  for (const at of [SAVE,0x20000,RESOURCE,TABLE]) {
    const f=factoryBoard();
    const write=f.io.write;
    f.io.write=async(addr,data)=>{
      if (addr!==at) return write(addr,data);
      if (at===TABLE) f.flash.fill(255,TABLE,TABLE+4096);
      await write(addr,data.slice(0,at===RESOURCE?0x830000:19));
      throw Error('断线');
    };
    await assert.rejects(f.install(),/断线/);
    f.io.write=write;
    f.writes.length=0;
    f.args.packageId='firmware-2';
    await assert.rejects(f.install(),/同一个固件包/);
    assert.deepEqual(f.writes,[]);
    f.args.packageId='firmware-1';
    await f.install();
    assert.equal(f.count,at===SAVE?2:1);
    assert.equal(f.writes.at(-1),TABLE);
    assert.equal(f.journal.pending,undefined);
  }
});

test('微雪首次安装：普通更新、旧档迁移、空白板均不会出现清除确认，无表残留数据停止',async()=>{
  for (const source of ['old','new','blank','no-table']) {
    const f=fixture(source==='no-table'?'blank':source);
    f.args.confirmInstall=assert.fail;
    f.args.packageId='firmware-1';
    if (source==='no-table') {
      f.flash[0x20000]=0xe9;
      await assert.rejects(f.install(),/仍有数据/);
      assert.deepEqual(f.writes,[]);
    } else {
      await f.install();
      assert.equal(f.flash[NVS],source==='blank'?255:nvs()[0]);
      assert.equal(f.flash[PHOTOS],{new:30,old:19,blank:255}[source]);
    }
  }
});
