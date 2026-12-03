// 验证实际分区、保存迁移原件，并在旧照片地址被资源覆盖前完成数据搬移。
import * as shared from '../device-backup-core.js';
import * as usb from '../usb-partition-table.js';
import {recognizeLayout, decodeBackup} from './save-core.mjs';
import {openMigrationJournal} from './migration-journal.mjs';
import {isPhotoConfig} from './preflight-extract.mjs';

const core = shared.default || globalThis.DeviceBackupCore;
const usbTable = usb.default || globalThis.UsbPartitionTable;
const TABLE = 0x8000, NVS = 0x9000, NVS_SIZE = 0x6000;
const GAME = 0x620000, GAME_SIZE = 0x20000, PHOTOS = 0x640000, PHOTO_SIZE = 0xd0000;
const RESOURCE = 0x710000, OLD_PHOTOS = 0xf20000;
const V2 = 'waveshare-v2', MB = 1024 * 1024;
const erased = data => data.every(b => b === 255);
const blank = size => new Uint8Array(size).fill(255);
const checksum = body => core.sha256(new TextEncoder().encode(core.canonical(body)));
const noop = async () => {};

function model(layout) {
  if (['new','old','claw'].includes(layout)) return V2;
  if (['sd16','sd32'].includes(layout)) return 'sdgoods';
  return null;
}

