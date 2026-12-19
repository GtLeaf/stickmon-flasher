// 验证实际分区、保存迁移原件，并在旧照片地址被资源覆盖前完成数据搬移。
import * as shared from '../device-backup-core.js';
import * as usb from '../usb-partition-table.js';
import {recognizeLayout, decodeBackup, validateChip} from './save-core.mjs';
import {openMigrationJournal} from './migration-journal.mjs';
import {hasRelocationEvidence} from './migration-state.mjs';
import {confirmFirstInstall} from './first-install.mjs';
import {isPhotoConfig} from './preflight-extract.mjs';

const core = shared.default || globalThis.DeviceBackupCore;
const usbTable = usb.default || globalThis.UsbPartitionTable;
const TABLE = 0x8000, NVS = 0x9000, NVS_SIZE = 0x6000;
const GAME = 0x620000, GAME_SIZE = 0x20000, PHOTOS = 0x640000, PHOTO_SIZE = 0xd0000;
const RESOURCE = 0x710000, OLD_PHOTOS = 0xf20000;
const RESOURCE_BLOCK = 256 * 1024;
const V2 = 'waveshare-v2', MB = 1024 * 1024;
const erased = data => data.every(b => b === 255);
const blank = size => new Uint8Array(size).fill(255);
const checksum = body => core.sha256(new TextEncoder().encode(core.canonical(body)));
const noop = async () => {};
const alignedLayout = layout => layout === 'new' || layout === 'sdAligned';
const legacyLayout = (layout,device) => device === V2 ? ['old','claw'].includes(layout) : ['sd16','sd32'].includes(layout);
function legacyPlayerArea(layout) {
  if (layout === 'claw') return {at:0xa30000,size:0x5d0000,label:'brainfs'};
  if (layout === 'sd32') return {at:0x1e20000,size:0x1c0000,label:'userdata'};
  if (layout === 'sd16') return {at:OLD_PHOTOS,size:0xc0000,label:'userdata'};
  return {at:OLD_PHOTOS,size:PHOTO_SIZE,label:'photos'};
}

function model(layout) {
  if (['new','old','claw'].includes(layout)) return V2;
  if (['sd16','sd32','sdAligned'].includes(layout)) return 'sdgoods';
  return null;
}

export function checkImageSizes(images,target) {
  const wide = target === 'sd32';
  const sizes = new Map([[0,TABLE],[TABLE,0x1000],[0xf000,0x2000],[0x20000,0x300000]]);
  const resourceAddress = alignedLayout(target) ? RESOURCE : GAME;
  const resourceSize = {new:0x8e0000,old:0x900000,claw:0x400000,sd16:0x900000,sd32:0x1800000,sdAligned:0x18e0000}[target];
  sizes.set(resourceAddress, resourceSize);
  if (model(target) === 'sdgoods') {
    sizes.set(0x320000,0x300000);
    if (target !== 'sdAligned') sizes.set(wide ? 0x1fe0000 : 0xfe0000,0x10000);
  }
  for (const {address,size} of images) {
    if (!sizes.has(address) || !Number.isSafeInteger(size) || size <= 0 || size > sizes.get(address)) {
      throw Error('镜像地址、数量或长度与目标分区不符。');
    }
    if (alignedLayout(target) && address === RESOURCE && size !== resourceSize) throw Error('Lite 资源镜像长度不完整。');
    sizes.delete(address);
  }
  if (sizes.size) throw Error('缺少目标布局所需的固件镜像。');
}

async function regionDigest(io,at,size,md5) {
  if (io.digest) return io.digest(at,size);
  const bytes = await io.read(at,size);
  if (bytes?.length !== size) throw Error('设备回读长度不符。');
  return md5(bytes);
}

async function readVerified(io,at,size,md5,progress) {
  const data = await io.read(at,size,progress);
  if (!(data instanceof Uint8Array) || data.length !== size ||
      md5(data) !== await regionDigest(io,at,size,md5)) throw Error('设备回读校验失败。');
  return data;
}

