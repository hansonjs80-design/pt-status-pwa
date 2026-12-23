const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

test('chart text redirects to the name while preserving numeric identifiers and compound entries', () => {
  const {app}=createApp();
  for (const number of ['', '123', '00123']) assert.equal(app.getChartNameRedirect(number), null);
  for (const [text, previous, chartNo, name] of [
    ['가상환자', '', '', '가상환자'], ['가상환자', '00123', '00123', '가상환자'],
    ['123가상환자', '', '123', '가상환자'], ['00123/가상환자(3)', '', '00123', '가상환자'],
    ['Alice', '', '', 'Alice'], ['ㄱ', '', '', 'ㄱ'],
  ]) assert.deepEqual(JSON.parse(JSON.stringify(app.getChartNameRedirect(text, previous))), {chartNo,name});
});

function createApp(dataStore = {}, presets = {}) {
  const storage = new Map();
  const context = vm.createContext({
    window: { addEventListener() {} },
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
  });
  vm.runInContext(require('./helpers/load-app-source.cjs') +
    '\nglobalThis.App = PTApp; globalThis.setPresets = v => COLUMN_PRESETS = v; globalThis.getPresets = () => COLUMN_PRESETS;', context);
  context.setPresets(presets);
  const app = Object.create(context.App.prototype);
  Object.assign(app, { dataStore, cloudSearchHistory: {}, currentDate: '2026-10-04', syncBaselines: new Map(), pendingSyncDates: new Set(), editHistory: new Map() });
  const queued = [];
  app.scheduleSupabaseSync = date => queued.push(date);
  return { app, storage, context, queued };
}

test('history edits include the selected date and all earlier dates, leaving future records untouched', async () => {
  const {app,context,queued}=createApp({
    '2024-01-01':[{part:'Lt. sh'}], '2026-10-04':[{part:'Lt. sh'}], '2026-10-05':[{part:'Lt. sh'}],
  },{part:['Lt. sh'],'__query:part:lt':['Lt. sh'],'__query:part:l':['Lt. sh','別'], '__hidden:part:l':['Lt. sh']});
  assert.equal(await app.renameAutocompleteValue('part','Lt. sh','Lt. Shoulder',null,null,600),2);
  assert.equal(app.dataStore['2024-01-01'][0].part,'Lt. Shoulder');
  assert.equal(app.dataStore['2026-10-04'][0].part,'Lt. Shoulder');
  assert.equal(app.dataStore['2026-10-05'][0].part,'Lt. sh');
  assert.equal(queued.includes('2026-10-05'),false);
  assert.deepEqual(Array.from(context.getPresets()['__query:part:l']),['Lt. Shoulder','別']);
  assert.deepEqual(Array.from(context.getPresets()['__hidden:part:l']),['Lt. Shoulder']);
});

test('Enter activates editing in all six selected text columns with or without content', () => {
  for(const colKey of ['no','chartNo','name','part','memo','specialNote']) for(const value of ['', '기존 내용']) {
    const {app}=createApp({'2026-10-04':[{[colKey]:value}]});
    app.activeCell={rowIdx:0,colKey};
    const cell={};let edits=0,prevented=0,stopped=0;
    app.elTableBody={querySelector(selector){assert.equal(selector,`[data-row="0"][data-col="${colKey}"]`);return cell;}};
    app.startInlineEdit=(row,key,target)=>{assert.equal(row,0);assert.equal(key,colKey);assert.equal(target,cell);edits++;};
    const event={key:'Enter',preventDefault(){prevented++;},stopPropagation(){stopped++;}};
    assert.equal(app.handleSelectedTextCellEnter(event),true);
    assert.equal(edits,1);assert.equal(prevented,1);assert.equal(stopped,1);
    assert.equal(app.getCurrentRows()[0][colKey],value);
    for(const modifier of ['ctrlKey','metaKey','altKey','shiftKey'])assert.equal(app.handleSelectedTextCellEnter({...event,[modifier]:true}),false);
    for(const picker of ['gender','prescription','extra','writer']) {
      app.activeCell.colKey=picker;assert.equal(app.handleSelectedTextCellEnter(event),false);
    }
    assert.equal(edits,1);
  }
});

test('renaming backs up local and cloud-only dates before updating exact same-column cells and presets', async () => {
  const { app, storage, context, queued } = createApp({
    '2026-10-04': [{ memo: '충 완', specialNote: '충 완', _richText: { memo: [{ text: '충 완' }] } }, { memo: '충 완 대기' }],
    '2026-10-03': [{ memo: ' 충 완 ' }],
  }, { memo: ['충 완', '충 완료', '다른 문구'] });
  app.cloudSearchHistory = { '2025-01-01': [{ memo: '충 완', name: '가상환자' }] };
  const before = JSON.stringify(app.dataStore);
  app.scheduleSupabaseSync = date => {
    const key = [...storage.keys()].find(key => key.startsWith('PT_TEXT_EDIT_BACKUP_'));
    assert.ok(key, 'verified backup must precede every queued cloud write');
    assert.equal(JSON.stringify(JSON.parse(storage.get(key)).dataStore), before);
    queued.push(date);
  };
  assert.equal(await app.renameAutocompleteValue('memo', '충 완', '충 완료'), 3);
  assert.equal(app.dataStore['2026-10-04'][0].memo, '충 완료');
  assert.equal(app.dataStore['2026-10-04'][0].specialNote, '충 완');
  assert.equal(app.dataStore['2026-10-04'][1].memo, '충 완 대기');
  assert.equal(app.dataStore['2026-10-04'][0]._richText.memo, undefined);
  assert.equal(app.dataStore['2025-01-01'][0].memo, '충 완료');
  assert.equal(app.syncBaselines.get('2025-01-01')[0].memo, '충 완');
  assert.equal(JSON.parse(storage.get('PT_PENDING_DATES')).length, 3);
  assert.equal(queued.length, 3);
  assert.deepEqual(Array.from(context.getPresets().memo), ['충 완료', '다른 문구']);
});

test('cloud read failure or unverified backup prevents all edits and synchronization', async () => {
  for (const failure of ['cloud', 'backup']) {
    const { app, context, queued } = createApp({ '2026-10-04': [{ memo: '원래 문구' }] });
    if (failure === 'cloud') {
      app.supabaseClient = {};
      app.loadSearchHistory = async force => { assert.equal(force, true); return false; };
    } else context.localStorage.getItem = () => null;
    await assert.rejects(app.renameAutocompleteValue('memo', '원래 문구', '수정 문구'));
    assert.equal(app.dataStore['2026-10-04'][0].memo, '원래 문구');
    assert.equal(queued.length, 0);
  }
});

test('color-only history edits back up originals before applying to exact same-column values across dates', async () => {
  const { app, storage, context, queued } = createApp({
    '2026-10-04': [{ memo: '충 완', specialNote: '충 완', _textColors: { memo: '#000000', specialNote: '#00ff00' } }, { memo: '충 완 대기' }],
  }, { memo: ['충 완'] });
  app.cloudSearchHistory = { '2025-09-09': [{ memo: '충 완' }] };
  app.columnFormatting = { memo: { color: { value: '#0000ff', revision: 'column' } } };
  const original = JSON.stringify(app.dataStore), defaults = JSON.stringify(app.columnFormatting);
  app.scheduleSupabaseSync = date => {
    const key = [...storage.keys()].find(key => key.startsWith('PT_TEXT_EDIT_BACKUP_'));
    assert.equal(JSON.stringify(JSON.parse(storage.get(key)).dataStore), original);
    queued.push(date);
  };
  assert.equal(await app.renameAutocompleteValue('memo', '충 완', '충 완', '#ff0000'), 2);
  assert.equal(app.getCellFormatting(app.dataStore['2026-10-04'][0], 'memo', 'color'), '#ff0000');
  assert.equal(app.dataStore['2026-10-04'][0]._textColors.specialNote, '#00ff00');
  assert.equal(app.dataStore['2026-10-04'][1]._textColors, undefined);
  assert.equal(app.dataStore['2025-09-09'][0]._textColors.memo, '#ff0000');
  assert.equal(app.getAutocompleteValueColor('memo', '충 완'), '#ff0000');
  assert.deepEqual(Array.from(context.getPresets().memo), ['충 완']);
  assert.equal(JSON.stringify(app.columnFormatting), defaults);
  assert.equal(queued.length, 2);
});

test('failed color-edit backup leaves records and preset colors untouched', async () => {
  const { app, context, queued } = createApp({ '2026-10-04': [{ memo: '기록', _textColors: { memo: '#ff0000' } }] }, { memo: ['기록'] });
  const records = JSON.stringify(app.dataStore), presets = JSON.stringify(context.getPresets());
  app.persistTextEditBackup = async () => { throw new Error('backup failure'); };
  await assert.rejects(app.renameAutocompleteValue('memo', '기록', '기록', '#0000ff'));
  assert.equal(JSON.stringify(app.dataStore), records);
  assert.equal(JSON.stringify(context.getPresets()), presets);
  assert.equal(queued.length, 0);
});

test('history edits carry per-character colors and leave other columns and backups intact', async () => {
  const { app, storage } = createApp({ '2026-10-04': [{memo:'충 완',specialNote:'충 완',_textColors:{memo:'#000000'}}] }, {memo:['충 완']});
  app.cloudSearchHistory = { '2025-09-09': [{memo:'충 완'}] };
  const richText = {text:'충 완료',colors:['#ff0000',null,'#0000ff','#00ff00']};
  assert.equal(await app.renameAutocompleteValue('memo','충 완','충 완료','#000000',richText),2);
  for (const date of ['2026-10-04','2025-09-09']) assert.deepEqual(Array.from(app.dataStore[date][0]._richText.memo.colors), richText.colors);
  assert.equal(app.dataStore['2026-10-04'][0]._richText.specialNote,undefined);
  const key=[...storage.keys()].find(key=>key.startsWith('PT_TEXT_EDIT_BACKUP_'));
  assert.equal(JSON.parse(storage.get(key)).dataStore['2026-10-04'][0].memo,'충 완');
  const formatting=app.getAutocompleteValueFormatting('memo','충 완료');
  assert.deepEqual(Array.from(formatting.richText.colors),richText.colors);
});

test('bulk rename refreshes cloud history and preserves all pending merge baselines', async () => {
  const { app } = createApp();
  app.supabaseClient = {};
  app.loadSearchHistory = async force => {
    assert.equal(force, true);
    app.cloudSearchHistory = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`2026-09-${String(i + 1).padStart(2, '0')}`, [{ memo: '문구' }]]));
    return true;
  };
  assert.equal(await app.renameAutocompleteValue('memo', '문구', '수정'), 20);
  // Exercise the actual offline scheduler to verify more than 14 pending baselines survive.
  app.supabaseClient = null;
  for (const date of app.pendingSyncDates) Object.getPrototypeOf(app).scheduleSupabaseSync.call(app, date);
  assert.equal(app.syncBaselines.size, 20);
});

