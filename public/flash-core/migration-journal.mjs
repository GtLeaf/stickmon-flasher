// 原始备份按摘要只写一次。MAC 的待完成指针与原件在同一次严格持久化事务中提交。
import * as shared from '../device-backup-core.js';
const core = shared.default || globalThis.DeviceBackupCore;
export function openMigrationJournal(indexedDB = globalThis.indexedDB) {
  const open = () => new Promise((resolve,reject) => {
    if (!indexedDB) { reject(Error('浏览器无法保存迁移备份，请在启用 IndexedDB 的浏览器重试。')); return; }
    const request = indexedDB.open('stickmon-usb-migrations',4);
    request.onupgradeneeded = ({oldVersion}) => {
      if (oldVersion < 1) {
        request.result.createObjectStore('originals');
        request.result.createObjectStore('pending');
      }
      if (oldVersion < 3) request.result.createObjectStore('phases');
      request.result.createObjectStore('targets');
      if (oldVersion < 2) request.transaction.objectStore('originals').createIndex('deviceDate',['chip.mac','format','createdAt','sha256']);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  async function transaction(mode,operation) {
    const db = await open();
    try {
      return await new Promise((resolve,reject) => {
        const tx = db.transaction(['pending','originals','phases','targets'],mode,{durability:'strict'});
        const pending = tx.objectStore('pending'), originals = tx.objectStore('originals');
        let result, reason;
        tx.oncomplete = () => resolve(result);
        tx.onabort = () => reject(reason || tx.error || Error('本机备份事务中断。'));
        operation(pending, originals, value => { result = value; }, error => {
          reason = error;
          tx.abort();
        },tx.objectStore('phases'),tx.objectStore('targets'));
      });
    } finally { db.close(); }
  }

  async function verifiedOriginal(item,mac) {
    if (!item) return undefined;
    const {sha256,...body} = item.file;
    if (item.storedHash === sha256 && body.chip?.mac === mac && body.format === core.FORMAT &&
        body.version === 2 && ['waveshare-v2','sdgoods'].includes(body.device) && body.game === 'stickmon' &&
        sha256 === await core.sha256(new TextEncoder().encode(core.canonical(body)))) return item.file;
  }

  return {
    async latest(mac,sha256) {
      if (sha256 !== undefined) {
        const item = await transaction('readonly',(_pending,originals,set) => {
          const record = originals.get(sha256);
          record.onsuccess = () => { if (record.result) set({file:record.result,storedHash:sha256}); };
        });
        return verifiedOriginal(item,mac);
      }
      const prefix = [mac,core.FORMAT];
      let upper = [...prefix,[]];
      while (true) {
        const item = await transaction('readonly',(_pending,originals,set) => {
          const range = IDBKeyRange.bound(prefix,upper,false,true);
          const cursor = originals.index('deviceDate').openCursor(range,'prev');
          cursor.onsuccess = () => {
            if (cursor.result) set({file:cursor.result.value,key:cursor.result.key,storedHash:cursor.result.primaryKey});
          };
        });
        if (!item) return undefined;
        const verified = await verifiedOriginal(item,mac);
        if (verified) return verified;
        upper = item.key;
      }
    },
    get(mac) {
      if (!indexedDB) return Promise.resolve(undefined);
      return transaction('readonly',(pending,originals,set,fail) => {
        const pointer = pending.get(mac);
        pointer.onsuccess = () => {
          if (pointer.result === undefined) return;
          const record = originals.get(pointer.result);
          record.onsuccess = () => {
            if (!record.result || record.result.sha256 !== pointer.result) {
              fail(Error('待完成迁移的原始备份缺失或损坏。'));
            } else set(record.result);
          };
        };
      });
    },
    phase(mac) {
      if (!indexedDB) return Promise.resolve(undefined);
      return transaction('readonly',(pending,_originals,set,_fail,phases) => {
        const pointer = pending.get(mac);
        pointer.onsuccess = () => {
          if (pointer.result === undefined) return;
          const phase = phases.get(mac);
          phase.onsuccess = () => set(phase.result ?? 'legacy');
        };
      });
    },
    target(mac) {
      return transaction('readonly',(_pending,_originals,set,_fail,_phases,targets) => {
        const request = targets.get(mac);
        request.onsuccess = () => set(request.result);
      });
    },
    bindTarget(mac,sha256,packageId) {
      return transaction('readwrite',(pending,_originals,_set,fail,_phases,targets) => {
        const pointer = pending.get(mac);
        pointer.onsuccess = () => {
          if (pointer.result !== sha256) { fail(Error('迁移记录已变化，请重新连接。')); return; }
          const request = targets.get(mac);
          request.onsuccess = () => {
            if (request.result && request.result !== packageId) {
              fail(Error('请选回上次迁移的同一个固件包。')); return;
            }
            targets.put(packageId,mac);
          };
        };
      });
    },
    mark(mac,sha256,phase) {
      return transaction('readwrite',(pending,_originals,_set,fail,phases) => {
        const pointer = pending.get(mac);
        pointer.onsuccess = () => {
          if (pointer.result !== sha256) { fail(Error('迁移记录已变化，请重新连接。')); return; }
          phases.put(phase,mac);
        };
      });
    },
    async create(mac,backup,phase='backed-up',packageId) {
      // Chromium 可能保留此来源的存储；用户下载的原件也可独立保存。
      try { await globalThis.navigator?.storage?.persist?.(); } catch { /* 以严格事务及回读结果为准 */ }
      return transaction('readwrite',(pending,originals,_set,_fail,phases,targets) => {
        const existing = originals.getKey(backup.sha256);
        existing.onsuccess = () => { if (existing.result === undefined) originals.add(backup,backup.sha256); };
        phases.put(phase,mac);
        if (packageId) targets.add(packageId,mac);
        pending.add(backup.sha256,mac);
      });
    },
    finish(mac,sha256,expectedPhase) {
      return transaction('readwrite',(pending,_originals,_set,fail,phases,targets) => {
        const pointer = pending.get(mac);
        pointer.onsuccess = () => {
          if (pointer.result !== sha256) { fail(Error('待完成迁移已变化，原始备份保留。')); return; }
          const phase = phases.get(mac);
          phase.onsuccess = () => {
            if (expectedPhase !== undefined && expectedPhase !== (phase.result ?? 'legacy')) {
              fail(Error('迁移阶段已变化，请重新连接。')); return;
            }
            targets.delete(mac);
            phases.delete(mac);
            pending.delete(mac); // 保留不可变原件。
          };
        };
      });
    },
  };
}