function writePlan(images,commitTable,migrated=false) {
  const payloads = images.filter(image=>image.address !== TABLE).sort((a,b)=>a.address-b.address);
  if (commitTable) payloads.push(images.find(image=>image.address === TABLE));
  return {images:payloads,finish:noop,migrated};
}

async function resourceMatches(io,address,bytes,md5) {
  const actual = await io.digest(address,bytes.length);
  if (typeof actual !== 'string' || !/^[0-9a-f]{32}$/i.test(actual)) {
    throw Error('设备返回的资源摘要无效，请重新连接。');
  }
  return actual.toLowerCase() === md5(bytes);
}

async function changedResourceRanges(io,data,md5,report,verifyOnBoot) {
  const ranges = [];
  const label = '正在逐块核对资源包';
  report(label,0);
  for (let start = 0; start < data.length; start += RESOURCE_BLOCK) {
    const end = Math.min(start + RESOURCE_BLOCK,data.length);
    const same = await resourceMatches(io,RESOURCE+start,data.subarray(start,end),md5);
    // 微雪仍做整包核对。谷仓在启动时检查每个文件，刷机时只逐块扫描一遍。
    if (!verifyOnBoot && start === 0 && same) {
      report('正在核对完整资源包');
      if (await resourceMatches(io,RESOURCE,data,md5)) return [];
    }
    if (!same) {
      // 连续变化的块只启动一次压缩写入。
      const previous = ranges.at(-1);
      if (previous?.end === start) previous.end = end;
      else ranges.push({start,end});
    }
    report(label,Math.floor(end*100/data.length));
  }
  if (!verifyOnBoot && !ranges.length) throw Error('整包与分块核对的资源摘要不一致，请重新连接后重试。');
  return ranges;
}

// 仅用于同表普通更新。以实机内容为准，断线重试时也会重新检查上次写到一半的块。
async function planResourceUpdate(plan,io,md5,report,{proven,verifyOnBoot}) {
  const resource = plan.images.find(image=>image.address === RESOURCE);
  const {data} = resource;
  const ranges = proven ? [] : await changedResourceRanges(io,data,md5,report,verifyOnBoot);
  // 全部变化时保留原镜像，esptool 自带整包写后校验。
  const changed = ranges.reduce((sum,{start,end})=>sum+end-start,0);
  if (changed === data.length) return plan;
  plan.images = plan.images.filter(image=>image !== resource);
  if (!changed) {
    report(proven ? '谷仓资源版本一致，跳过闪存扫描和资源写入' : '资源包一致，跳过资源写入');
    return plan;
  }
  report(`仅更新资源包中的 ${changed/1024} KiB，共 ${ranges.length} 段`);
  for (const [i,{start,end}] of ranges.entries()) {
    plan.images.push({...resource,address:RESOURCE+start,data:data.subarray(start,end),
      label:`资源包（${i+1}/${ranges.length}）`});
  }
  // 谷仓已对跳过的块逐一比对，写入段由 esptool 强制校验。启动时固件还会按
  // SHA-256 核对清单、索引和所有文件，通过后才会确认存档。无需再次扫描整片闪存。
  if (verifyOnBoot) return plan;
  // 微雪仍在重启前核对整个分区，包含所有跳过的字节。
  plan.finish = async () => {
    report('正在校验更新后的完整资源包');
    if (!await resourceMatches(io,RESOURCE,data,md5)) throw Error('完整资源包校验失败，请重新连接后重试。');
  };
  return plan;
}

async function makeBackup(device,chip,table,nvs,label,userData) {
  const body = {
    format:core.FORMAT,version:2,game:'stickmon',device,chip,createdAt:new Date().toISOString(),
    table:core.toBase64(table),partitions:{nvs:core.toBase64(nvs),[label]:core.toBase64(userData)},
  };
  return {...body,sha256:await checksum(body)};
}