test('case-only part rename reads all dates in small pages, retries a failed page and backs up first', async () => {
  const { app, storage, queued } = createApp({
    '2026-10-04': [{ part: 'Rt. knee', memo: 'Rt. knee' }, { part: 'Rt. Knee(P)' }],
  }, { part: ['Rt. knee', 'Rt. Knee'] });
  app.getSearchPeriod = () => '3months';
  app.refreshSearchSuggestions = () => {};
  const records = Array.from({ length: 22 }, (_, i) => ({
    date: `2024-01-${String(22 - i).padStart(2, '0')}`, updated_at: 'v1', rows_data: [{ part: 'Rt. knee' }],
  }));
  const requests = []; let failed = false;
  app.supabaseClient = { from() { return {
    select() { return this; }, order() { return this; },
    gte() { assert.fail('all-date rename must ignore the patient search period'); },
    async range(start, end) {
      requests.push([start, end]);
      if (start === 20 && !failed) { failed = true; return { error: { code: '57014', message: 'statement timeout' } }; }
      return { data: records.slice(start, end + 1), count: records.length };
    },
  }; } };
  assert.equal(await app.renameAutocompleteValue('part', 'Rt. knee', 'Rt. Knee'), 23);
  assert.deepEqual(requests, [[0, 19], [20, 39], [20, 20], [21, 21]]);
  assert.equal(queued.length, 23);
  assert.equal(app.dataStore['2026-10-04'][0].part, 'Rt. Knee');
  assert.equal(app.dataStore['2026-10-04'][0].memo, 'Rt. knee');
  assert.equal(app.dataStore['2026-10-04'][1].part, 'Rt. Knee(P)');
  assert.equal(app.dataStore['2024-01-01'][0].part, 'Rt. Knee');
  const backup = JSON.parse(storage.get([...storage.keys()].find(key => key.startsWith('PT_TEXT_EDIT_BACKUP_'))));
  assert.equal(backup.cloudSearchHistory['2024-01-01'][0].part, 'Rt. knee');
  assert.equal(backup.dataStore['2026-10-04'][0].part, 'Rt. knee');
});

test('permanent cloud failure explains the reason and never edits or queues partial history', async () => {
  for (const permissionError of [true, false]) {
    const { app, storage, queued } = createApp({ '2026-10-04': [{ part: 'Rt. knee' }] });
    app.refreshSearchSuggestions = () => {};
    const before = JSON.stringify(app.dataStore); let attempts = 0;
    app.supabaseClient = { from() { return {
      select() { return this; }, order() { return this; },
      async range(start) {
        attempts++;
        if (start === 0) return { data: [{ date: '2024-01-01', rows_data: [{ part: 'Rt. knee' }] }], count: 2 };
        return { error: permissionError ? { code: '42501', message: 'permission denied' } : new Error('Failed to fetch') };
      },
    }; } };
    await assert.rejects(app.renameAutocompleteValue('part', 'Rt. knee', 'Rt. Knee'),
      permissionError ? /permission denied[\s\S]*기록은 변경하지 않았습니다/ : /Failed to fetch[\s\S]*기록은 변경하지 않았습니다/);
    assert.equal(attempts, permissionError ? 2 : 4, 'one-date network request gets one final retry');
    assert.equal(JSON.stringify(app.dataStore), before);
    assert.deepEqual(queued, []);
    assert.equal(storage.size, 0);
    assert.equal(Object.keys(app.cloudSearchHistory).length, 0);
    assert.equal(app.searchHistoryRequest, null);
  }
});

test('all-date edit waits for a narrow background request then loads older dates too', async () => {
  const { app } = createApp();
  app.getSearchPeriod = () => '3months'; app.refreshSearchSuggestions = () => {};
  let finish, cutoff, reads = 0;
  app.supabaseClient = { from() { return {
    select() { return this; }, order() { return this; },
    gte() { cutoff = true; return this; },
    async range() {
      reads++;
      if (reads === 1) return new Promise(resolve => { finish = resolve; });
      assert.equal(cutoff, false);
      return { data: [{ date: '2023-01-01', rows_data: [{ part: 'Rt. knee' }] }], count: 1 };
    },
  }; } };
  const background = app.loadSearchHistory();
  const rename = app.renameAutocompleteValue('part', 'Rt. knee', 'Rt. Knee');
  cutoff = false; finish({ data: [], count: 0 });
  await background;
  assert.equal(await rename, 1);
  assert.equal(reads, 2);
  assert.equal(app.dataStore['2023-01-01'][0].part, 'Rt. Knee');
});

test('bulk history rename survives baseline quota and restores every pending date after restart', async () => {
  const {app, storage, context} = createApp();
  const disk = new Map();
  const diskStore = async value => { if (value !== undefined) disk.set('baselines', value); return disk.get('baselines'); };
  app.syncBaselineDisk = diskStore;
  const originalSet = context.localStorage.setItem;
  context.localStorage.setItem = (key, value) => {
    if (key === 'PT_SYNC_BASELINES' && value.length > 100) {
      const error = new Error('quota'); error.name = 'QuotaExceededError'; throw error;
    }
    originalSet(key, value);
  };
  let backups = 0;
  app.persistTextEditBackup = async (_, backup) => { assert.ok(JSON.parse(backup).cloudSearchHistory); backups++; };
  app.supabaseClient = {};
  app.loadSearchHistory = async () => {
    app.cloudSearchHistory = Object.fromEntries(Array.from({length: 24}, (_, i) =>
      [`2026-09-${String(i + 1).padStart(2, '0')}`, [{memo: '기존', chartNo: `T${i}`}]]));
    return true;
  };
  assert.equal(await app.renameAutocompleteValue('memo', '기존', '수정'), 24);
  assert.equal(storage.get('PT_SYNC_BASELINES'), '"indexedDB"');
  assert.equal(app.pendingSyncDates.size, 24);
  assert.equal(backups, 1);
  const restored = Object.create(Object.getPrototypeOf(app));
  restored.syncBaselines = new Map(); restored.syncBaselineDisk = diskStore;
  await restored.restoreSyncBaselines();
  assert.equal(restored.syncBaselines.size, 24);
  for (const [date, rows] of restored.syncBaselines) {
    assert.equal(rows[0].memo, '기존');
    assert.equal(app.dataStore[date][0].memo, '수정');
    assert.equal(app.mergeCloudRows(rows, app.dataStore[date], [{...rows[0], name:'다른 기기'}])[0].name, '다른 기기');
  }
  assert.equal(await app.renameAutocompleteValue('memo', '수정', '다시 수정'), 24);
  assert.equal(backups, 2);
});

test('baseline disk failure leaves history records unchanged and next save can retry', async () => {
  const {app, storage, context} = createApp({'2026-10-04':[{memo:'기존'}]});
  const originalSet = context.localStorage.setItem;
  context.localStorage.setItem = (key, value) => {
    if (key === 'PT_SYNC_BASELINES' && value !== '"indexedDB"') {
      const error = new Error('quota'); error.name='QuotaExceededError'; throw error;
    }
    originalSet(key, value);
  };
  app.persistTextEditBackup = async () => {};
  app.syncBaselineDisk = async () => { throw new Error('disk unavailable'); };
  await assert.rejects(app.renameAutocompleteValue('memo','기존','수정'), /disk unavailable/);
  assert.equal(app.dataStore['2026-10-04'][0].memo, '기존');
  assert.equal(app.pendingSyncDates.size, 0);
  let disk;
  app.syncBaselineDisk = async value => { if (value !== undefined) disk=value; return disk; };
  assert.equal(await app.renameAutocompleteValue('memo','기존','수정'), 1);
  assert.equal(storage.get('PT_SYNC_BASELINES'), '"indexedDB"');
});

test('record quota failure must not publish pending dates for missing local history', async () => {
  const {app,storage,context}=createApp();
  app.cloudSearchHistory={'2026-06-08':[{name:'가상',memo:'기존'}]};
  app.persistTextEditBackup=async()=>{};
  app.syncStateDisk=async()=>{throw new Error('disk quota');};
  const originalSet=context.localStorage.setItem;
  context.localStorage.setItem=(key,value)=>{
    if(key==='PT_APP_DATA_STORAGE_V1'){const error=new Error('quota');error.name='QuotaExceededError';throw error;}
    originalSet(key,value);
  };
  await assert.rejects(app.renameAutocompleteValue('memo','기존','수정'),/quota/);
  assert.equal(storage.get('PT_PENDING_DATES'),undefined);
  assert.equal(app.pendingSyncDates.size,0);
  assert.equal(Object.hasOwn(app.dataStore,'2026-06-08'),false);
  assert.equal(app.cloudSearchHistory['2026-06-08'][0].memo,'기존');
});

test('full record quota uses disk storage and restores all edited dates after restart', async () => {
  const {app,storage,context}=createApp();const disk=new Map();
  app.cloudSearchHistory={'2026-06-08':[{name:'가상',memo:'기존'}],'2026-06-09':[{chartNo:'T',memo:'기존'}]};
  app.persistTextEditBackup=async()=>{};
  app.syncStateDisk=async(key,value)=>{if(value!==undefined)disk.set(key,value);return disk.get(key);};
  const originalSet=context.localStorage.setItem;
  context.localStorage.setItem=(key,value)=>{
    if(key==='PT_APP_DATA_STORAGE_V1' && value!=='"indexedDB"'){const error=new Error('quota');error.name='QuotaExceededError';throw error;}
    originalSet(key,value);
  };
  assert.equal(await app.renameAutocompleteValue('memo','기존','수정'),2);
  assert.equal(storage.get('PT_APP_DATA_STORAGE_V1'),'"indexedDB"');
  assert.equal(app.pendingSyncDates.size,2);
  const restarted=Object.create(Object.getPrototypeOf(app));restarted._recordsOnDisk=true;restarted.dataStore={};restarted.syncStateDisk=app.syncStateDisk;
  await restarted.restoreDiskRecords();
  assert.equal(restarted.dataStore['2026-06-08'][0].memo,'수정');
  assert.equal(restarted.dataStore['2026-06-09'][0].chartNo,'T');
});

