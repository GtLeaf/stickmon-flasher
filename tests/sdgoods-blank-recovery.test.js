// 空板安装已经写完固件、尚未提交分区表时，清空浏览器后仍可只提交分区表。
'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {sdgoodsFactory,sdgoodsPlugins,targetEntries} = require('./helpers/official-boards');
const {md5,table} = require('./helpers/device-backup-fixtures');

function sdgoodsBoard() {
  const entries = targetEntries(true);
  const tableImage = {address:0x8000,data:table(entries).subarray(0,0xc00)};
  const firmware = [0,0xf000,0x20000,0x320000,0x710000].map(address => ({
    address, data:Buffer.alloc(address === 0x710000 ? 0x18e0000 : 32,65),
  }));
  const images = [tableImage,...firmware];
  const flash = Buffer.alloc(32*1048576,255);
  const writes = [];
  const journal = {get:async()=>undefined,phase:async()=>undefined,create:assert.fail};
  const io = {
    identity:async()=>({family:'ESP32-S3',flashSize:flash.length,mac:'12:34:56:78:9a:bc'}),
    read:async(at,size)=>Uint8Array.from(flash.subarray(at,at+size)),
    write:async at=>writes.push(at),
    digest:async(at,size)=>md5(flash.subarray(at,at+size)),
  };
  return {flash,writes,firmware,tableImage,args:{device:'sdgoods',io,md5,images,journal}};
}

test('谷仓空板仅在全部固件匹配、玩家区为空时提交分区表', async () => {
  const {prepareFlash} = await import('../public/flash-core/migration.mjs');
  const {inspectMigrationState} = await import('../public/flash-core/migration-state.mjs');
  const {flash,firmware,tableImage,args} = sdgoodsBoard();
  const {io,journal} = args;
  for (const {address,data} of firmware) flash.set(data,address);
  const prepare = () => prepareFlash({...args,finishBlankInstall:true});
  for (const length of [0,41]) {
    flash.fill(255,0x8000,0x9000);
    flash.set(tableImage.data.subarray(0,length),0x8000);
    assert.equal((await inspectMigrationState(io,md5,journal)).state,'uncertain');
    for (const address of [0x9000,0x620000,0x640000,0xf20000,0x1e20000,0x20000,0x320000]) {
      flash[address] ^= 1;
      await assert.rejects(prepare);
      flash[address] ^= 1;
    }
    const plan = await prepare();
    assert.deepEqual(plan.images,[tableImage]);
    await assert.rejects(() => plan.finish());
    flash.set(tableImage.data,tableImage.address);
    await plan.finish();
    await assert.rejects(prepare);
  }
  flash.fill(255,0x8000,0x9000);
  flash[0x8000] = 0;
  await assert.rejects(prepare);
});

test('主站谷仓官方出厂表：不能按空板续刷，也不能未确认就改写应用数据',async()=>{
  const {prepareFlash}=await import('../public/flash-core/migration.mjs');
  const {inspectMigrationState}=await import('../public/flash-core/migration-state.mjs');
  const {flash,writes,args}=sdgoodsBoard();
  const {io,journal}=args;
  args.packageId='official-to-stickmon';
  flash.set(sdgoodsFactory(),0x8000);
  flash[0x10000]=0xe9;
  flash.write('app-data',0x1000000);
  assert.equal((await inspectMigrationState(io,md5,journal)).state,'normal');
  await assert.rejects(prepareFlash(args),/设备分区表不符合目标写入前缀/);
  await assert.rejects(prepareFlash({...args,finishBlankInstall:true}),/不符合空板安装/);
  assert.deepEqual(writes,[]);
});

function firstInstallBoard(source=sdgoodsPlugins(true)) {
  const board=sdgoodsBoard();
  const {flash,writes,args}=board;
  const {io,journal}=args;
  flash.set(source,0x8000);
  flash[0x10000]=0xe9;
  flash[0x9000]=0xfe;
  flash[0x620000]=23;
  flash[0x1ff0000]=12;
  flash.write('app-data',0x1000000);
  args.packageId='stickmon-1';
  args.confirmInstall=async()=>true;
  Object.assign(journal,{
    get:async()=>journal.file,phase:async()=>journal.step,target:async()=>journal.packageId,
    create:async(mac,file,step,packageId)=>{
      assert.equal(journal.file,undefined);
      Object.assign(journal,{file,step,packageId});
    },
    mark:async(mac,hash,step)=>{assert.equal(hash,journal.file.sha256);journal.step=step;},
    finish:async(mac,hash)=>{assert.equal(hash,journal.file.sha256);delete journal.file;delete journal.step;},
  });
  io.write=async(at,data)=>{
    assert.ok(journal.file.initialTable);
    writes.push(at);
    flash.set(data,at);
  };
  return board;
}

test('谷仓首次安装：32 MB 备份包含高地址应用数据，取消后整机不变',async()=>{
  const {prepareFlash}=await import('../public/flash-core/migration.mjs');
  const {flash,writes,args}=firstInstallBoard(sdgoodsFactory());
  const before=md5(flash);
  args.confirmInstall=async({backup})=>{
    const blob=await backup();
    assert.equal(blob.size,32*1048576);
    assert.equal(md5(new Uint8Array(await blob.arrayBuffer())),before);
    return false;
  };
  await assert.rejects(prepareFlash(args),{name:'InstallCancelled'});
  assert.equal(md5(flash),before);
  assert.deepEqual(writes,[]);
  assert.equal(args.journal.file,undefined);
});