async function decodeOriginal(file,chip,device,md5) {
  if (file.chip?.mac !== chip.mac) throw Error('待完成迁移的原件与当前设备不符。');
  if (file.format === 'stickmon-blank-install') {
    const {sha256,...body} = file;
    if (body.version !== 1 || !Number.isFinite(Date.parse(body.createdAt)) ||
        body.chip.family !== chip.family || body.chip.flashSize !== chip.flashSize ||
        sha256 !== await checksum(body)) throw Error('空白板安装记录校验失败。');
    const photos = blank(PHOTO_SIZE);
    return {nvs:blank(NVS_SIZE),photos,sourceAt:OLD_PHOTOS,sourceData:photos};
  }
  const blob = new Blob([JSON.stringify(file)],{type:'application/octet-stream'});
  const decoded = await decodeBackup(blob,device,md5);
  const table = core.fromBase64(file.table,core.TABLE_SIZE);
  const layout = recognizeLayout(table,md5);
  if (file.version !== 2 || !legacyLayout(layout,device)) throw Error('迁移原件不符合设备旧布局。');
  const part = label => decoded.data[decoded.areas.findIndex(area=>area.label === label)];
  const {at,label} = legacyPlayerArea(layout);
  const sourceData = part(label);
  let photos = sourceData;
  if (device === 'sdgoods') {
    const {convertSdgoodsPhotos} = await import('./sdgoods-volume.mjs');
    photos = await convertSdgoodsPhotos(sourceData);
  } else if (layout === 'claw') {
    const {convertBrainPhotos} = await import('./sdgoods-volume.mjs');
    photos = await convertBrainPhotos(sourceData);
  }
  const backupOnly = layout === 'claw' && !erased(sourceData);
  return {table,nvs:part('nvs'),sourceAt:at,sourceData,photos,blob,backupOnly};
}

async function requireErased(io,regions,md5) {
  for (const [at,size] of regions) {
    if (await regionDigest(io,at,size,md5) !== md5(blank(size))) {
      throw Error('分区表为空但设备上仍有数据，已停止刷入。');
    }
  }
}

function playerRegions(device) {
  // 旧 Lite 的 photos 在 Claw 的 brainfs 范围内；谷仓的两种 userdata 均要核对。
  return device === V2 ? [[NVS,NVS_SIZE],[GAME,GAME_SIZE+PHOTO_SIZE],[0xa30000,0x5d0000]] :
    [[NVS,NVS_SIZE],[GAME,GAME_SIZE+PHOTO_SIZE],[OLD_PHOTOS,0xc0000],[0x1e20000,0x1c0000]];
}

function targetPrefix(table,target) {
  let i = 0;
  while (i < target.length && table[i] === target[i]) i++;
  // 写入途中最后一个字节可能只清除了部分位，随后的空间仍为擦除态。
  return i < target.length && (table[i] & target[i]) === target[i] && erased(table.subarray(i+1));
}

const phases = ['backed-up','copying-photos','photos-verified','initializing-game','game-initialized',
  'writing-firmware','firmware-verified','writing-table','table-verified'];

async function matches(io,address,data,md5) {
  return await regionDigest(io,address,data.length,md5) === md5(data);
}

async function imagesMatch(io,images,md5) {
  for (const {address,data} of images) {
    if (!await matches(io,address,data,md5)) return false;
  }
  return true;
}

// 多次重试时，先前写好的资源可能被下一次断电再次局部擦除。每个受影响扇区只能
// 留下镜像前缀、正在编程的一个字节及全 FF 的余部；整段仍需有已写好的资源作证。
async function resourcePrefixMatches(io,prefix,earlierImages,md5) {
  if (await matches(io,RESOURCE,prefix,md5)) return true;
  if (!await imagesMatch(io,earlierImages,md5)) return false;
  let evidence = false;
  const chunkSize = 0x40000;
  const empty = blank(chunkSize);
  for (let pos = 0; pos < prefix.length; pos += chunkSize) {
    const chunk = prefix.subarray(pos,pos+chunkSize);
    const hash = await regionDigest(io,RESOURCE+pos,chunk.length,md5);
    if (hash === md5(chunk)) {
      evidence ||= !erased(chunk);
      continue;
    }
    if (hash === md5(empty.subarray(0,chunk.length))) continue;
    const bytes = await readVerified(io,RESOURCE+pos,chunk.length,md5);
    for (let offset = 0; offset < bytes.length; offset += 4096) {
      const sector = bytes.subarray(offset,offset+4096);
      const target = chunk.subarray(offset,offset+4096);
      if (core.equal(sector,target)) evidence ||= !erased(sector);
      else if (!targetPrefix(sector,target)) return false;
    }
  }
  return evidence;
}