test('Ctrl/Cmd horizontal navigation reaches filled runs, gaps and table boundaries', () => {
  const { app } = createApp();
  const keys = ['no', 'gender', 'chartNo', 'name', 'part', 'prescription', 'extra', 'writer', 'memo', 'specialNote', 'visitTime'];
  const row = { gender: 'F', chartNo: 'T001', name: '가상', part: '목', prescription: '치료', writer: 'J', visitTime: '09:00' };
  assert.equal(app.getHorizontalContentEdge(row, 2, 1, keys), 5);
  assert.equal(app.getHorizontalContentEdge(row, 5, -1, keys), 1);
  assert.equal(app.getHorizontalContentEdge(row, 5, 1, keys), 7);
  assert.equal(app.getHorizontalContentEdge(row, 7, -1, keys), 5);
  assert.equal(app.getHorizontalContentEdge(row, 1, -1, keys), 0);
  assert.equal(app.getHorizontalContentEdge(row, 10, 1, keys), 10);
  app.dataStore[app.currentDate] = [row];
  app.activeCell = { rowIdx: 0, colKey: 'chartNo' };
  app.navigateCell = (rowIdx, colKey) => { app.activeCell = { rowIdx, colKey }; };
  assert.ok(app.jumpToHorizontalContentEdge(1));
  assert.equal(app.activeCell.colKey, 'prescription');
  app.crossDateResults = [row];
  app.crossDateSelection = { endRow: 0, endCol: 5 };
  app.selectCrossDateCell = (row, col, extend) => { assert.equal(extend, false); app.crossDateSelection = { endRow: row, endCol: col }; };
  app.elTableBody = { querySelector: () => null };
  app.jumpToHorizontalContentEdge(-1);
  assert.equal(app.crossDateSelection.endCol, 1);
});

test('Ctrl/Cmd+Shift vertical selection includes zero and stops at whitespace or the table edge', () => {
  for (const history of [false, true]) for (const modifier of ['ctrlKey', 'metaKey']) {
    const { app } = createApp();
    const rows = ['밖', '  ', 0, '중간', '끝'].map(memo => ({ memo }));
    app.elTableBody = { querySelector: () => null };
    app.ensureCurrentCellVisible = () => {};
    let end;
    if (history) {
      app.crossDateResults = rows;
      app.crossDateSelection = { startRow: 3, startCol: 8 };
      app.selectCrossDateCell = (row, col, extend) => { assert.equal(extend, true); end = [row, col]; };
    } else {
      app.activeCell = { rowIdx: 3, colKey: 'memo' };
      app.getCurrentRows = () => rows;
      app.extendCellSelection = (row, col) => { end = [row, col]; };
    }
    const event = { [modifier]: true, shiftKey: true, preventDefault() {}, stopPropagation() {} };
    assert.ok(app.selectVerticalContent({ ...event, key: 'Process', code: 'ArrowUp' }));
    assert.deepEqual(end, [2, 8]);
    assert.ok(app.selectVerticalContent({ ...event, key: 'ArrowDown' }));
    assert.deepEqual(end, [4, 8]);
    assert.equal(app.selectVerticalContent({ ...event, key: 'ArrowDown', shiftKey: false }), false);
  }
});

test('Ctrl/Cmd+Shift repeats expand and shrink one cell at a time in current and history tables', () => {
  for (const history of [false, true]) for (const modifier of ['ctrlKey', 'metaKey']) {
    const { app } = createApp();
    if (history) {
      app.crossDateSelection = { startRow: 0, startCol: 1, endRow: 0, endCol: 5, minRow: 0, maxRow: 0, minCol: 1, maxCol: 5 };
      app.selectCrossDateCell = (row, col) => {
        app.horizontalSelectionMode = null;
        Object.assign(app.crossDateSelection, { endRow: row, endCol: col, maxCol: col });
      };
    } else {
      app.selectedRange = { minRow: 0, maxRow: 0, minCol: 1, maxCol: 5 };
      app.rangeStart = { rowIdx: 0, colIdx: 1 }; app.rangeEnd = { rowIdx: 0, colIdx: 5 };
      app.extendCellSelection = (row, col) => {
        app.rangeEnd.colIdx = col; app.selectedRange.maxCol = col;
      };
    }
    app.rememberHorizontalSelection();
    const edge = () => history ? app.crossDateSelection.endCol : app.rangeEnd.colIdx;
    const event = key => ({ key, [modifier]: true, shiftKey: true, preventDefault() {}, stopPropagation() {} });
    assert.ok(app.adjustHorizontalSelection(event('ArrowRight'))); assert.equal(edge(), 6);
    assert.ok(app.adjustHorizontalSelection(event('ArrowRight'))); assert.equal(edge(), 7);
    assert.ok(app.adjustHorizontalSelection(event('ArrowLeft'))); assert.equal(edge(), 6);
    for (let i = 0; i < 8; i++) app.adjustHorizontalSelection(event('ArrowLeft'));
    assert.equal(edge(), 1);
    assert.equal(app.adjustHorizontalSelection({ ...event('ArrowRight'), shiftKey: false }), false);
  }
});

test('managed prescription, extra, memo and special-note suggestions keep their priority order', () => {
  for (const column of ['prescription', 'extra', 'memo', 'specialNote']) {
    const { app, context } = createApp({ '2026-10-04': [{ [column]: '충 기록' }] }, { [column]: ['메모 충 오래된 문구', '충 새 문구', '충'] });
    assert.deepEqual(Array.from(app.getAutocompleteSuggestions(column, '충')), column === 'prescription'
      ? ['메모 충 오래된 문구', '충 새 문구', '충', '충 기록'] : ['충 새 문구', '충', '충 기록']);
    // Reordering the manager list changes priority immediately.
    app.activePresetTab = column;
    app.renderPresetManagerList = () => {}; app.renderQuickChips = () => {};
    app.movePresetAt(column, 1, -1);
    assert.equal(context.getPresets()[column][0], '충 새 문구');
    assert.equal(app.getAutocompleteSuggestions(column, '충')[0], '충 새 문구');
  }
});

test('renaming uses verified IndexedDB backups and migrates old backups to free local settings capacity', async () => {
  const { app, context, storage, queued } = createApp({ '2026-10-04': [{ specialNote: '신장1' }] });
  const backups = new Map();
  const oldKey = 'PT_TEXT_EDIT_BACKUP_OLD';
  storage.set(oldKey, JSON.stringify({ dataStore: app.dataStore }));
  Object.defineProperty(context.localStorage, 'length', { get: () => storage.size });
  context.localStorage.key = idx => [...storage.keys()][idx];
  context.localStorage.removeItem = key => storage.delete(key);
  context.localStorage.setItem = (key, value) => {
    assert.ok(!key.startsWith('PT_TEXT_EDIT_BACKUP_'), 'large backups must not consume localStorage');
    assert.ok(!storage.has(oldKey), 'legacy backup must be migrated before records are saved');
    storage.set(key, value);
  };
  context.window.ptLocalTools = { async store(key, value) {
    if (value !== undefined) backups.set(key, value);
    return backups.get(key);
  } };
  assert.equal(await app.renameAutocompleteValue('specialNote', '신장1', '신장 1'), 1);
  assert.equal(app.dataStore['2026-10-04'][0].specialNote, '신장 1');
  assert.equal(backups.size, 2);
  assert.ok(backups.has(oldKey));
  const fresh = [...backups.keys()].find(key => key !== oldKey);
  assert.equal(JSON.parse(backups.get(fresh)).dataStore['2026-10-04'][0].specialNote, '신장1');
  assert.equal(queued.length, 1);
});

test('failed IndexedDB backup verification preserves legacy backups and leaves records unchanged', async () => {
  for (const legacy of [true, false]) {
    const { app, context, storage, queued } = createApp({ '2026-10-04': [{ memo: '원본' }] });
    const key = 'PT_TEXT_EDIT_BACKUP_OLD';
    if (legacy) storage.set(key, JSON.stringify({ dataStore: app.dataStore }));
    Object.defineProperty(context.localStorage, 'length', { get: () => storage.size });
    context.localStorage.key = idx => [...storage.keys()][idx];
    context.localStorage.removeItem = key => storage.delete(key);
    context.window.ptLocalTools = { async store() { return 'bad readback'; } };
    await assert.rejects(app.renameAutocompleteValue('memo', '원본', '변경'));
    assert.equal(app.dataStore['2026-10-04'][0].memo, '원본');
    if (legacy) assert.ok(storage.has(key));
    assert.equal(queued.length, 0);
  }
});


test('prescription x and Korean keyboard equivalent normalize only standalone cancellation markers', () => {
  const {app}=createApp();
  for(const value of ['x','ㅌ',' x ','X']) assert.equal(app.normalizePrescriptionInput(value),'X');
  for(const value of ['ICT x','ㅌ치료','Laser','']) assert.equal(app.normalizePrescriptionInput(value),value);
});

test('writer physical letter keys bypass Korean composition and honor native text selection', () => {
  const {app,context}=createApp();
  context.Event=class {constructor(type){this.type=type;}};
  app.activateNativeEditor=()=>{};
  app.closeAutocompleteMenu=()=>{};
  let dispatched;
  const input={value:'JK',selectionStart:0,selectionEnd:2,dataset:{composing:'true'},
    setSelectionRange(start,end){this.selectionStart=start;this.selectionEnd=end;},dispatchEvent(event){dispatched=event.type;}};
  let prevented=false;
  assert.equal(app.handleWriterLetterKey({code:'KeyS',key:'Process',isComposing:true,preventDefault(){prevented=true;},stopPropagation(){}},input),true);
  assert.equal(input.value,'S');
  assert.equal(input.dataset.composing,'false');
  assert.equal(dispatched,'input');
  assert.equal(prevented,true);
  assert.equal(app.handleWriterLetterKey({code:'KeyC',ctrlKey:true},input),false);
  assert.equal(input.value,'S');
});


test('late writer IME insertion cannot duplicate a handled letter while paste remains editable', () => {
  const {app}=createApp();
  for (const [inputType, isComposing] of [['insertCompositionText',true], ['insertText',false], ['insertFromComposition',false]]) {
    const input={value:'Jㅓ',dataset:{writerKeyValue:'J'}};
    assert.equal(app.normalizeWriterEditorInput(input,{inputType,isComposing}),'J');
    input.value='Jㅓ';
    assert.equal(app.normalizeWriterEditorInput(input,{type:'compositionend'}),'J');
  }
  const input={value:'js',dataset:{writerKeyValue:'J'}};
  assert.equal(app.normalizeWriterEditorInput(input,{inputType:'insertFromPaste'}),'JS');
  assert.equal(input.dataset.writerKeyValue,undefined);
});