function checkImages(images,target) {
  const wide = target === 'sd32';
  const sizes = new Map([[0,TABLE],[TABLE,0x1000],[0xf000,0x2000],[0x20000,0x300000]]);
  const resourceAddress = target === 'new' ? RESOURCE : GAME;
  const resourceSize = {new:0x8e0000,old:0x900000,claw:0x400000,sd16:0x900000,sd32:0x1800000}[target];
  sizes.set(resourceAddress, resourceSize);
  if (model(target) === 'sdgoods') {
    sizes.set(0x320000,0x300000);
    sizes.set(wide ? 0x1fe0000 : 0xfe0000,0x10000);
  }
  for (const {address,data} of images) {
    if (!sizes.has(address) || !(data instanceof Uint8Array) || !data.length || data.length > sizes.get(address)) {
      throw Error('镜像地址、数量或长度与目标分区不符。');
    }
    if (target === 'new' && address === RESOURCE && data.length !== resourceSize) throw Error('Lite 资源镜像长度不完整。');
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

async function makeBackup(chip,table,nvs,photos) {
  const body = {
    format:core.FORMAT,version:2,game:'stickmon',device:V2,chip,createdAt:new Date().toISOString(),
    table:core.toBase64(table),partitions:{nvs:core.toBase64(nvs),photos:core.toBase64(photos)},
  };
  return {...body,sha256:await checksum(body)};
}

async function decodeOriginal(file,chip,md5) {
  if (file.chip?.mac !== chip.mac) throw Error('待完成迁移的原件与当前设备不符。');
  if (file.format === 'stickmon-blank-install') {
    const {sha256,...body} = file;
    if (body.version !== 1 || body.chip.family !== chip.family || body.chip.flashSize !== chip.flashSize ||
        sha256 !== await checksum(body)) throw Error('空白板安装记录校验失败。');
    return {nvs:blank(NVS_SIZE),photos:blank(PHOTO_SIZE)};
  }
  const blob = new Blob([JSON.stringify(file)],{type:'application/octet-stream'});
  const decoded = await decodeBackup(blob,V2,md5);
  if (file.version !== 2 || recognizeLayout(core.fromBase64(file.table,core.TABLE_SIZE),md5) !== 'old') {
    throw Error('迁移原件不是旧版 Lite 布局。');
  }
  const part = label => decoded.data[decoded.areas.findIndex(area=>area.label === label)];
  return {nvs:part('nvs'), photos:part('photos'), blob};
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
    [[NVS,NVS_SIZE],[OLD_PHOTOS,0xc0000],[0x1e20000,0x1c0000]];
}

function targetPrefix(table,target) {
  let i = 0;
  while (i < target.length && table[i] === target[i]) i++;
  // 写入途中最后一个字节可能只清除了部分位，随后的空间仍为擦除态。
  return i < target.length && (table[i] & target[i]) === target[i] && erased(table.subarray(i+1));
}

export async function prepareFlash({io,device,project='stickmon',images,md5,report=()=>{},
    journal=openMigrationJournal(),validateSource,onBackup=noop}) {
  const chip = await io.identity();
  const tableImage = images.find(image => image.address === TABLE);
  const target = recognizeLayout(tableImage?.data,md5);
  const expectedDevice = model(target);
  const isStickMon = project === 'stickmon' && [V2,'sdgoods'].includes(device);
  const v2Chip = chip.family === 'ESP32-S3' && chip.flashSize === 16 * MB;
  const genericPlan = {images,finish:noop,migrated:false};
  if (isStickMon || expectedDevice) {
    if (project !== 'stickmon' || !expectedDevice || expectedDevice !== device || chip.family !== 'ESP32-S3' ||
        chip.flashSize !== (device === V2 ? 16 : 32) * MB) throw Error('设备型号、Flash 容量或目标布局不符。');
    checkImages(images,target);
  } else if (!v2Chip && chip.flashSize !== 32 * MB) {
    return genericPlan;
  }

  if (v2Chip) core.checkIdentity(chip);
  const table = await readVerified(io,TABLE,core.TABLE_SIZE,md5);
  const current = recognizeLayout(table,md5);
  const pending = v2Chip ? await journal.get(chip.mac) : undefined;
  if (pending !== undefined && target !== 'new') throw Error('此设备有待完成的 Lite 迁移，请先重试新版 Lite。');
  if (!expectedDevice && !current) return genericPlan;
  if (!expectedDevice || (current && model(current) !== device)) throw Error('设备现有分区与所选固件不匹配。');
  const freshTable = erased(table);
  if (current && current !== target && !(current === 'old' && target === 'new')) {
    throw Error('固件布局会覆盖或丢失当前存档，已停止刷入。');
  }
  if (current === 'old' && !pending) {
    // 换浏览器后本机没有迁移指针，但新地址的 WL 配置仍可识别唯一幸存的相册。
    const config = await readVerified(io,PHOTOS+PHOTO_SIZE-0x1000,0x1000,md5);
    if (isPhotoConfig(config,PHOTO_SIZE) &&
        await regionDigest(io,PHOTOS,PHOTO_SIZE,md5) !== await regionDigest(io,OLD_PHOTOS,PHOTO_SIZE,md5)) {
      throw Error('检测到已搬移的相册，请回到原浏览器继续迁移，以保留照片与存档。');
    }
  }
  if (!current && !freshTable) {
    if (!pending) throw Error('设备分区未知，需要原机的已验证迁移备份。');
    // 仅恢复断电写坏的表。其他可解析的分区表仍然属于不支持的布局。
    let parsed;
    try { parsed = usbTable.parse(table,16,TABLE,md5); } catch { /* 损坏的表将继续核对相册和 NVS */ }
    if (parsed && !targetPrefix(table,tableImage.data)) throw Error('此设备已有其他分区布局，不能使用待完成备份。');
  }
  if (target !== 'new') {
    if (!current) {
      await requireErased(io,playerRegions(device),md5);
      // 玩家区已核对为空时可先安装分区表。资源写入半途断电后以已知布局续刷。
      const plan = writePlan(images,false);
      plan.images.unshift(tableImage);
      return plan;
    }
    return writePlan(images,false);
  }
  if (current === 'new') {
    const plan = writePlan(images,false);
    if (pending) {
      // 首次启动可能已更新三个存档区。新表已提交后只归档原件，再次刷入保留当前数据。
      const original = await decodeOriginal(pending,chip,md5);
      if (original.blob) await onBackup(original.blob);
      plan.originalBackup = original.blob;
      plan.finish = () => journal.finish(chip.mac,pending.sha256);
    }
    return plan;
  }

  const stage = label => {
    report(label,0);
    return percent => report(label,Math.floor(percent));
  };
  const nvs = await readVerified(io,NVS,NVS_SIZE,md5,stage('校验原机 NVS'));
  let file = pending;
  if (file === undefined) {
    if (current === 'old') {
      const photos = await readVerified(io,OLD_PHOTOS,PHOTO_SIZE,md5,stage('备份旧相册'));
      file = await makeBackup(chip,table,nvs,photos);
    } else {
      if (!erased(nvs)) throw Error('分区表为空但原机 NVS 有数据。');
      await requireErased(io,playerRegions(device),md5);
      const body = {format:'stickmon-blank-install',version:1,chip,createdAt:new Date().toISOString()};
      file = {...body,sha256:await checksum(body)};
    }
    stage('保存本机迁移备份');
    await journal.create(chip.mac,file);
    const stored = await journal.get(chip.mac);
    if (!stored || stored.sha256 !== file.sha256) throw Error('迁移备份回读失败。');
    file = stored;
    if (current === 'old') {
      const {sha256,...body} = file;
      if (await checksum(body) !== sha256) throw Error('迁移原件持久化校验失败。');
      await onBackup(new Blob([JSON.stringify(file)],{type:'application/octet-stream'}));
    }
  }
  let original;
  try {
    original = await decodeOriginal(file,chip,md5);
    if (pending && original.blob) await onBackup(original.blob);
    if (!core.equal(nvs,original.nvs)) throw Error('原机 NVS 与待完成备份不符。');
    if (original.blob) {
      if (typeof validateSource !== 'function') throw Error('缺少固件存档解码器，已停止迁移。');
      await validateSource(original.nvs,original.photos);
    }
  } catch (error) {
    // 仅归档本次刚采集、未开始写入的原件。断电留下的迁移必须保留待完成标记。
    if (!pending && current === 'old') await journal.finish(chip.mac,file.sha256);
    throw error;
  }
  const photoHash = md5(original.photos);
  const relocated = await regionDigest(io,PHOTOS,PHOTO_SIZE,md5) === photoHash;
  if (pending) {
    const oldMatches = await regionDigest(io,OLD_PHOTOS,PHOTO_SIZE,md5) === photoHash;
    if ((!relocated && !oldMatches) || (current !== 'old' && !relocated) ||
        (!original.blob && current === 'old')) throw Error('现有相册与待完成迁移记录不符，原件已保留。');
  }
  async function writeChecked(at,data,label) {
    await io.write(at,data,stage(label));
    if (await regionDigest(io,at,data.length,md5) !== md5(data)) throw Error(label+'后设备摘要不符。');
  }
  if (!relocated) await writeChecked(PHOTOS,original.photos,'搬移并验证相册');
  await writeChecked(GAME,blank(GAME_SIZE),'初始化新 gamesave');
  const plan = writePlan(images,true,true);
  plan.originalBackup = original.blob;
  plan.finish = async () => {
    const committed = await readVerified(io,TABLE,core.TABLE_SIZE,md5);
    if (recognizeLayout(committed,md5) !== 'new') throw Error('新分区表未提交，已保留迁移记录。');
    await journal.finish(chip.mac,file.sha256);
  };
  return plan;
}