// 即使新地址的副本正确，旧地址的变化也必须能用同一次资源写入解释。
async function interruptedResource(io,image,oldAt,photos,earlierImages,md5) {
  const start = oldAt - RESOURCE;
  if (!await resourcePrefixMatches(io,image.subarray(0,start),earlierImages,md5)) return false;
  const tail = image.subarray(start,start+photos.length);
  if (await matches(io,oldAt,tail,md5)) return true;
  const actual = await readVerified(io,oldAt,photos.length,md5);
  let end = actual.length;
  while (end && actual[end-1] === photos[end-1]) end--;
  let i = 0;
  while (i < end && actual[i] === tail[i]) i++;
  if (i === end) return true;
  // 擦除总是按扇区进行。重试时，擦除前沿之后还可能有上次留下的完整资源字节。
  let suffix = end;
  while (suffix > i && actual[suffix-1] === tail[suffix-1]) suffix--;
  const eraseEnd = Math.ceil(suffix / 4096) * 4096;
  if (eraseEnd <= i || (actual[i] & tail[i]) !== tail[i]) return false;
  return erased(actual.subarray(i+1,eraseEnd));
}

async function validatePlayer(original,validateSource) {
  if (!original.blob) return;
  if (typeof validateSource !== 'function') throw Error('缺少固件存档解码器，已停止迁移。');
  await validateSource(original.nvs,original.photos,original.backupOnly);
}