test('writer double-click picker uses only configured initials in manager order', () => {
  const {app}=createApp({'2026-10-04':[{writer:'Z'}]}, {writer:['s','ㅓ','K','S']});
  const input={value:'Z'}, cell={querySelector:()=>input};
  let shown;
  app.startInlineEdit=(row,key,target)=>{assert.equal(row,0);assert.equal(key,'writer');assert.equal(target,cell);};
  app.showAutocompleteMenu=(row,key,target,editor,values)=>{shown=Array.from(values);assert.equal(editor,input);};
  app.openWriterPicker(0,cell);
  assert.deepEqual(shown,['S','J','K']);
});

test('empty writer presets open the writer manager instead of suggesting historical initials', () => {
  const {app}=createApp({'2026-10-04':[{writer:'Z'}]});
  let tab;
  app.openPresetManager=value=>{tab=value;};
  app.openWriterPicker(0,{});
  assert.equal(tab,'writer');
});


test('gender picker arrows move the outlined option and Enter applies only that option', () => {
  const {app,context}=createApp();
  const selected=[];
  context.document={getElementById:()=>({querySelectorAll:()=>[0,1,2].map(index=>({
    classList:{toggle:(name,value)=>{selected[index]=value;}},setAttribute(){}
  }))})};
  const cell={};
  app.genderPickerState={rowIdx:3,cellElement:cell,items:[{val:'M'},{val:'F'},{val:''}],selectedIndex:0};
  const event=key=>({key,preventDefault(){},stopImmediatePropagation(){}});
  app.handleGenderPickerKeyDown(event('ArrowDown'));
  assert.deepEqual(selected,[false,true,false]);
  app.handleGenderPickerKeyDown(event('ArrowUp'));
  assert.deepEqual(selected,[true,false,false]);
  let applied,focused=false;
  app.setGenderValue=(row,value,target)=>{applied={row,value,target};};
  app.closeGenderDropdown=()=>{app.genderPickerState=null;};
  app.selectAutocompleteRightCell=(row,key)=>{assert.equal(row,3);assert.equal(key,'gender');};
  app.elSheetContainer={focus:()=>{focused=true;}};
  app.handleGenderPickerKeyDown(event('Enter'));
  assert.deepEqual(applied,{row:3,value:'M',target:cell});
  assert.equal(focused,true);
  assert.equal(app.genderPickerState,null);
});


test('writer Enter opens its picker once and leaves confirmation and modifier shortcuts to the editor', () => {
  const {app}=createApp();
  let opened=0, prevented=0, menuOpen=false;
  const cell={};
  app.isAutocompleteOpen=()=>menuOpen;
  app.openWriterPicker=(row,target)=>{assert.equal(row,2);assert.equal(target,cell);opened++;};
  const event={key:'Enter',preventDefault(){prevented++;},stopPropagation(){}};
  assert.equal(app.handleWriterPickerShortcut(event,2,cell),true);
  menuOpen=true;
  assert.equal(app.handleWriterPickerShortcut(event,2,cell),false);
  menuOpen=false;
  for(const modifier of ['ctrlKey','metaKey','shiftKey','altKey'])
    assert.equal(app.handleWriterPickerShortcut({...event,[modifier]:true},2,cell),false);
  assert.equal(opened,1);
  assert.equal(prevented,1);
});


test('gender picker Right applies highlighted gender, closes and moves to the next column', () => {
  const {app}=createApp();
  const cell={};
  app.genderPickerState={rowIdx:2,cellElement:cell,items:[{val:'M'},{val:'F'},{val:''}],selectedIndex:1};
  const actions=[];
  app.setGenderValue=(row,value,target)=>{assert.equal(target,cell);actions.push(['apply',row,value]);};
  app.closeGenderDropdown=()=>{app.genderPickerState=null;actions.push(['close']);};
  app.navigateCol=(row,key,direction)=>actions.push(['move',row,key,direction]);
  app.elSheetContainer={focus:()=>actions.push(['focus'])};
  app.handleGenderPickerKeyDown({key:'ArrowRight',preventDefault(){},stopImmediatePropagation(){}});
  assert.deepEqual(actions,[['apply',2,'F'],['close'],['move',2,'gender',1],['focus']]);
  assert.equal(app.genderPickerState,null);
});


test('writer Right exits at the text end even while IME reports composition, but retains native caret movement inside text', () => {
  const {app}=createApp();
  let open=false;
  app.isAutocompleteOpen=()=>open;
  const input={value:'JK',selectionStart:2,selectionEnd:2};
  assert.equal(app.isWriterRightExit({key:'Process',code:'ArrowRight',isComposing:true},input),true);
  input.selectionStart=input.selectionEnd=1;
  assert.equal(app.isWriterRightExit({key:'ArrowRight'},input),false);
  open=true;
  assert.equal(app.isWriterRightExit({key:'ArrowRight'},input),true);
  for(const modifier of ['shiftKey','ctrlKey','metaKey','altKey'])
    assert.equal(app.isWriterRightExit({key:'ArrowRight',[modifier]:true},input),false);
});

test('all autocomplete columns Left confirm open suggestions regardless of IME, preserving modified arrows and other columns', () => {
  const { app } = createApp();
  let open = true;
  app.isAutocompleteOpen = () => open;
  for (const column of ['chartNo', 'name', 'part', 'prescription', 'extra', 'writer', 'memo', 'specialNote']) {
    assert.equal(app.isPresetLeftExit({ key: 'ArrowLeft' }, column), true);
    assert.equal(app.isPresetLeftExit({ key: 'Process', code: 'ArrowLeft', isComposing: true }, column), true);
    for (const modifier of ['ctrlKey', 'metaKey', 'shiftKey', 'altKey']) {
      assert.equal(app.isPresetLeftExit({ key: 'ArrowLeft', [modifier]: true }, column), false);
    }
    assert.equal(app.isPresetLeftExit({ key: 'ArrowRight' }, column), false);
  }
  for (const column of ['no', 'gender', 'visitTime']) {
    assert.equal(app.isPresetLeftExit({ key: 'ArrowLeft' }, column), false);
  }
  open = false;
  assert.equal(app.isPresetLeftExit({ key: 'ArrowLeft' }, 'prescription'), false);
  assert.equal(app.isPresetLeftExit({ key: 'ArrowLeft' }, 'extra'), false);
  assert.equal(app.isPresetLeftExit({ key: 'ArrowLeft' }, 'name'), false);
});

test('inline completion keeps typed syllables and previews only remaining Hangul components', () => {
  const { app } = createApp();
  for (const [query, candidate, suffix] of [
    ['ㅇ', '이청용', 'ㅣ청용'], ['이', '이청용', '청용'], ['이ㅊ', '이청용', 'ㅓㅇ용'],
    ['잋', '이춘식', 'ㅜㄴ식'], ['싡', '신장', 'ㅏㅇ'], ['신', '신장', '장'],
    ['신장', '신장', ''], ['이', '김청용', ''], ['abc', 'abcdef', 'def'],
  ]) assert.equal(app.getInlineCompletionSuffix(query, candidate), suffix);
});

test('autocomplete left confirmation suppresses repeated movement until key release', () => {
  const { app } = createApp();
  let prevented = 0;
  const event = { key: 'ArrowLeft', preventDefault() { prevented++; }, stopPropagation() {} };
  app.presetLeftKeyHeld = true;
  assert.equal(app.consumePresetLeftRepeat(event), true);
  assert.equal(app.consumePresetLeftRepeat({ ...event, repeat: true }), true);
  assert.equal(app.consumePresetLeftRepeat({ ...event, ctrlKey: true }), false);
  app.presetLeftKeyHeld = false;
  assert.equal(app.consumePresetLeftRepeat(event), false);
  assert.equal(prevented, 2);
});

test('memo input preserves English and mixed Korean text without intercepting native typing', () => {
  const { app } = createApp();
  for (const value of ['MW', 'ICT / Laser', 'MW 완료', '신장']) {
    const input = {
      value, dataset: {}, selectionStart: value.length, selectionEnd: value.length,
      addEventListener() { assert.fail('memo must not intercept native input or language shortcuts'); },
      setSelectionRange() { assert.fail('unchanged native input must retain its cursor'); },
    };
    app.initMemoInput(input);
    assert.equal(input.value, value);
    assert.equal(app.normalizeCompletedHangulInput(input), false);
    assert.equal(input.dataset.composing, undefined);
    assert.equal(input.lang, 'ko');
    assert.equal(input.autocapitalize, 'off');
    assert.equal(input.spellcheck, false);
  }
});

test('inline preview displays assembled syllables while leaving native composing text untouched', () => {
  const { app } = createApp();
  for (const [query, candidate, prefix, suffix] of [
    ['ㅇ', '임연', '임', '연'], ['ㅇ', '이청용', '이', '청용'],
    ['이', '이청용', '이', '청용'], ['잋', '이춘식', '이', '춘식'],
    ['싡', '신장', '신', '장'], ['기', '김청용', '김', '청용'],
  ]) {
    const parts = app.getInlineCompletionParts(query, candidate);
    assert.equal(parts.prefix, prefix); assert.equal(parts.suffix, suffix);
    assert.equal(parts.prefix + parts.suffix, candidate);
    assert.equal(/[ㄱ-ㅎㅏ-ㅣ]/.test(parts.prefix + parts.suffix), false);
  }
  assert.equal(app.getInlineCompletionParts('신장', '신장'), null);
  assert.equal(app.getInlineCompletionParts('이', '김청용'), null);
});

test('composed completion tracks only entered initial vowel and final components', () => {
  const {app}=createApp();
  for(const [query, candidate, expected] of [
    ['ㅇ','임연',[1,0]], ['이','임연',[2,0]], ['임','임연',[3,0]],
    ['임ㅇ','임연',[3,1]], ['임여','임연',[3,2]],
    ['ㅇㅊ','이청용',[1,1,0]], ['고','과장',[2,0]],
  ]) {
    const blocks=app.getInlineCompletionComponents(query,candidate);
    assert.deepEqual(Array.from(blocks, block=>block.typed),expected);
    assert.equal(blocks.map(block=>block.char).join(''),candidate);
  }
  assert.equal(app.getInlineCompletionComponents('임연','임연'),null);
});


test('Left confirmation selects exactly the adjacent cell without arming another editor', () => {
  const { app } = createApp();
  const columns = ['no', 'gender', 'chartNo', 'name', 'part', 'prescription', 'extra', 'writer', 'memo', 'specialNote'];
  for (let index = 1; index < columns.length; index++) {
    const cell = {};
    app.elTableBody = { querySelector(selector) {
      assert.equal(selector, `[data-row="4"][data-col="${columns[index - 1]}"]`);
      return cell;
    }};
    let selections = 0;
    app.selectCell = (row, key, target, arm) => {
      selections++;
      assert.equal(row, 4); assert.equal(key, columns[index - 1]);
      assert.equal(target, cell); assert.equal(arm, false);
    };
    app.selectAutocompleteLeftCell(4, columns[index]);
    assert.equal(selections, 1);
  }
});