test('谷仓首次安装：出厂、插件及第三方固件都只查分区表，历史残留不阻止确认',async()=>{
  const {prepareFlash}=await import('../public/flash-core/migration.mjs');
  const other=table([{label:'app',type:0,subtype:0,offset:0x10000,size:0x500000},
    {label:'custom',type:1,subtype:2,offset:0x510000,size:0x100000}]);
  for (const source of [sdgoodsFactory(),sdgoodsPlugins(false),sdgoodsPlugins(true),other]) {
    const {flash,writes,args}=firstInstallBoard(source);
    flash.write('sg_stickmon',0x9000);
    flash.write('save-a.bin',0xf20000+0xbff80);
    flash.write('save_archive',0x1e20000+0x40000-3);
    flash.write('StickMon',0x320000+32);
    const accesses=[];
    for (const op of ['read','digest']) {
      const fn=args.io[op];
      args.io[op]=async(at,size,...rest)=>{
        accesses.push([op,at,size]);
        return fn(at,size,...rest);
      };
    }
    args.confirmInstall=async()=>{
      assert.deepEqual(accesses,[['read',0x8000,4096],['digest',0x8000,4096]]);
      return false;
    };
    await assert.rejects(prepareFlash(args),{name:'InstallCancelled'});
    assert.deepEqual(writes,[]);
    assert.equal(args.journal.file,undefined);
  }
});

test('谷仓首次安装：确认时分区表变化仍禁止写入',async()=>{
  const {prepareFlash}=await import('../public/flash-core/migration.mjs');
  const {flash,writes,args}=firstInstallBoard();
  args.confirmInstall=async()=>{flash[0x8000]^=1;return true;};
  await assert.rejects(prepareFlash(args),/分区表已变化/);
  assert.deepEqual(writes,[]);
  assert.equal(args.journal.file,undefined);
});

test('谷仓首次安装：只允许官方动态槽占位，篡改、重叠、越界、错误标记均拦截',async()=>{
  const {prepareFlash}=await import('../public/flash-core/migration.mjs');
  const {inspectMigrationState}=await import('../public/flash-core/migration-state.mjs');
  const {flash,writes,args}=firstInstallBoard();
  const {io,journal}=args;
  args.confirmInstall=assert.fail;
  const original=sdgoodsPlugins(true);
  const {createHash}=require('node:crypto');
  const invalid=[
    b=>b.writeUInt32LE(0x300000,5*32+8), // 与已分配的 ota_0 重叠
    b=>b.writeUInt32LE(0x1000000,4*32+8),
    b=>b.writeUInt32LE(0x330000,5*32+4),
    b=>b.writeUInt32LE(1,5*32+28),
    b=>{b[5*32+3]=0x10;},
    b=>b.writeUInt32LE(0,2*32+8),
    b=>b.write('ota_2',5*32+12),
    b=>{b[4095]=0;},
  ];
  for (const change of [...invalid,null]) {
    const b=Buffer.from(original);
    if (change) {
      change(b);
      b.set(createHash('md5').update(b.subarray(0,22*32)).digest(),22*32+16);
    } else b[22*32+16]^=1;
    flash.set(b,0x8000);
    assert.equal((await inspectMigrationState(io,md5,journal)).state,'uncertain');
    await assert.rejects(prepareFlash(args),/已停止安装/);
  }
  assert.deepEqual(writes,[]);
});

test('谷仓首次安装：初始化、写资源、写表断线后只用相同包续刷，首启确认后结束',async()=>{
  const {prepareFlash}=await import('../public/flash-core/migration.mjs');
  const {inspectMigrationState}=await import('../public/flash-core/migration-state.mjs');
  for (const stop of [0x620000,0x710000,0x8000]) {
    const {flash,writes,args,tableImage}=firstInstallBoard();
    const {journal,io}=args;
    const prompts=[];
    args.confirmInstall=async options=>{prompts.push(options.resuming);return true;};
    const write=io.write;
    io.write=async(at,data)=>{
      if (at!==stop) return write(at,data);
      if (at===0x8000) flash.fill(255,at,at+4096);
      await write(at,data.subarray(0,at===0x710000 ? 0x830000 : 19));
      throw Error('模拟断线');
    };
    async function install() {
      const plan=await prepareFlash(args);
      for (const image of plan.images) {
        await plan.beforeImage(image);
        await io.write(image.address,image.data);
        await plan.afterImage(image);
      }
      await plan.finish();
      return plan;
    }
    await assert.rejects(install(),/模拟断线/);
    assert.equal((await inspectMigrationState(io,md5,journal)).firstInstall,true);
    io.write=write;
    writes.length=0;
    await assert.rejects(prepareFlash({...args,packageId:'another'}),/同一个固件包/);
    assert.deepEqual(writes,[]);
    const plan=await install();
    assert.deepEqual(prompts,stop===0x620000 ? [false,true] : [false]);
    assert.equal(writes.at(-1),0x8000);
    assert.ok(flash.subarray(0x8000,0x8c00).equals(tableImage.data));
    assert.ok(flash.subarray(0x620000,0x710000).every(b=>b===255));
    assert.ok(flash.subarray(0x1ff0000).every(b=>b===255));
    assert.equal(journal.step,'table-verified');
    await plan.confirmBoot();
    assert.equal(journal.file,undefined);
  }
});