export async function prepareFlash({io,device,project='stickmon',images,md5,report=()=>{},
    journal=openMigrationJournal(),packageId,runningResources,targetResources,validateSource,onBackup=noop,recoveryFile,finishBlankInstall=false,confirmInstall}) {
  const chip = await io.identity();
  const tableImage = images.find(image => image.address === TABLE);
  const target = recognizeLayout(tableImage?.data,md5);
  const expectedDevice = model(target);
  const isStickMon = project === 'stickmon' && [V2,'sdgoods'].includes(device);
  const v2Chip = chip.family === 'ESP32-S3' && chip.flashSize === 16 * MB;
  const genericPlan = {images,finish:noop,migrated:false};
  if (finishBlankInstall && target !== 'sdAligned') throw Error('请为空板选择谷仓对齐布局固件。');
  if (recoveryFile !== undefined && (!alignedLayout(target) || recoveryFile?.format !== core.FORMAT)) {
    throw Error('请使用迁移前下载的原始备份，并选择当前设备的新版固件。');
  }
  if (isStickMon || expectedDevice) {
    if (project !== 'stickmon' || !expectedDevice || expectedDevice !== device || chip.family !== 'ESP32-S3' ||
        chip.flashSize !== (device === V2 ? 16 : 32) * MB) throw Error('设备型号、Flash 容量或目标布局不符。');
    checkImageSizes(images.map(({address,data}) => ({address,size:data instanceof Uint8Array ? data.length : 0})),target);
  } else if (!v2Chip && chip.flashSize !== 32 * MB) {
    return genericPlan;
  }

  const sdChip = chip.family === 'ESP32-S3' && chip.flashSize === 32 * MB;
  if (v2Chip || sdChip) validateChip(chip,v2Chip ? V2 : 'sdgoods');
  const table = await readVerified(io,TABLE,core.TABLE_SIZE,md5);
  const current = recognizeLayout(table,md5);
  const freshTable = erased(table);
  let pending = v2Chip || sdChip ? await journal.get(chip.mac) : undefined;
  if (finishBlankInstall) {
    if (current || pending || recoveryFile ||
        (!freshTable && !targetPrefix(table,tableImage.data))) {
      throw Error('设备状态不符合空板安装提交分区表的条件。');
    }
    report('校验空板存档区域和已写入的完整固件',0);
    await requireErased(io,[[NVS,NVS_SIZE],[GAME,GAME_SIZE+PHOTO_SIZE]],md5);
    // 完整资源摘要同时覆盖两种历史 userdata，任何原机数据差异都会停止操作。
    if (!await imagesMatch(io,images.filter(image=>image.address !== TABLE),md5)) {
      throw Error('设备上的固件与所选版本不完全相符，无法完成空板安装。');
    }
    return {images:[tableImage],migrated:false,async finish() {
      if (!await matches(io,TABLE,tableImage.data,md5)) throw Error('空板分区表提交校验失败。');
    }};
  }
  const continuing = Boolean(pending || recoveryFile);
  let phase = pending && await journal.phase(chip.mac);
  // 只有持久记录还在首次写入之前，才可以释放这次采集，下次总是以实机当前存档为准。
  if (phase === 'backed-up') {
    if (!current && !freshTable && alignedLayout(target) && confirmInstall) {
      throw Error('设备仍有其他布局的迁移备份，请核对原设备后再操作。');
    }
    await journal.finish(chip.mac,pending.sha256,'backed-up');
    pending = phase = undefined;
  }
  const previousTarget = pending && await journal.target?.(chip.mac);
  if (previousTarget && previousTarget !== packageId) throw Error('请选回上次迁移的同一个固件包，再继续迁移。');
  const firstRecord = pending?.format === 'stickmon-blank-install' && Boolean(pending.initialTable);
  if (firstRecord && (!alignedLayout(target) || !packageId || previousTarget !== packageId ||
      recoveryFile || (current && current !== target))) throw Error('请用原设备和上次选择的固件继续首次安装。');
  const initializing = firstRecord && phase === 'initializing-install';
  if (pending && !initializing && phase !== 'legacy' && !phases.includes(phase)) throw Error('本机迁移记录发生变化，请重新连接。');
  if (pending && !alignedLayout(target)) throw Error('此设备有待完成的 Lite 迁移，请先重试对应的迁移固件。');
  if (legacyLayout(current,device) && !pending && !recoveryFile && await hasRelocationEvidence(io,md5,current)) {
    throw Error('发现未完成的分区迁移，请回到原浏览器，或选择原机迁移前备份后继续刷入新版固件。');
  }
  if (!expectedDevice && !current) {
    if (v2Chip || sdChip) {
      if (freshTable) await requireErased(io,playerRegions(v2Chip ? V2 : 'sdgoods'),md5);
      else usbTable.parse(table,v2Chip ? 16 : 32,TABLE,md5);
    }
    return genericPlan;
  }
  if (!expectedDevice || (current && model(current) !== device)) throw Error('设备现有分区与所选固件不匹配。');
  if (current && current !== target && !(legacyLayout(current,device) && alignedLayout(target))) {
    throw Error('固件布局会覆盖或丢失当前存档，已停止刷入。');
  }
  // 首次安装与迁移恢复互斥。只有本次确认过的原表，才可在写固件中断后继续。
  const sameSource = firstRecord && pending.initialTable === await core.sha256(table);
  if (firstRecord && ((!sameSource && !['writing-table','table-verified'].includes(phase)) ||
      (sameSource && !['initializing-install','writing-firmware','firmware-verified','writing-table'].includes(phase)))) {
    throw Error('首次安装记录与设备分区不符，请核对设备。');
  }
  const firstInstall = !current && !freshTable && alignedLayout(target) && !recoveryFile &&
    typeof confirmInstall === 'function' && packageId && (!continuing || initializing);
  const stage = label => {
    report(label,0);
    return percent => report(label,Math.floor(percent));
  };
  if (firstInstall) {
    if (initializing) await decodeOriginal(pending,chip,device,md5);
    await confirmFirstInstall({io,chip,table,md5,confirm:confirmInstall,resuming:initializing,
      read:(at,size,progress)=>readVerified(io,at,size,md5,progress)});
  } else if (initializing || (!current && !freshTable && !sameSource &&
      (!(pending || recoveryFile) || !targetPrefix(table,tableImage.data)))) {
    throw Error('设备分区表不符合目标写入前缀，需要核对原机迁移状态。');
  }
  if (!alignedLayout(target)) {
    if (!current) {
      await requireErased(io,playerRegions(device),md5);
      const plan = writePlan(images,false);
      plan.images.unshift(tableImage);
      return plan;
    }
    return writePlan(images,false);
  }

  // 即使本机有记录，也先独立校验用户选择的文件，不能只比较其中自报的摘要。
  const imported = recoveryFile && await decodeOriginal(recoveryFile,chip,device,md5);
  if (imported) {
    await validatePlayer(imported,validateSource);
    if (pending && pending.sha256 !== recoveryFile.sha256) throw Error('所选文件与本机待完成迁移原件不一致。');
  }
  if (current === target) {
    if (imported && !pending) throw Error('设备已使用新版分区表，请移除迁移原件，直接更新以保留当前存档。');
    const plan = writePlan(images,false);
    // 只有同一布局的正常更新可跳过资源。迁移、恢复和空板继续走完整写入计划。
    if (!continuing && io.digest &&
        table.every((byte,i)=>byte === (tableImage.data[i] ?? 255))) {
      const proven = target === 'sdAligned' && targetResources && runningResources?.mac === chip.mac &&
        runningResources.manifest === targetResources.manifest && runningResources.index === targetResources.index;
      return planResourceUpdate(plan,io,md5,report,{proven,verifyOnBoot:target === 'sdAligned'});
    }
    if (pending) {
      // 首启后 otadata 可能已经更新；用不可变的引导、应用、资源确认旧记录的目标。
      if (!previousTarget && packageId && !await imagesMatch(io,images.filter(image => image.address !== TABLE && image.address !== 0xf000),md5)) {
        throw Error('所选固件与上次已写入的镜像不符，请选回上次迁移的固件包。');
      }
      const original = imported || await decodeOriginal(pending,chip,device,md5);
      if (original.blob) await onBackup(original.blob);
      if (packageId && !previousTarget) await journal.bindTarget(chip.mac,pending.sha256,packageId);
      plan.originalBackup = original.blob;
      const complete = () => journal.finish(chip.mac,pending.sha256);
      if (device === 'sdgoods') plan.confirmBoot = complete;
      else plan.finish = complete;
    }
    return plan; // 新表提交后玩家可能已开机游玩，三个玩家区都必须原样保留。
  }

  // 覆盖安装在初始化后回读新 NVS，原有数据只在用户选择整机备份时读取。
  let nvs = firstInstall ? undefined : await readVerified(io,NVS,NVS_SIZE,md5,stage('校验原机 NVS'));
  let file = pending || recoveryFile;
  const collected = !file;
  if (collected) {
    if (legacyLayout(current,device)) {
      const {at,size,label} = legacyPlayerArea(current);
      const progress = stage(label === 'brainfs' ? '备份旧用户区' : '备份旧相册');
      // 未启用助手的老机常有整块空白 brainfs。设备摘要匹配才可省下约 6 MB 的串口读取。
      const empty = label === 'brainfs' && io.digest ? blank(size) : null;
      const userData = empty && await matches(io,at,empty,md5) ? empty : await readVerified(io,at,size,md5,progress);
      progress(100);
      file = await makeBackup(device,chip,table,nvs,label,userData);
    } else {
      if (!firstInstall) {
        if (alignedLayout(target) && confirmInstall) {
          const empty = blank(MB);
          for (let at=0;at<chip.flashSize;at+=MB) {
            report('正在确认空白设备',Math.floor(at*100/chip.flashSize));
            if (!await matches(io,at,empty,md5)) throw Error('设备缺少分区表但仍有数据，已停止安装。');
          }
        } else await requireErased(io,playerRegions(device),md5);
      }
      const body = {format:'stickmon-blank-install',version:1,chip,createdAt:new Date().toISOString()};
      if (firstInstall) body.initialTable = await core.sha256(table);
      file = {...body,sha256:await checksum(body)};
    }
  }
  async function persist(initialPhase) {
    stage('保存本机迁移备份');
    await journal.create(chip.mac,file,initialPhase,packageId);
    const stored = await journal.get(chip.mac);
    if (!stored || stored.sha256 !== file.sha256) throw Error('迁移备份回读失败。');
    const {sha256,...body} = stored;
    if (sha256 !== await checksum(body)) throw Error('迁移原件持久化校验失败。');
    phase = initialPhase;
    return stored;
  }
  if (collected) {
    file = await persist(firstInstall ? 'initializing-install' : 'backed-up');
    // 只要读回的原始字节校验正确，即便后面的 NVS / 存档解码失败，也可供玩家下载。
    if (file.format === core.FORMAT) await onBackup(new Blob([JSON.stringify(file)],{type:'application/octet-stream'}));
  }
  let original;
  try {
    original = imported || await decodeOriginal(file,chip,device,md5);
    if (!collected && original.blob) await onBackup(original.blob);
    if (!imported) await validatePlayer(original,validateSource);
  } catch (error) {
    if (collected) await journal.finish(chip.mac,file.sha256,phase);
    throw error;
  }
  if (firstInstall) {
    if (await journal.target(chip.mac) !== packageId || await journal.phase(chip.mac) !== 'initializing-install') {
      throw Error('首次安装记录校验失败。');
    }
    // 只初始化目标布局需要的区域。旧相册地址归入资源包，先置空以复用空板续刷校验。
    // 保留原表直到固件全部写完，旧备用应用的首扇区失效后无法被误启动。
    for (const [at,size] of [[NVS,NVS_SIZE],[0x11000,4096],[GAME,GAME_SIZE+PHOTO_SIZE],
        [OLD_PHOTOS,PHOTO_SIZE],[chip.flashSize-0x10000,0x10000],[0x320000,4096]]) {
      const empty = blank(size);
      if (!await matches(io,at,empty,md5)) await writeChecked(at,empty,'初始化设备存储');
    }
    nvs = await readVerified(io,NVS,NVS_SIZE,md5);
    await journal.mark(chip.mac,file.sha256,'writing-firmware');
    phase = 'writing-firmware';
  }
  if (!core.equal(nvs,original.nvs) || (legacyLayout(current,device) && (!original.table || !core.equal(table,original.table)))) {
    throw Error('原机 NVS 或分区表与迁移备份不符。');
  }
  const reached = name => phases.indexOf(phase) >= phases.indexOf(name);
  const resource = images.find(image=>image.address === RESOURCE);
  const firmware = images.filter(image=>image.address !== TABLE);
  const relocated = await matches(io,PHOTOS,original.photos,md5);
  const gameBlank = blank(GAME_SIZE);
  const gameReady = await matches(io,GAME,gameBlank,md5);
  let resumeAt = 'copying-photos';
  let firmwareReady = false;
  if (!collected) {
    const overlap = RESOURCE + resource.data.length - original.sourceAt;
    const covered = original.sourceData.subarray(0,overlap);
    const remainder = original.sourceData.subarray(overlap);
    if (remainder.length && !await matches(io,original.sourceAt+overlap,remainder,md5)) {
      throw Error('旧用户区尾部与原始备份不符，已停止写入。');
    }
    const oldMatches = await matches(io,original.sourceAt,covered,md5);
    const mayHaveWrittenFirmware = imported && !pending || phase === 'legacy' || reached('writing-firmware');
    if (!oldMatches && (!mayHaveWrittenFirmware || !relocated || !gameReady ||
        (reached('firmware-verified') && !await matches(io,original.sourceAt,resource.data.subarray(original.sourceAt-RESOURCE,original.sourceAt-RESOURCE+covered.length),md5)) ||
        !await interruptedResource(io,resource.data,original.sourceAt,covered,firmware.filter(image=>image !== resource),md5))) {
      throw Error('旧相册与备份或已选资源镜像不符，已停止写入并保留现场。');
    }
    if ((!relocated && (reached('photos-verified') || !oldMatches)) || (!gameReady && reached('game-initialized'))) {
      throw Error('已校验的相册或 gamesave 发生变化，已停止写入并保留现场。');
    }
    if (!original.blob && (!relocated || !gameReady)) throw Error('空板安装记录与当前玩家区不符。');
    if (!relocated && (!pending || phase === 'legacy')) {
      const lastSector = await readVerified(io,PHOTOS+PHOTO_SIZE-4096,4096,md5);
      // gamesave 的首次擦除一定在相册完整回读之后。即使相册没有可识别的 WL
      // 头，此时新地址与原件不一致，也不能按“照片还未搬完”重写它。
      if (gameReady || erased(await readVerified(io,GAME,4096,md5)) || isPhotoConfig(lastSector,PHOTO_SIZE)) {
        throw Error('新相册与原件不符，无法确认搬移进度，已保留设备原状。');
      }
    }
    if (!oldMatches) resumeAt = 'writing-firmware';
    // 从有旧表的设备采集的原件，必须在所有镜像完整写入后才可能出现空表或残表。
    if (!current && (original.table || (!freshTable && !sameSource) || reached('writing-table'))) {
      if (!relocated || !gameReady || !mayHaveWrittenFirmware ||
          (pending && phase !== 'legacy' && !reached('writing-table'))) {
        throw Error('设备状态与分区表提交阶段不符。');
      }
      firmwareReady = await imagesMatch(io,firmware,md5);
      if (!firmwareReady) throw Error('设备固件与分区表提交前的镜像不符。');
      resumeAt = 'writing-table';
    } else if (reached('firmware-verified')) {
      // 提交表前退出时，先确认所有已刷镜像，避免不必要地再次擦除已覆盖的旧相册。
      firmwareReady = await imagesMatch(io,firmware,md5);
    }
    if (!pending) await persist(resumeAt);
    else if (packageId && !previousTarget) await journal.bindTarget(chip.mac,file.sha256,packageId);
    if (phase === 'legacy') {
      // 旧记录没有阶段；先记下物理证据揭示的最高阶段，再进行下一次写入。
      await journal.mark(chip.mac,file.sha256,resumeAt);
      phase = resumeAt;
    }
  }

  async function advance(next) {
    if (reached(next)) return;
    await journal.mark(chip.mac,file.sha256,next);
    phase = next;
  }
  async function writeChecked(at,data,label) {
    await io.write(at,data,stage(label));
    if (!await matches(io,at,data,md5)) throw Error(label+'后设备摘要不符。');
  }
  if (!relocated) {
    await advance('copying-photos');
    await writeChecked(PHOTOS,original.photos,'搬移并验证相册');
  }
  // 已存在相同副本时，第一次真实写入之前仍保持 backed-up，可安全重新采集。
  if (phase !== 'backed-up') await advance('photos-verified');
  if (!gameReady) {
    await advance('initializing-game');
    await writeChecked(GAME,gameBlank,'初始化新 gamesave');
  }
  if (phase !== 'backed-up') await advance('game-initialized');
  const plan = writePlan(images,true,Boolean(original.blob));
  if (firmwareReady) plan.images = [tableImage];
  plan.originalBackup = original.blob;
  plan.beforeImage = async image => {
    if (image.address !== TABLE && reached('firmware-verified')) {
      // 旧表仍在，但某些镜像需要重写。下一次断电可能再次留下不完整资源。
      await journal.mark(chip.mac,file.sha256,'writing-firmware');
      phase = 'writing-firmware';
    } else await advance(image.address === TABLE ? 'writing-table' : 'writing-firmware');
  };
  plan.afterImage = async image => {
    if (image.address === TABLE) await advance('table-verified');
    if (image.address === RESOURCE) await advance('firmware-verified');
  };
  plan.finish = async () => {
    const committed = await readVerified(io,TABLE,core.TABLE_SIZE,md5);
    if (!core.equal(committed.subarray(0,tableImage.data.length),tableImage.data) ||
        recognizeLayout(committed,md5) !== target) throw Error('新分区表未提交，已保留迁移记录。');
    if (device !== 'sdgoods') await journal.finish(chip.mac,file.sha256);
  };
  // 新固件首次启动还要把旧扩容文件写入 gamesave。掉线时保留本次原件供重连。
  if (device === 'sdgoods') plan.confirmBoot = () => journal.finish(chip.mac,file.sha256);
  return plan;
}