test('gender Left confirms the highlighted option and keeps modifier shortcuts unchanged', () => {
  const { app } = createApp();
  const cell = {}, leftCell = {}, actions = [];
  app.genderPickerState = { rowIdx: 2, cellElement: cell, items: [{val:'M'}, {val:'F'}], selectedIndex: 1 };
  app.setGenderValue = (row, value) => actions.push(['apply', row, value]);
  app.closeGenderDropdown = () => { app.genderPickerState = null; };
  app.elTableBody = {querySelector: () => leftCell};
  app.selectCell = (row, key, target, arm) => {
    assert.equal(target, leftCell); assert.equal(arm, false); actions.push(['select', row, key]);
  };
  app.elSheetContainer = {focus() {}};
  const event = {key:'ArrowLeft', preventDefault(){}, stopImmediatePropagation(){}};
  app.handleGenderPickerKeyDown({...event, ctrlKey:true});
  assert.equal(actions.length, 0);
  app.handleGenderPickerKeyDown(event);
  assert.deepEqual(actions, [['apply',2,'F'], ['select',2,'no']]);
  assert.equal(app.genderPickerState, null);
  assert.equal(app.presetLeftKeyHeld, true);
});


test('typed final consonants stay in the native syllable while matching candidates remain available', () => {
  const {app}=createApp();
  for (const [query, candidate] of [['이솔','이소림'], ['잋','이춘식'], ['싡','신장']]) {
    assert.equal(app.getInlineCompletionComponents(query, candidate), null);
    assert.equal(app.matchesHangulPrefix(candidate, query, true), true);
  }
  const blocks = app.getInlineCompletionComponents('이솔','이솔희');
  assert.deepEqual(Array.from(blocks, block => block.typed), [2,3,0]);
});


test('preview baseline uses shared font metrics instead of each glyph ink bounds', () => {
  const {app}=createApp();
  const font={fontSize:'14px'};
  const a=app.getCompletionTextLayout(font,{fontBoundingBoxAscent:15,fontBoundingBoxDescent:4,actualBoundingBoxAscent:10,actualBoundingBoxDescent:0});
  const b=app.getCompletionTextLayout(font,{fontBoundingBoxAscent:15,fontBoundingBoxDescent:4,actualBoundingBoxAscent:13,actualBoundingBoxDescent:3});
  assert.equal(a.height,b.height);assert.equal(a.baseline,b.baseline);
  assert.equal(a.height,21);assert.equal(a.baseline,16);
  const fallback=app.getCompletionTextLayout(font,{actualBoundingBoxAscent:12,actualBoundingBoxDescent:3});
  assert.ok(Number.isFinite(fallback.baseline));
});


test('Enter destination moves right exactly once without arming an editor or wrapping rows', () => {
  const {app}=createApp();
  for (const [column,expected] of [['no','gender'],['name','part'],['prescription','extra'],['extra','writer'],['writer','memo'],['memo','specialNote'],['specialNote','specialNote']]) {
    const cell={};let selected=0;
    app.elTableBody={querySelector(selector){assert.equal(selector,`[data-row="3"][data-col="${expected}"]`);return cell;}};
    app.selectCell=(row,key,target,arm)=>{assert.equal(row,3);assert.equal(key,expected);assert.equal(target,cell);assert.equal(arm,false);selected++;};
    app.selectAutocompleteRightCell(3,column);assert.equal(selected,1);
  }
});


test('plain Enter skips empty text cells but leaves all picker columns to their managed lists', () => {
  const {app}=createApp({'2026-10-04':[{memo:'',prescription:'',extra:'',writer:'',gender:'',name:'입력됨'}]});
  app.getCurrentRows=()=>app.dataStore[app.currentDate];
  let moved=0,removed=0;
  app.selectAutocompleteRightCell=(row,key)=>{assert.equal(row,0);assert.equal(key,app.activeCell.colKey);moved++;};
  app.elSheetContainer={focus(){}};
  const event={key:'Enter',preventDefault(){},stopPropagation(){}};
  for(const key of ['memo','chartNo']) {
    app.activeCell={rowIdx:0,colKey:key};
    assert.equal(app.handleEmptyCellEnter(event,{remove(){removed++;}}),true);
  }
  assert.equal(moved,2);assert.equal(removed,2);
  for(const key of ['gender','writer','prescription','extra','specialNote']) {
    app.activeCell={rowIdx:0,colKey:key};
    assert.equal(app.handleEmptyCellEnter(event,{remove(){assert.fail('picker editor must remain attached');}}),false);
  }
  assert.equal(moved,2);
  for(const modifier of ['ctrlKey','metaKey','altKey','shiftKey']) assert.equal(app.handleEmptyCellEnter({...event,[modifier]:true}),false);
  app.activeCell={rowIdx:0,colKey:'name'};
  assert.equal(app.handleEmptyCellEnter(event),false);
});


test('spaced or partial-vowel matches never hide already typed syllables', () => {
  const {app} = createApp();
  for (const [query,candidate] of [['오어','오 영'],['오 어','오 영'],['오어','오영']]) {
    assert.equal(app.getInlineCompletionComponents(query,candidate),null);
  }
  const blocks=app.getInlineCompletionComponents('오 어','오 어깨');
  assert.deepEqual(Array.from(blocks,block=>block.typed),[2,1,2,0]);
});


test('compact Korean completion colors only untyped finals despite candidate spaces', () => {
  const {app}=createApp();
  for (const candidate of ['오엉','오 엉']) {
    const blocks=app.getInlineCompletionComponents('오어',candidate);
    assert.equal(blocks.map(block=>block.char).join(''),'오엉');
    assert.deepEqual(Array.from(blocks,block=>block.typed),[2,2]);
    assert.deepEqual(Array.from(blocks[1].jamo),['ㅇ','ㅓ','ㅇ']);
  }
  const tail=app.getInlineCompletionComponents('오어','오 엉덩이');
  assert.equal(tail.map(block=>block.char).join(''),'오엉덩이');
  assert.deepEqual(Array.from(tail,block=>block.typed),[2,2,0,0]);
  const completed=app.getInlineCompletionComponents('오엉','오 엉덩이');
  assert.deepEqual(Array.from(completed,block=>block.typed),[2,3,0,0]);
  assert.equal(app.getInlineCompletionComponents('오어','오 영'),null);
});


test('completed Korean jamo repair preserves caret and never rewrites an active native composition', () => {
  const { app } = createApp();
  for (const [source,expected] of [['ㅈㅣㄴ','진'],['지ㄴ','진'],['진','진'],['김ㅈㅣㄴ','김진']]) {
    let writes=0;
    const input={dataset:{nativeComposing:'true'},selectionStart:source.length,selectionEnd:source.length,selectionDirection:'none',
      get value(){return this.text;},set value(value){writes++;this.text=value;},text:source,
      setSelectionRange(start,end){this.selectionStart=start;this.selectionEnd=end;}};
    assert.equal(app.normalizeCompletedHangulInput(input),false);
    assert.equal(writes,0); assert.equal(input.value,source);
    input.dataset.nativeComposing='false';
    assert.equal(app.normalizeCompletedHangulInput(input),true);
    assert.equal(input.value,expected); assert.equal(input.selectionStart,expected.length);
    assert.equal(input.selectionEnd,expected.length);
  }
  const input={dataset:{nativeComposing:'false'},value:'ㄱㅅ',selectionStart:2,selectionEnd:2};
  assert.equal(app.normalizeCompletedHangulInput(input),false);
  assert.equal(input.value,'ㄱㅅ');
});

test('name completion previews gray remaining letters during native composition without changing input or focus', () => {
  const { app, context } = createApp();
  let rendered, appended, writes=0;
  const input={dataset:{nativeComposing:'true'},isConnected:true,
    get value(){return '임';},set value(value){writes++;},
    selectionStart:1,selectionEnd:1,offsetLeft:0,offsetTop:0,offsetHeight:28,scrollLeft:0,
    classList:{add(value){assert.equal(value,'has-inline-completion');}},
    focus(){assert.fail('preview must not refocus the composing input');},
    setSelectionRange(){assert.fail('preview must not move the composing caret');}};
  const preview={style:{},setAttribute(){},append(block){rendered=block;}};
  context.document={activeElement:input,createElement(){return preview;}};
  context.getComputedStyle=()=>({font:'14px sans-serif',paddingLeft:'6px',letterSpacing:'normal'});
  app.clearInlineAutocompletePreview=()=>{};
  app.getSelectedAutocompleteItem=()=> '임연';
  app.createPartialHangulPreview=block=>block;
  app.autocompleteState={colKey:'name',input,cellElement:{append(value){appended=value;}}};
  app.updateInlineAutocompletePreview();
  assert.equal(writes,0);
  assert.equal(input.value,'임');
  assert.equal(rendered.char,'연');
  assert.equal(rendered.typed,0);
  assert.equal(appended,preview);
  assert.equal(context.document.activeElement,input);
});


test('moving from writer to memo keeps the destination native editor focused before IME starts', () => {
  const {app}=createApp();
  let editorFocus=0, sheetFocus=0;
  app.activeCell={rowIdx:0,colKey:'memo'};
  app.elTableBody={querySelector(selector) {
    assert.equal(selector, '[data-row="0"][data-col="memo"] input');
    return {focus(){editorFocus++;}};
  }};
  app.elSheetContainer={focus(){sheetFocus++;}};
  app.focusSelectedCellEditor();
  assert.equal(editorFocus,1);
  assert.equal(sheetFocus,0);
  app.elTableBody.querySelector=()=>null;
  app.focusSelectedCellEditor();
  assert.equal(sheetFocus,1);
});


test('manual writer Enter exits even when the IME reports Process or composition, while selected cells open their picker', () => {
  const {app}=createApp();
  let armed=false;
  const input={classList:{contains:()=>armed}};
  for(const event of [{key:'Enter'}, {key:'Process',code:'Enter',isComposing:true,keyCode:229}, {key:'Process',code:'NumpadEnter',isComposing:true}]) {
    assert.equal(app.isWriterEnterExit(event,input),true);
    for(const modifier of ['ctrlKey','metaKey','altKey','shiftKey'])
      assert.equal(app.isWriterEnterExit({...event,[modifier]:true},input),false);
  }
  armed=true;
  assert.equal(app.isWriterEnterExit({key:'Enter'},input),false);
  armed=false;
  assert.equal(app.isWriterEnterExit({key:'ArrowRight'},input),false);
});


