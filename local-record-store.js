// Local record persistence and recovery; no cloud requests or application startup.
class PTLocalRecordStore {
  // Retain failed device writes independently of the UI or backup scheduler.
  // A later successful transaction must not discard a newer queued edit.
  async deviceSettingsStore(key, value) {
    this._devicePendingWrites ||= new Map();
    this._deviceStorageErrors ||= new Map();
    const writing = value !== undefined;
    if (writing) {
      value = PTDeviceSettings.mergeStored(key, this._devicePendingWrites.get(key), value);
      this._devicePendingWrites.set(key, value);
    }
    try {
      const merge = (saved, incoming) => PTDeviceSettings.mergeStored(key, saved, incoming);
      const result = await this.localDatabaseStore('PT_DEVICE_BACKUPS', 'files', key, value, merge);
      if (writing) {
        const saved = await this.localDatabaseStore('PT_DEVICE_BACKUPS', 'files', key);
        if (!PTDeviceSettings.containsStored(key, saved, value)) throw new Error('기기 설정 저장 검증에 실패했습니다.');
        if (this._devicePendingWrites.get(key) === value) this._devicePendingWrites.delete(key);
        if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
          window.dispatchEvent(new CustomEvent('pt-device-settings-committed',{detail:{key}}));
        }
      }
      this._deviceStorageErrors.delete(key);
      this.notifyDeviceStorageState();
      return result;
    } catch (error) {
      this._deviceStorageErrors.set(key, error);
      this.notifyDeviceStorageState();
      if (writing) this.scheduleDeviceSettingsRetry();
      throw error;
    }
  }

  isTransactionScopedStorageError(error) {
    return ['AbortError', 'QuotaExceededError', 'ConstraintError', 'DataError', 'DataCloneError']
      .includes(error?.name);
  }

  notifyDeviceStorageState() {
    if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
      window.dispatchEvent(new CustomEvent('pt-device-storage-state'));
    }
  }

  scheduleDeviceSettingsRetry() {
    if (this._deviceWriteRetryTimer) return;
    const delay = Math.min(30000, 1000 * 2 ** Math.min(this._deviceWriteRetryCount || 0, 5));
    this._deviceWriteRetryTimer = setTimeout(() => {
      this._deviceWriteRetryTimer = null;
      void this.retryDeviceSettingsWrites();
    }, delay);
  }

  async retryDeviceSettingsWrites() {
    if (this._deviceWriteRetryTask) return this._deviceWriteRetryTask;
    clearTimeout(this._deviceWriteRetryTimer);this._deviceWriteRetryTimer = null;
    this._deviceWriteRetryTask = Promise.allSettled([...this._devicePendingWrites || []].map(([key,value]) =>
      this.deviceSettingsStore(key,value))).finally(() => {
        this._deviceWriteRetryTask = null;
        if (this._devicePendingWrites?.size) {
          this._deviceWriteRetryCount = (this._deviceWriteRetryCount || 0) + 1;
          this.scheduleDeviceSettingsRetry();
        } else this._deviceWriteRetryCount = 0;
      });
    return this._deviceWriteRetryTask;
  }

  requestDeviceStoragePersistence() {
    if (this._deviceStoragePersistence) return this._deviceStoragePersistence;
    this._deviceStoragePersistence = (async () => {
      const storage = typeof navigator !== 'undefined' ? navigator.storage : null;
      if (!storage?.persist) return false;
      return Boolean(await storage.persisted?.() || await storage.persist());
    })().catch(() => false);
    return this._deviceStoragePersistence;
  }

  openLocalDatabase(name, storeName) {
    this._localDatabases ||= new Map();
    if (this._localDatabases.has(name)) return this._localDatabases.get(name);
    const ready = new Promise((resolve, reject) => {
      let settled = false;
      const fail = error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      };
      const timer = setTimeout(() => fail(new Error('기기 저장소 연결 시간이 초과되었습니다. 다시 시도해 주세요.')), 15000);
      let request;
      try { request = indexedDB.open(name, 1); }
      catch (error) { fail(error); return; }
      request.onupgradeneeded = () => {
        if (settled) { request.transaction.abort(); return; }
        request.result.createObjectStore(storeName);
      };
      request.onblocked = () => fail(new Error('다른 창에서 기기 저장소를 사용 중입니다. 다른 창을 닫고 다시 시도해 주세요.'));
      request.onerror = () => fail(request.error || new Error('기기 저장소를 열지 못했습니다.'));
      request.onsuccess = () => {
        const db = request.result;
        if (settled) { db.close(); return; }
        settled = true;
        clearTimeout(timer);
        const release = () => {
          if (this._localDatabases.get(name) === ready) this._localDatabases.delete(name);
        };
        db.onversionchange = () => { release(); db.close(); };
        db.onclose = release;
        resolve(db);
      };
    });
    this._localDatabases.set(name, ready);
    ready.catch(() => {
      if (this._localDatabases.get(name) === ready) this._localDatabases.delete(name);
    });
    return ready;
  }

  async localDatabaseStore(name, storeName, key, value, merge) {
    const ready = this.openLocalDatabase(name, storeName);
    const db = await ready;
    return new Promise((resolve, reject) => {
      let tx, request, settled = false;
      const finish = error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) {
          try { tx?.abort(); } catch (_) {}
          // A single aborted/quota-limited transaction must not close the shared
          // connection under other in-flight device writes (cascade failures).
          if (!this.isTransactionScopedStorageError(error)) {
            if (this._localDatabases.get(name) === ready) this._localDatabases.delete(name);
            db.close();
          }
          reject(error);
        } else resolve(request.result);
      };
      const timer = setTimeout(() => finish(new Error('기기 저장소 응답 시간이 초과되었습니다. 다시 시도해 주세요.')), 15000);
      try {
        const writing = value !== undefined;
        if (writing && name === 'PT_DEVICE_BACKUPS') {
          // Device preferences must reach disk before a successful save is shown.
          try { tx = db.transaction(storeName, 'readwrite', {durability:'strict'}); }
          catch (error) {
            if (error.name !== 'TypeError' && error.name !== 'NotSupportedError') throw error;
            tx = db.transaction(storeName, 'readwrite');
          }
        } else tx = db.transaction(storeName, writing ? 'readwrite' : 'readonly');
        const objectStore = tx.objectStore(storeName);
        if (writing && merge) {
          request = objectStore.get(key);
          request.onsuccess = () => {
            try { request = objectStore.put(merge(request.result,value),key); }
            catch (error) { finish(error); }
          };
        } else request = writing ? objectStore.put(value,key) : objectStore.get(key);
        tx.oncomplete = () => finish();
        tx.onerror = () => finish(tx.error || request.error || new Error('기기 저장소 처리 실패'));
        tx.onabort = () => {
          if (tx.error) { finish(tx.error); return; }
          const aborted = new Error('기기 저장소 처리가 중단되었습니다.');
          aborted.name = 'AbortError';
          finish(aborted);
        };
      } catch (error) { finish(error); }
    });
  }

  restoreLocalState() {
    if (this._localRestoreTask) return this._localRestoreTask;
    const needsRecords = Boolean((this._recordsOnDisk && !this._recordsRestored) || this._recordRestoreError);
    this._recordsRestorePending = needsRecords;
    this.updateLocalRestoreUI(needsRecords ? 'loading' : '');
    this.manualDateDeletionsReady = this.restoreManualDateDeletions();
    const recordsReady = (async () => {
      if (!needsRecords) return;
      if (this._recordRestoreError) {
        this._recordRestoreError = null;
        this.dataStore = this.loadDataStore();
      }
      await this.restoreDiskRecords();
      this._recordsRestored = true;
      this._recordsRestorePending = false;
      // 처방열에만 "한랭"이 있는 버그 행 일회성 정리 (IndexedDB 경로)
      this.cleanupHanraengBugRows();
      this.updateLocalRestoreUI('');
      this.getCurrentRows();
      this.editHistory.clear();
      this.renderTable();
      this.updateSidebarStats();
    })();
    this.syncBaselinesReady = Promise.allSettled([recordsReady, this.restoreSyncBaselines(), this.manualDateDeletionsReady])
      .then(results => {
        const failed = results.find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
      });
    const task = this.syncBaselinesReady.then(() => {
      this.updateLocalRestoreUI('');
    }, () => {
      this.updateLocalRestoreUI(this._recordsRestorePending ? 'records-error' : 'sync-error');
      this.showSaveIndicator('기기 저장소 복원 확인 필요 · 다시 시도해 주세요', true);
    }).finally(() => { if (this._localRestoreTask === task) this._localRestoreTask = null; });
    this._localRestoreTask = task;
    return task;
  }

  updateLocalRestoreUI(state) {
    const panel = document.getElementById?.('localRestoreNotice');
    const locked = Boolean(this._recordsRestorePending);
    const sections = document.querySelectorAll?.('.excel-ribbon, .formula-bar, .excel-workspace') || [];
    for (const section of sections) section.inert = locked;
    const app = document.querySelector?.('.excel-app');
    if (app) {
      app.inert = panel && app.contains?.(panel) ? false : locked;
    }
    if (!panel) return;
    const isError = state === 'records-error' || state === 'sync-error';
    panel.hidden = !state;
    panel.classList?.toggle?.('is-error', isError);
    const fullMessage = state === 'loading'
      ? '이 기기에 저장된 기록을 불러오는 중입니다.'
      : state === 'records-error'
        ? '저장된 기록을 아직 불러오지 못했습니다. 기존 기록을 보존하고 있습니다. 다시 시도해 주세요.'
        : state === 'sync-error'
          ? '기록은 열렸지만 동기화 준비를 완료하지 못했습니다. 다시 시도해 주세요.'
          : '';
    const compactMessage = state === 'loading'
      ? '기록 불러오는 중'
      : state === 'records-error'
        ? '기록 복원 실패'
        : state === 'sync-error'
          ? '동기화 확인 필요'
          : '';
    panel.title = fullMessage;
    const message = panel.querySelector?.('[data-restore-message]');
    if (message) message.textContent = compactMessage;
    const retry = panel.querySelector?.('button');
    if (retry) {
      retry.hidden = !isError;
      retry.disabled = state === 'loading';
      retry.onclick = () => void this.restoreLocalState();
    }
  }

  async syncBaselineDisk(value) {
    return this.syncStateDisk('baselines', value);
  }

  async syncStateDisk(key, value) {
    return this.localDatabaseStore('PT_SYNC_STATE', 'state', key, value);
  }

  async restoreSyncBaselines() {
    if (localStorage.getItem('PT_SYNC_BASELINES') !== '"indexedDB"') return;
    this._baselinesOnDisk = true;
    const saved = await this.syncBaselineDisk();
    if (typeof saved !== 'string') throw new Error('동기화 기준 데이터를 복원하지 못했습니다.');
    this.syncBaselines = new Map(Object.entries(JSON.parse(saved)));
  }

  async restoreDiskRecords() {
    if (this._recordRestoreError) throw this._recordRestoreError;
    if (!this._recordsOnDisk) return;
    const saved = await this.syncStateDisk('records');
    const records = typeof saved === 'string' ? JSON.parse(saved) : null;
    if (!this.isValidRecordStore(records)) throw new Error('로컬 기록을 복원하지 못했습니다.');
    this.dataStore = records;
    this.markRecordStoreDateDirty?.();
  }

  isValidRecordStore(records) {
    return records && typeof records === 'object' && !Array.isArray(records) &&
      Object.values(records).every(rows => Array.isArray(rows) &&
        rows.every(row => row && typeof row === 'object' && !Array.isArray(row)));
  }

  queueLocalSnapshot(key, snapshot, write) {
    this.localSnapshotQueues ||= new Map();
    let queue = this.localSnapshotQueues.get(key);
    if (!queue) { queue = { active: false, waiting: null }; this.localSnapshotQueues.set(key, queue); }
    const pending = new Promise((resolve, reject) => {
      // Replace only work that has not started. Its callers still wait until
      // the newest snapshot has been written and verified, or receive its error.
      const waiters = queue.waiting?.waiters || [];
      waiters.push({ resolve, reject });
      queue.waiting = { snapshot, write, waiters };
    });
    const drain = async () => {
      if (queue.active) return;
      queue.active = true;
      try {
        while (queue.waiting) {
          const job = queue.waiting;
          queue.waiting = null;
          try {
            await job.write(job.snapshot);
            for (const waiter of job.waiters) waiter.resolve();
          } catch (error) {
            for (const waiter of job.waiters) waiter.reject(error);
          }
        }
      } finally { queue.active = false; }
    };
    void drain();
    pending.catch(() => {});
    return pending;
  }

  markRecordStoreDateDirty(date = null) {
    if (date) {
      this._dirtyRecordDates ||= new Set();
      this._dirtyRecordDates.add(date);
    } else {
      this._recordStoreJsonCache = null;
      this._dirtyRecordDates?.clear?.();
    }
  }

  serializeRecordStore(records = this.dataStore) {
    if (!records || typeof records !== 'object' || records !== this.dataStore) {
      return JSON.stringify(records);
    }
    const keys = Object.keys(records);
    if (keys.length <= 5) {
      return JSON.stringify(records);
    }
    let cache = this._recordStoreJsonCache;
    if (!cache || cache.store !== records) {
      cache = { store: records, byDate: new Map() };
      this._recordStoreJsonCache = cache;
    }
    const dirty = this._dirtyRecordDates;
    const parts = [];
    for (let i = 0; i < keys.length; i++) {
      const date = keys[i];
      const rows = records[date];
      if (rows === undefined) {
        cache.byDate.delete(date);
        dirty?.delete(date);
        continue;
      }
      const isLive = date === this.currentDate ||
        this.pendingSyncDates?.has(date) ||
        this.activePushes?.has(date) ||
        dirty?.has(date);
      const cached = cache.byDate.get(date);
      const length = Array.isArray(rows) ? rows.length : -1;
      let serialized;
      if (!isLive && cached && cached.rows === rows && cached.length === length) {
        serialized = cached.json;
      } else {
        serialized = JSON.stringify(rows);
        if (serialized === undefined) {
          cache.byDate.delete(date);
          dirty?.delete(date);
          continue;
        }
        cache.byDate.set(date, { rows, length, json: serialized });
        dirty?.delete(date);
      }
      parts.push(JSON.stringify(date) + ':' + serialized);
    }
    if (cache.byDate.size > keys.length) {
      const keySet = new Set(keys);
      for (const cachedDate of cache.byDate.keys()) {
        if (!keySet.has(cachedDate)) cache.byDate.delete(cachedDate);
      }
    }
    return '{' + parts.join(',') + '}';
  }

  persistDataStore(records = this.dataStore) {
    if (this._recordsRestorePending) return Promise.reject(new Error('기록 복원 중에는 저장할 수 없습니다.'));
    if (this._recordRestoreError) return Promise.reject(this._recordRestoreError);
    const snapshot = this.serializeRecordStore(records);
    if (!this.localSnapshotQueues?.get('records')?.active &&
        !this.localSnapshotQueues?.get('records')?.waiting &&
        this._verifiedRecordsSnapshot &&
        this._verifiedRecordsSnapshot.snapshot === snapshot &&
        this._verifiedRecordsSnapshot.onDisk === Boolean(this._recordsOnDisk) &&
        this._verifiedRecordsSnapshot.syncStateDisk === this.syncStateDisk) {
      return Promise.resolve();
    }
    this._recordPersistenceRevision = (this._recordPersistenceRevision || 0) + 1;
    const isQuota = error => error.name === 'QuotaExceededError' || error.code === 22 || error.code === 1014;
    // Large synchronous localStorage writes block typing and pointer events.
    // Use the existing verified IndexedDB path before reaching the quota limit.
    if (!this._recordsOnDisk && !this._recordWrite && snapshot.length <= 256 * 1024) {
      try {
        localStorage.setItem(STORAGE_KEY, snapshot);
        this._verifiedRecordsSnapshot = { snapshot, onDisk: false, syncStateDisk: this.syncStateDisk };
        return Promise.resolve();
      } catch (error) {
        this._verifiedRecordsSnapshot = null;
        if (!isQuota(error)) return Promise.reject(error);
      }
    }
    const save = async snapshot => {
      try {
        await this.syncStateDisk('records', snapshot);
        if (await this.syncStateDisk('records') !== snapshot) throw new Error('로컬 기록 저장 검증에 실패했습니다.');
        localStorage.setItem(STORAGE_KEY, '"indexedDB"');
        this._recordsOnDisk = true;
        this._verifiedRecordsSnapshot = { snapshot, onDisk: true, syncStateDisk: this.syncStateDisk };
      } catch (error) {
        this._verifiedRecordsSnapshot = null;
        throw error;
      }
    };
    const pending = this.queueLocalSnapshot('records', snapshot, save);
    this._recordWrite = pending;
    pending.catch(() => {});
    return pending;
  }

  persistSyncBaselines(baselines = this.syncBaselines) {
    const queue = this.localSnapshotQueues?.get('baselines');
    const verified = this._verifiedBaselinesSnapshot;
    if (!queue?.active && !queue?.waiting && verified &&
        verified.baselines === baselines &&
        verified.onDisk === Boolean(this._baselinesOnDisk) &&
        verified.syncStateDisk === this.syncStateDisk &&
        verified.syncBaselineDisk === this.syncBaselineDisk &&
        Array.isArray(verified.entries) &&
        verified.entries.length === baselines?.size) {
      let unchanged = true;
      for (let i = 0; i < verified.entries.length; i++) {
        const [k, v] = verified.entries[i];
        if (!baselines.has(k) || baselines.get(k) !== v) { unchanged = false; break; }
      }
      if (unchanged) return Promise.resolve();
    }
    const snapshot = JSON.stringify(Object.fromEntries(baselines));
    const entrySnapshot = baselines === this.syncBaselines &&
      typeof baselines?.entries === 'function' &&
      typeof baselines?.has === 'function' &&
      typeof baselines?.get === 'function' &&
      Number.isInteger(baselines?.size)
      ? [...baselines.entries()] : null;
    if (!queue?.active &&
        !queue?.waiting &&
        verified &&
        verified.snapshot === snapshot &&
        verified.onDisk === Boolean(this._baselinesOnDisk) &&
        verified.syncStateDisk === this.syncStateDisk &&
        verified.syncBaselineDisk === this.syncBaselineDisk) {
      return Promise.resolve();
    }
    this._baselinePersistenceRevision = (this._baselinePersistenceRevision || 0) + 1;
    const save = async snapshot => {
      try {
        if (!this._baselinesOnDisk && snapshot.length <= 256 * 1024) {
          try {
            localStorage.setItem('PT_SYNC_BASELINES', snapshot);
            this._verifiedBaselinesSnapshot = {
              snapshot, onDisk: false, syncStateDisk: this.syncStateDisk, syncBaselineDisk: this.syncBaselineDisk,
              baselines: entrySnapshot ? baselines : null, entries: entrySnapshot
            };
            return;
          } catch (error) {
            if (error.name !== 'QuotaExceededError' && error.code !== 22 && error.code !== 1014) throw error;
          }
        }
        await this.syncBaselineDisk(snapshot);
        if (await this.syncBaselineDisk() !== snapshot) throw new Error('동기화 기준 저장 검증에 실패했습니다.');
        // Replace the large cache only after the complete disk snapshot is verified.
        localStorage.setItem('PT_SYNC_BASELINES', '"indexedDB"');
        this._baselinesOnDisk = true;
        this._verifiedBaselinesSnapshot = {
          snapshot, onDisk: true, syncStateDisk: this.syncStateDisk, syncBaselineDisk: this.syncBaselineDisk,
          baselines: entrySnapshot ? baselines : null, entries: entrySnapshot
        };
      } catch (error) {
        this._verifiedBaselinesSnapshot = null;
        throw error;
      }
    };
    const pending = this.queueLocalSnapshot('baselines', snapshot, save);
    this._baselineWrite = pending;
    // Callers still receive the rejection; avoid an unhandled background rejection.
    pending.catch(() => {});
    return pending;
  }

  /**
   * 일회성 마이그레이션: 처방(prescription)열에만 "한랭"이 들어 있고
   * 나머지 모든 필드가 비어 있는 버그 행의 처방 값을 지운 뒤
   * normalizeRowAllocation으로 과잉 빈 행을 제거합니다.
   * @returns {boolean} 데이터가 실제로 변경되었으면 true
   */
  cleanupHanraengBugRows() {
    const CLEANUP_KEY = 'PT_HANRAENG_CLEANUP_V3';
    try { if (localStorage.getItem(CLEANUP_KEY) === '1') return false; } catch (_) {}

    // dataStore와 cloudSearchHistory 모두 확인
    const dates = Object.keys(this.dataStore || {});
    const cloudDates = Object.keys(this.cloudSearchHistory || {});
    if (dates.length === 0 && cloudDates.length === 0) return false;

    const patientKeys = ['gender','chartNo','name','part','extra','memo','specialNote'];
    let totalCleaned = 0;

    const cleanRows = (rows, date = null) => {
      if (!Array.isArray(rows)) return 0;
      let cleaned = 0;
      for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i];
        const prescription = String(row?.prescription ?? '').trim();
        if (!prescription.includes('한랭')) continue;

        // 실제 환자 진료 필드(성함, 차트번호, 부위, 추가사항 등)가 비어 있는지 확인
        const hasPatientContent = patientKeys.some(key => String(row[key] ?? '').trim());
        if (!hasPatientContent) {
          row.prescription = '';
          cleaned++;
        }
      }
      if (cleaned > 0 && date && typeof this.normalizeRowAllocation === 'function') {
        this.normalizeRowAllocation(rows, date, true);
      }
      return cleaned;
    };

    for (const [date, rows] of Object.entries(this.dataStore || {})) {
      totalCleaned += cleanRows(rows, date);
    }
    for (const [, rows] of Object.entries(this.cloudSearchHistory || {})) {
      cleanRows(rows);
    }

    // 데이터를 실제로 처리했으면 플래그 설정 (빈 저장소에서는 설정하지 않음)
    try { localStorage.setItem(CLEANUP_KEY, '1'); } catch (_) {}

    if (totalCleaned > 0) {
      this.markRecordStoreDateDirty?.();
      this.invalidateAutocompleteHistory?.();
      void this.persistDataStore?.().catch(() => {});
    }
    return totalCleaned > 0;
  }
}