test('manual memo and writer Left exits directly regardless of caret or native IME state without intercepting modified selection', () => {
  const {app}=createApp();
  let armed=false;
  const input={value:'K',selectionStart:1,selectionEnd:1,classList:{contains:()=>armed}};
  for(const event of [{key:'ArrowLeft'},{key:'Process',code:'ArrowLeft',isComposing:true,keyCode:229}]) {
    assert.equal(app.isManualCellLeftExit(event,input),true);
    input.selectionStart=input.selectionEnd=0;
    assert.equal(app.isManualCellLeftExit(event,input),true);
    for(const modifier of ['ctrlKey','metaKey','altKey','shiftKey'])
      assert.equal(app.isManualCellLeftExit({...event,[modifier]:true},input),false);
  }
  armed=true;
  assert.equal(app.isManualCellLeftExit({key:'ArrowLeft'},input),false);
  armed=false;
  assert.equal(app.isManualCellLeftExit({key:'Enter'},input),false);
});


test('ending native cell editing blurs the original composing input before destination focus without copying its text', () => {
  const {app,context}=createApp();
  const destination={value:'기존 내용'};
  let blurred=0;
  const input={value:'새 내용',dataset:{nativeComposing:'true',composing:'true'},blur(){blurred++;context.document.activeElement=null;}};
  context.document={activeElement:input};
  app.endNativeCellEditing(input);
  assert.equal(blurred,1);
  assert.equal(input.value,'새 내용');
  assert.equal(destination.value,'기존 내용');
  assert.equal(input.dataset.nativeComposing,'false');
  assert.equal(input.dataset.composing,'false');
  app.endNativeCellEditing(input);
  assert.equal(blurred,1);
});

test('name handoff rejects a delayed IME final syllable but permits intentional repeated syllables', () => {
  const {app}=createApp();
  const input={value:'맹동주주',dataset:{navigationInputGuard:'true'}};
  assert.equal(app.blockInheritedNavigationInput(input,{type:'input',inputType:'insertCompositionText'},'맹동주'),true);
  assert.equal(input.value,'맹동주');
  input.value='맹동주주';
  assert.equal(app.blockInheritedNavigationInput(input,{type:'compositionend'},'맹동주'),true);
  assert.equal(input.value,'맹동주');
  app.releaseNavigationInputGuard(input,{key:'Process',code:'KeyW'});
  input.value='맹동주주';
  assert.equal(app.blockInheritedNavigationInput(input,{type:'input',inputType:'insertCompositionText'},'맹동주'),false);
  assert.equal(input.value,'맹동주주');
});


test('untyped final consonant strokes stay entirely gray even when their edge crosses the upper boundary', () => {
  const {app}=createApp();
  const width=12,height=12,data=new Uint8ClampedArray(width*height*4);
  const ink=(x,y,alpha=255)=>{data[(y*width+x)*4+3]=alpha;};
  // Typed upper stroke and a separate ㄴ whose rising left tip crosses the split.
  for(let x=3;x<9;x++) ink(x,2);
  for(let y=6;y<=10;y++) ink(2,y,y===6?80:255);
  for(let x=2;x<10;x++) ink(x,10);
  app.colorCompletionGlyphComponents(data,width,height,(x,y)=>y<7?0:2,2);
  for(let y=6;y<=10;y++) assert.deepEqual(Array.from(data.slice((y*width+2)*4,(y*width+2)*4+3)),[146,151,158]);
  for(let x=2;x<10;x++) assert.deepEqual(Array.from(data.slice((10*width+x)*4,(10*width+x)*4+3)),[146,151,158]);
  assert.deepEqual(Array.from(data.slice((2*width+4)*4,(2*width+4)*4+3)),[17,17,17]);
  assert.equal(data[(6*width+2)*4+3],80);
});


test('left destination rejects inherited IME text until a fresh typing key, while allowing explicit paste', () => {
  const {app}=createApp();
  const input={dataset:{navigationInputGuard:'true'},value:'왼쪽 원래 내용'};
  let prevented=0;
  const event={type:'beforeinput',inputType:'insertCompositionText',cancelable:true,preventDefault(){prevented++;}};
  assert.equal(app.blockInheritedNavigationInput(input,event,'왼쪽 원래 내용'),true);
  assert.equal(prevented,1);
  input.value='이전 셀 글자';
  assert.equal(app.blockInheritedNavigationInput(input,{type:'input'},'왼쪽 원래 내용'),true);
  assert.equal(input.value,'왼쪽 원래 내용');
  app.releaseNavigationInputGuard(input,{key:'Process',code:'ArrowLeft'});
  assert.equal(input.dataset.navigationInputGuard,'true');
  app.releaseNavigationInputGuard(input,{key:'Process',code:'KeyR'});
  assert.equal(app.blockInheritedNavigationInput(input,event,'왼쪽 원래 내용'),false);
  input.dataset.navigationInputGuard='true';
  assert.equal(app.blockInheritedNavigationInput(input,{inputType:'insertFromPaste'},'왼쪽 원래 내용'),false);
});


test('IME replayed Left after keyup cannot move the destination another column', () => {
  const {app}=createApp();
  const destination={dataset:{navigationInputGuard:'true'}};
  app.presetLeftKeyHeld=false; // OS keyup already arrived before its duplicate arrow.
  let prevented=0;
  const base={target:destination,code:'ArrowLeft',preventDefault(){prevented++;},stopPropagation(){}};
  for(const event of [{key:'Process',isComposing:true,keyCode:229},{key:'ArrowLeft',repeat:true},{key:'ArrowLeft',isComposing:true}])
    assert.equal(app.consumePresetLeftRepeat({...base,...event}),true);
  assert.equal(app.consumePresetLeftRepeat({...base,key:'ArrowLeft'}),false,'a fresh released key still navigates normally');
  app.releaseNavigationInputGuard(destination,{key:'r',code:'KeyR'});
  assert.equal(app.consumePresetLeftRepeat({...base,key:'Process',isComposing:true}),false,'new typing starts a separate edit');
  assert.equal(prevented,3);
});

test('connected initial and vowel retain separate colors when the font joins both shapes', () => {
  const {app}=createApp();
  const width=12,height=12,data=new Uint8ClampedArray(width*height*4);
  for(let y=1;y<11;y++) for(let x=3;x<9;x++) data[(y*width+x)*4+3]=255;
  app.colorCompletionGlyphComponents(data,width,height,(x,y)=>y<6?0:1,1);
  for(let y=1;y<11;y++) for(let x=3;x<9;x++)
    assert.deepEqual(Array.from(data.slice((y*width+x)*4,(y*width+x)*4+3)),y<6?[17,17,17]:[146,151,158]);
});

test('plain IME Left replay after keyup is consumed during handoff but fresh typing and later navigation work', () => {
  const {app}=createApp();
  const destination={dataset:{navigationInputGuard:'true'}};
  app.presetLeftKeyHeld=false;
  app.leftEditHandoffUntil=Date.now()+100;
  let prevented=0;
  const event={target:destination,key:'ArrowLeft',code:'ArrowLeft',preventDefault(){prevented++;},stopPropagation(){}};
  assert.equal(app.consumePresetLeftRepeat(event),true);
  app.releaseNavigationInputGuard(destination,{key:'Process',code:'KeyR'});
  assert.equal(app.consumePresetLeftRepeat(event),false);
  app.leftEditHandoffUntil=Date.now()-1;
  assert.equal(app.consumePresetLeftRepeat(event),false);
  assert.equal(prevented,1);
});

test('blank presets persist in both management scopes and can be selected without falling back to another item', () => {
  const {app,context}=createApp({}, {extra:['이온']});
  app.activePresetTab='extra';
  app.elManagerNewPresetInput={value:'',focus(){}};
  app.renderPresetManagerList=app.renderQuickChips=app.showSaveIndicator=()=>{};
  app.addPresetFromManager();
  assert.deepEqual(Array.from(app.getPresetPickerValues('extra')),['이온','']);
  app.addPresetFromManager();
  assert.equal(app.getPresetPickerValues('extra').length,2);
  app.autocompleteManagerContext={colKey:'extra',query:'충',key:app.getAutocompleteRuleKey('extra','충'),items:['충격파'],hidden:[]};
  app.addPresetFromManager();
  assert.deepEqual(Array.from(context.getPresets()[app.getAutocompleteRuleKey('extra','충')]),['충격파','']);
  assert.deepEqual(Array.from(app.getAutocompleteSuggestions('extra','충')),['충격파','']);
  app.autocompleteState={candidates:['이온',''],selectedIndex:1};
  assert.equal(app.getSelectedAutocompleteItem(),'');
});

test('empty memo Enter blurs before removal, so blur removing its editor cannot abort navigation', () => {
  const {app}=createApp();
  app.activeCell={rowIdx:0,colKey:'memo'};
  app.getCurrentRows=()=>[{}];
  let moved=0;
  app.selectAutocompleteRightCell=()=>moved++;
  app.focusSelectedCellEditor=()=>{};
  const input={isConnected:true,blur(){this.isConnected=false;},remove(){assert.fail('blur already removed the editor');}};
  assert.equal(app.handleEmptyCellEnter({key:'Enter',preventDefault(){},stopPropagation(){}},input),true);
  assert.equal(moved,1);
});


test('typed autocomplete glyph components keep the cell color while untyped components remain gray', () => {
  const {app}=createApp();
  const data=new Uint8ClampedArray([146,151,158,255,146,151,158,255]);
  app.colorCompletionGlyphComponents(data,2,1,x=>x,1,[255,0,0]);
  assert.deepEqual(Array.from(data),[255,0,0,255,146,151,158,255]);
});


test('writer border selection leaves Right to sheet navigation even with selected hidden text or an empty cell', () => {
  const {app}=createApp();app.isAutocompleteOpen=()=>false;
  for(const value of ['S','JS','']) {
    const input={value,selectionStart:0,selectionEnd:value.length,classList:{contains:()=>true}};
    assert.equal(app.isWriterRightExit({key:'ArrowRight',code:'ArrowRight'},input),false,'armed selection is not native text editing');
    input.classList.contains=()=>false;
    input.selectionStart=input.selectionEnd=value.length;
    assert.equal(app.isWriterRightExit({key:'ArrowRight'},input),true,'editing at the text end still commits and moves');
  }
});

test('bulk edits never replace newer input or preset changes made during an async save', async () => {
  for (const stage of ['backup', 'baseline', 'records']) {
    const {app,context,storage,queued}=createApp({'2026-10-04':[{name:'가상',part:'Lt. sh',memo:''}]},{part:['Lt. sh']});
    let resume, entered;
    const paused=new Promise(resolve=>{entered=resolve;});
    const method={backup:'persistTextEditBackup',baseline:'persistSyncBaselines',records:'persistDataStore'}[stage];
    const original=app[method].bind(app);
    let first=true;
    app[method]=async(...args)=>{
      if(first){first=false;entered();await new Promise(resolve=>{resume=resolve;});}
      return original(...args);
    };
    const edit=app.renameAutocompleteValue('part','Lt. sh','Lt. Sh');
    await paused;
    app.dataStore['2026-10-04'][0].memo='저장 중 새 입력';
    app.dataStore['2026-10-05']=[{name:'새 가상환자'}];
    app.syncBaselines.set('2026-10-05',[{name:'기준'}]);
    app.pendingSyncDates.add('2026-10-05');
    context.getPresets().part.push('새 후보');
    resume();
    await assert.rejects(edit,/작업 중.*변경/);
    assert.equal(app.dataStore['2026-10-04'][0].part,'Lt. sh',stage);
    assert.equal(app.dataStore['2026-10-04'][0].memo,'저장 중 새 입력',stage);
    assert.equal(app.dataStore['2026-10-05'][0].name,'새 가상환자',stage);
    assert.deepEqual(Array.from(context.getPresets().part),['Lt. sh','새 후보']);
    assert.equal(app.pendingSyncDates.has('2026-10-05'),true);
    assert.equal(queued.length,0);
    if(stage!=='backup'){
      assert.equal(JSON.parse(storage.get('PT_APP_DATA_STORAGE_V1'))['2026-10-04'][0].memo,'저장 중 새 입력');
      assert.equal(JSON.parse(storage.get('PT_SYNC_BASELINES'))['2026-10-05'][0].name,'기준');
    }
  }
});

test('bulk history source rebases each date once without deep-cloning unchanged rows', async () => {
  const {app}=createApp({'2026-10-03':[{name:'가상',part:'다른 문구'}],'2026-10-04':[{part:'Lt. sh'}]});
  app.cloudSearchHistory=JSON.parse(JSON.stringify(app.dataStore));
  app.syncBaselines=new Map(Object.entries(JSON.parse(JSON.stringify(app.dataStore))));
  app.pendingSyncDates.add('2026-10-04');
  const merge=app.mergeCloudRows.bind(app);let calls=0;
  app.mergeCloudRows=(base,local,remote,options)=>{calls++;assert.equal(options?.readOnly,true);return merge(base,local,remote,options);};
  assert.equal(await app.renameAutocompleteValue('part','Lt. sh','Lt. Sh'),1);
  assert.equal(calls,2);
  assert.equal(app.cloudSearchHistory['2026-10-03'][0].part,'다른 문구');
});

test('retry-queue storage failure restores original disk records before reporting a bulk-edit failure', async () => {
  const {app,storage,context,queued}=createApp({'2026-10-04':[{name:'가상',memo:'기존'}]});
  const original=context.localStorage.setItem;
  context.localStorage.setItem=(key,value)=>{if(key==='PT_PENDING_DATES')throw new Error('queue quota');return original(key,value);};
  await assert.rejects(app.renameAutocompleteValue('memo','기존','수정'),/queue quota/);
  assert.equal(app.dataStore['2026-10-04'][0].memo,'기존');
  assert.equal(JSON.parse(storage.get('PT_APP_DATA_STORAGE_V1'))['2026-10-04'][0].memo,'기존');
  assert.equal(app.pendingSyncDates.size,0);
  assert.equal(queued.length,0);
});

test('a completed no-match edit leaves a newer cell editor and manager context intact', async () => {
  const {app}=createApp();
  const originalContext={colKey:'part',items:['기존'],hidden:[]};
  const newContext={colKey:'part',items:['다른 후보'],hidden:[]};
  app.autocompleteManagerContext=originalContext;
  app.getAutocompleteValueFormatting=()=>({});
  app.openPresetTextColorEditor=async()=>({value:'수정'});
  app.renameAutocompleteValue=async()=>{app.autocompleteManagerContext=newContext;return 0;};
  app.isEditingCell=()=>true;
  let renders=0,closed=0;
  app.renderTable=()=>{renders++;};app.closeAutocompleteMenu=()=>{closed++;};
  app.showSaveIndicator=()=>{};app.renderQuickChips=()=>{};app.updateSidebarStats=()=>{};
  app.setAutocompleteValueColor=()=>{throw Error('must not overwrite newer manager');};
  const input={value:'기존',blur(){throw Error('must not blur newer editor');}};
  await app.editAutocompleteValue('part','기존',input);
  assert.equal(renders,0);assert.equal(closed,0);assert.equal(input.value,'기존');
  assert.equal(app.autocompleteManagerContext,newContext);assert.equal(app.autocompleteRenameBusy,false);
});

test('bulk rebasing preserves pending local deletions when no merge baseline exists', async () => {
  const {app}=createApp({'2026-10-04':[]});
  app.cloudSearchHistory={'2026-10-04':[{name:'가상',part:'기존'}]};
  app.pendingSyncDates.add('2026-10-04');
  assert.equal(await app.renameAutocompleteValue('part','기존','수정'),0);
  assert.equal(app.dataStore['2026-10-04'].length,0);
});

test('a later unchanged autosave cannot silently supersede an unpublished bulk-edit disk snapshot', async()=>{
  for(const stage of ['persistDataStore','persistSyncBaselines']) {
    const {app}=createApp({'2026-10-04':[{name:'가상',memo:'기존'}]});
    app._recordsOnDisk=true;app._baselinesOnDisk=true;const disk=new Map();
    app.syncStateDisk=async(key,value)=>{if(value!==undefined)disk.set(key,value);return disk.get(key);};
    app.persistTextEditBackup=async()=>{};
    const persist=app[stage].bind(app);let raced=false;
    app[stage]=(...args)=>{
      const pending=persist(...args);
      if(args[0]!==undefined&&!raced){raced=true;void Promise.resolve().then(()=>persist());}
      return pending;
    };
    await assert.rejects(app.renameAutocompleteValue('memo','기존','수정'),/작업 중.*변경/);
    assert.equal(app.dataStore['2026-10-04'][0].memo,'기존');
    assert.equal(JSON.parse(disk.get('records'))['2026-10-04'][0].memo,'기존');
    assert.equal(app.pendingSyncDates.size,0);
  }
});

test('bulk history edits still change all matching records while preserving the other configured candidate style',async()=>{
  const rows=[
    {name:'가상1',memo:'같은문구',_textColors:{memo:'#0000ff'},_textStyles:{memo:{fontWeight:400}}},
    {name:'가상2',memo:'같은문구',_textColors:{memo:'#ff0000'},_textStyles:{memo:{fontWeight:700}}},
  ];
  const {app}=createApp({'2026-10-04':rows},{memo:['같은문구']});
  app.setAutocompleteValueColor('memo','같은문구','#0000ff',null,400);
  const red=app.makePresetCandidate('같은문구',{color:'#ff0000',fontWeight:700,richText:null});
  app.storePresetCandidates('memo',['같은문구',red]);
  assert.equal(await app.renameAutocompleteValue('memo',red,'같은문구','#00ff00',null,600),2);
  assert.equal(app.getCellFormatting(app.dataStore['2026-10-04'][0],'memo','color'),'#00ff00');
  assert.equal(app.getCellFormatting(app.dataStore['2026-10-04'][0],'memo','fontWeight'),600);
  assert.equal(app.getCellFormatting(app.dataStore['2026-10-04'][1],'memo','color'),'#00ff00');
  const variants=app.getPresetCandidates('memo');assert.equal(variants.length,2);
  assert.equal(app.getAutocompleteValueFormatting('memo',variants[0]).color,'#0000ff');
  assert.equal(app.getAutocompleteValueFormatting('memo',variants[1]).color,'#00ff00');
});

test('bulk phrase editing carries underline and highlight into prior records and plain preset metadata',async()=>{
  const {app}=createApp({'2026-10-04':[{memo:'La/mw'}],'2026-10-03':[{memo:'La/mw'}]},{memo:['La/mw']});
  const rich={text:'La/MW',colors:Array(5).fill(null),styles:Array.from({length:5},()=>({highlight:'#ffff00',underline:{style:'wavy',color:null,thickness:1.5}}))};
  assert.equal(await app.renameAutocompleteValue('memo','La/mw','La/MW',null,rich,500),2);
  for(const rows of Object.values(app.dataStore)) assert.deepEqual(JSON.parse(JSON.stringify(rows[0]._richText.memo)),rich);
  assert.deepEqual(JSON.parse(JSON.stringify(app.getAutocompleteValueFormatting('memo','La/MW').richText)),rich);
});

test('a global preset manager immediately refreshes after a prior-record format edit',async()=>{
  const {app}=createApp({'2026-10-04':[{memo:'문구'}]}, {memo:['문구']});
  app.openPresetTextColorEditor=async()=>({value:'수정',color:null,fontWeight:500,richText:null});
  app.isEditingCell=()=>false;app.elPresetManagerModal={style:{display:'flex'}};app.activePresetTab='memo';
  app.renderTable=app.closeAutocompleteMenu=app.renderQuickChips=app.updateSidebarStats=app.showSaveIndicator=()=>{};
  let renders=0;app.renderPresetManagerList=()=>{renders++;};
  await app.editAutocompleteValue('memo','문구',null);
  assert.equal(renders,1);assert.equal(app.getPresetManagerItems('memo')[0],'수정');
});

test('clipboard arrows ignore only the overlapping copy modifier press and preserve fresh edge shortcuts',()=>{
  for(const modifier of ['Control','Meta']) for(const key of ['ArrowUp','ArrowDown','ArrowLeft','ArrowRight']) {
    const {app,context}=createApp();const sent=[];
    context.KeyboardEvent=class{constructor(type,options){Object.assign(this,{type},options);}};
    const sheet={dispatchEvent:event=>sent.push(event)};
    app.elSheetContainer=sheet;app.clipboardSelection={date:app.currentDate};app.clipboardArrowModifierHandoff=true;
    const event={key,code:key,target:sheet,ctrlKey:modifier==='Control',metaKey:modifier==='Meta',
      preventDefault(){this.prevented=true;},stopPropagation(){this.stopped=true;}};
    assert.equal(app.handleClipboardArrowHandoff(event),true);
    assert.equal(sent[0].key,key);assert.equal(Boolean(sent[0].ctrlKey||sent[0].metaKey),false);
    assert.equal(event.prevented,true);assert.equal(event.stopped,true);
    assert.equal(app.handleClipboardArrowHandoff({...event,repeat:true}),true,'held arrows remain single-cell navigation');
    assert.equal(sent[1].repeat,true);
    assert.equal(app.handleClipboardArrowHandoff({...event,altKey:true}),false);
    assert.equal(app.handleClipboardArrowHandoff({...event,target:{closest:()=>null}}),false,'other inputs keep their shortcuts');
    app.releaseHistorySearchKey({key:modifier});
    assert.equal(app.handleClipboardArrowHandoff(event),false,'modifier released');
    app.clipboardArrowModifierHandoff=true;
    app.handleClipboardArrowHandoff({key:modifier});
    assert.equal(app.handleClipboardArrowHandoff(event),false,'fresh modifier press is deliberate');
    app.clipboardArrowModifierHandoff=true;app.clipboardSelection=null;
    assert.equal(app.handleClipboardArrowHandoff(event),false,'no clipboard selection');
  }
});

test('rapid modifier re-press after paste advances one cell without taking over deliberate navigation', () => {
  const { app, context } = createApp();
  let now = 1000;
  context.Date = { now: () => now };
  context.KeyboardEvent = class { constructor(type, options) { Object.assign(this, { type }, options); } };
  const sent = [];
  const sheet = app.elSheetContainer = { dispatchEvent: event => sent.push(event) };
  app.isEditingCell = () => false;
  const cell = app.activeCell = { rowIdx: 7, colKey: 'gender' };
  for (const modifier of ['Control','Meta']) for (const key of ['ArrowUp','ArrowDown','ArrowLeft','ArrowRight']) {
    const arrow = { key, target: sheet, ctrlKey: modifier==='Control', metaKey: modifier==='Meta',
      preventDefault() {}, stopPropagation() {} };
    const prepare = (pasteAge=80, modifierAge=25) => {
      app.releaseHistorySearchKey({ key: modifier });
      app.recentPasteNavigation = { date: app.currentDate, cell, at: now-pasteAge };
      now -= modifierAge;
      app.handleClipboardArrowHandoff({ key: modifier });
      now += modifierAge;
    };
    prepare();
    assert.equal(app.handleClipboardArrowHandoff(arrow), true);
    assert.equal(sent.at(-1).key, key);
    assert.equal(app.handleClipboardArrowHandoff({ ...arrow, repeat: true }), true);
    prepare(600);
    assert.equal(app.handleClipboardArrowHandoff(arrow), false, 'pause after paste');
    prepare(300,200);
    assert.equal(app.handleClipboardArrowHandoff(arrow), false, 'deliberately held modifier');
    prepare();
    assert.equal(app.handleClipboardArrowHandoff({ ...arrow, shiftKey: true }), false, 'range selection');
    prepare();
    app.activeCell = { ...cell };
    assert.equal(app.handleClipboardArrowHandoff(arrow), false, 'new selection');
    app.activeCell = cell;
    prepare();
    app.handleClipboardArrowHandoff({ key: 'Escape' });
    assert.equal(app.handleClipboardArrowHandoff(arrow), false, 'intervening key');
  }
  assert.equal(sent.length, 16);
});

test('manual writer Up and Down exit and move the selection border even while IME reports composition, preserving picker navigation', () => {
  const {app}=createApp();
  let armed=false,open=false;
  app.isAutocompleteOpen=()=>open;
  const input={classList:{contains:()=>armed}};
  for(const code of ['ArrowUp','ArrowDown']) {
    for(const event of [{key:code,code},{key:'Process',code,isComposing:true,keyCode:229}]) {
      assert.equal(app.isWriterVerticalExit(event,input),true);
      for(const modifier of ['ctrlKey','metaKey','altKey','shiftKey'])
        assert.equal(app.isWriterVerticalExit({...event,[modifier]:true},input),false);
    }
  }
  armed=true;
  assert.equal(app.isWriterVerticalExit({key:'ArrowDown'},input),false);
  armed=false;open=true;
  assert.equal(app.isWriterVerticalExit({key:'ArrowDown'},input),false);
});

test('gender picker confirms F via NumpadEnter and IME Process/Unidentified and targets the live cell if re-rendered', () => {
  const { app, context } = createApp({ '2026-10-04': [{ name: '가상환자', gender: '' }] });
  context.document = { activeElement: null, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] };
  const detachedCell = { isConnected: false };
  const liveSpan = { textContent: '' };
  const liveCell = {
    isConnected: true,
    classList: { toggle() {}, add() {}, remove() {} },
    querySelector(selector) { return selector === '.cell-gender-text' ? liveSpan : null; },
  };
  app.elTableBody = {
    querySelector(selector) {
      return selector === '[data-row="0"][data-col="gender"]' ? liveCell : null;
    },
  };
  app.elSheetContainer = { focus() {} };
  const applied = [];
  app.setGenderValue = (rowIdx, val, target) => {
    applied.push({ rowIdx, val, target });
    app.getCurrentRows()[rowIdx].gender = val;
    target.querySelector('.cell-gender-text').textContent = val;
  };
  app.closeGenderDropdown = () => { app.genderPickerState = null; };
  app.selectAutocompleteRightCell = () => {};
  app.focusSelectedCellEditor = () => {};

  for (const confirmEvent of [
    { key: 'NumpadEnter', code: 'NumpadEnter' },
    { key: 'Process', code: 'NumpadEnter', isComposing: true },
    { key: 'Unidentified', code: 'Enter' },
  ]) {
    app.getCurrentRows()[0].gender = '';
    liveSpan.textContent = '';
    app.genderPickerState = {
      rowIdx: 0,
      cellElement: detachedCell,
      items: [{ val: 'M' }, { val: 'F' }, { val: '' }],
      selectedIndex: 0,
    };
    app.renderGenderPickerSelection = () => {};
    let prevented = 0;
    let stopped = 0;
    app.handleGenderPickerKeyDown({
      key: 'ArrowDown',
      code: 'ArrowDown',
      preventDefault() { prevented++; },
      stopImmediatePropagation() { stopped++; },
    });
    assert.equal(app.genderPickerState.selectedIndex, 1);

    app.handleGenderPickerKeyDown({
      ...confirmEvent,
      preventDefault() { prevented++; },
      stopImmediatePropagation() { stopped++; },
    });
    assert.equal(prevented, 2);
    assert.equal(stopped, 2);
    assert.equal(app.genderPickerState, null);
    assert.equal(app.getCurrentRows()[0].gender, 'F');
    assert.equal(liveSpan.textContent, 'F');
    assert.equal(applied.at(-1).target, liveCell);
  }
});

test('open gender picker defers cloud pull, records undo, and marks pendingSyncDates before async persist completes', async () => {
  const storage = new Map();
  const makeEl = (tag = 'div') => {
    const el = {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      children: [],
      style: {},
      classList: { toggle() {}, add() {}, remove() {} },
      setAttribute() {},
      addEventListener() {},
      appendChild(child) { el.children.push(child); return child; },
      querySelector(selector) {
        if (selector === '.cell-gender-text') {
          return el.children.find(c => String(c.className).includes('cell-gender-text')) || null;
        }
        return null;
      },
    };
    return el;
  };
  const menuEl = { isConnected: true };
  const context = vm.createContext({
    window: { addEventListener() {} },
    document: {
      activeElement: null,
      getElementById: (id) => (id === 'genderPickerMenu' && app?.genderPickerState ? menuEl : null),
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: makeEl,
    },
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(require('./helpers/load-app-source.cjs') + '\nglobalThis.App = PTApp;', context);
  const app = Object.create(context.App.prototype);
  let resolvePersist;
  const persistPromise = new Promise(resolve => { resolvePersist = resolve; });
  Object.assign(app, {
    dataStore: { '2026-10-04': [{ name: '가상환자', gender: '' }] },
    cloudSearchHistory: {},
    currentDate: '2026-10-04',
    syncBaselines: new Map(),
    pendingSyncDates: new Set(),
    activePushes: new Set(),
    editHistory: new Map(),
    elFormulaInput: { value: '' },
    elSearchInput: { value: '' },
    elSheetContainer: { focus() {} },
    supabaseClient: {
      from() {
        return {
          select() { return this; },
          eq() { return this; },
          async maybeSingle() {
            return { data: { data: [{ name: '가상환자', gender: '' }], updated_at: '2026-10-04T01:00:00Z' }, error: null };
          },
        };
      },
    },
    isUserSignedIn: () => true,
    showSaveIndicator() {},
    updateSidebarStats() {},
    persistDataStore: () => persistPromise,
    scheduleSupabaseSync() {},
    closeGenderDropdown() { this.genderPickerState = null; },
    focusCell() {},
  });

  const liveCell = makeEl('td');
  const liveSpan = makeEl('span');
  liveSpan.className = 'cell-gender-text';
  liveCell.appendChild(liveSpan);
  liveCell.isConnected = true;
  app.elTableBody = {
    querySelector(selector) {
      return selector === '[data-row="0"][data-col="gender"]' ? liveCell : null;
    },
  };

  let renders = 0;
  app.renderTable = () => { renders++; };
  app.selectAutocompleteRightCell = () => {};
  app.focusSelectedCellEditor = () => {};
  app.genderPickerState = {
    rowIdx: 0,
    cellElement: liveCell,
    items: [{ val: 'M' }, { val: 'F' }, { val: '' }],
    selectedIndex: 1,
  };

  assert.equal(app.isEditingCell(), false);
  assert.equal(app.isCellInteractionActive(), true);

  await app.pullFromCloud('2026-10-04');
  assert.equal(app.cloudPullDeferred, true);
  assert.equal(renders, 0);

  app.captureHistory();
  const undoBefore = app.getEditHistory().undo.length;
  app.handleGenderPickerKeyDown({
    key: 'Enter',
    code: 'Enter',
    preventDefault() {},
    stopImmediatePropagation() {},
  });

  assert.equal(app.dataStore['2026-10-04'][0].gender, 'F');
  assert.equal(liveCell.querySelector('.cell-gender-text')?.textContent, 'F');
  assert.equal(app.pendingSyncDates.has('2026-10-04'), true, 'date marked pending synchronously before persist resolves');
  assert.equal(app.getEditHistory().undo.length, undoBefore + 1, 'undo captured for gender confirm');

  await app.pullFromCloud('2026-10-04');
  assert.equal(app.dataStore['2026-10-04'][0].gender, 'F', 'in-flight persist prevents stale pull overwrite');

  resolvePersist();
  await persistPromise;
});


