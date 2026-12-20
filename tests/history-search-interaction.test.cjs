const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

function createApp(rows = []) {
  const context = vm.createContext({
    window: { addEventListener() {} },
    document: { activeElement: null, querySelectorAll: () => [], getElementById: () => null },
    setTimeout: fn => fn(), clearTimeout, alert() {},
  });
  vm.runInContext(require('./helpers/load-app-source.cjs') + '\nglobalThis.App = PTApp;', context);
  const app = Object.create(context.App.prototype);
  Object.assign(app, {
    currentDate: '2026-10-04', dataStore: {'2026-10-04':rows}, activeCell: { rowIdx: 0, colKey: 'name' },
    elSearchInput: { value: '' }, elTableBody: { querySelector: () => ({}) },
    elSheetContainer: { focus() {} },
    historyApplyTarget: { date: '2026-10-04', rows, row: rows[0], rowIdx: 0, colKey: 'name' },
  });
  app.getCurrentRows = () => rows;
  for (const key of ['saveDataStore', 'renderTable', 'clearHeaderSelections', 'selectCell', 'showSaveIndicator', 'focusSelectedCellEditor']) app[key] = () => {};
  return { app, context };
}

function createSearchPrompt(storage = new Map()) {
  const { app, context } = createApp([{}]);
  const events = {}, windowEvents = {};
  const header = { addEventListener: (name, fn) => { events[name] = fn; },
    setPointerCapture() {}, classList: { add() {}, remove() {} } };
  const card = { style: {}, querySelector: () => header,
    getBoundingClientRect: () => ({ left: parseFloat(card.style.left) || 380,
      top: parseFloat(card.style.top) || 300, width: 240, height: 130 }) };
  context.window.innerWidth = 1000; context.window.innerHeight = 800;
  context.window.addEventListener = (name, fn) => { windowEvents[name] = fn; };
  context.localStorage = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) };
  app.elSearchPromptModal = { style: {}, querySelector: () => card };
  app.elSearchPromptInput = { value: '', focus() {}, select() {} };
  app.updateSearchPromptAutocomplete = app.closeSearchPromptAutocomplete = () => {};
  app.initSearchPromptDrag();
  const move = (left, top) => {
    const rect = card.getBoundingClientRect();
    events.pointerdown({ button: 0, pointerId: 1, clientX: rect.left + 20, clientY: rect.top + 10,
      target: { closest: () => null }, preventDefault() {} });
    events.pointermove({ pointerId: 1, clientX: left + 20, clientY: top + 10 });
    events.pointerup();
  };
  return { app, context, card, storage, events, windowEvents, move };
}

test('opening the prompt focuses once before rapid typing and never selects new text later', () => {
  const {app,context}=createSearchPrompt();
  const timers=new Map();let id=0,focused=0,selected=0,queries=[];
  context.setTimeout=fn=>{timers.set(++id,fn);return id;};context.clearTimeout=id=>timers.delete(id);
  app.elSearchPromptInput.focus=()=>focused++;
  app.elSearchPromptInput.select=()=>selected++;
  app.updateSearchPromptAutocomplete=()=>queries.push(app.elSearchPromptInput.value);
  app.openSearchPromptModal(0,'');
  assert.equal(focused,1);assert.equal(selected,1);
  for(const value of ['ㄱ','기','김','김가상']) { app.elSearchPromptInput.value=value;app.queueSearchPromptAutocomplete(); }
  for(const fn of timers.values())fn();
  assert.deepEqual(queries,['김가상']);
  assert.equal(selected,1);assert.equal(app.elSearchPromptInput.value,'김가상');
});

test('editing a pending prompt query cancels the stale result and allows a fresh submission', async () => {
  const {app,context}=createSearchPrompt();context.setTimeout=()=>1;
  app.openSearchPromptModal(0,'이전');
  let finish;app.preparePatientHistorySearch=()=>new Promise(resolve=>{finish=resolve;});
  app.searchAllDates=()=>assert.fail('old query must not replace the newly typed query');
  const pending=app.submitSearchPrompt();
  assert.equal(app.searchPromptSubmitting,true);
  app.elSearchPromptInput.value='새 검색';app.queueSearchPromptAutocomplete();
  assert.equal(app.searchPromptSubmitting,false);
  finish({exists:true,searchStore:{}});await pending;
  assert.equal(app.elSearchPromptModal.style.display,'flex');
  let searched;app.preparePatientHistorySearch=()=>({exists:true,searchStore:{}});
  app.searchAllDates=q=>{searched=q;};await app.submitSearchPrompt();
  assert.equal(searched,'새 검색');
});


test('a late direct search cannot replace a new prompt or a different date', async () => {
  for (const action of ['prompt', 'date']) for (const exists of [true, false]) {
    const { app } = createSearchPrompt();
    let finish;
    app.preparePatientHistorySearch = () => new Promise(resolve => { finish = resolve; });
    app.searchAllDates = app.showSearchNotFoundModal = () => assert.fail('stale lookup must not render');
    const pending = app.searchPatientHistory('이전 검색', 0);
    if (action === 'prompt') app.openSearchPromptModal(0, '새 검색');
    else app.currentDate = '2026-10-05';
    finish({ searchStore: {}, exists });
    assert.equal(await pending, false);
    if (action === 'prompt') {
      assert.equal(app.elSearchPromptModal.style.display, 'flex');
      assert.equal(app.elSearchPromptInput.value, '새 검색');
    }
  }
});

test('direct search rejection reports once, permits retry and ignores stale errors', async () => {
  const { app } = createSearchPrompt();
  let notices = 0, searches = 0;
  app.showSaveIndicator = () => { notices++; };
  app.showSearchNotFoundModal = () => assert.fail('failed lookup is not an empty result');
  app.searchAllDates = () => { searches++; };
  app.preparePatientHistorySearch = async () => { throw Error('lookup failed'); };
  assert.equal(await app.searchPatientHistory('가상', 0), false);
  assert.equal(notices, 1);
  app.preparePatientHistorySearch = () => ({ searchStore: {}, exists: true });
  assert.equal(await app.searchPatientHistory('가상', 0), true);
  assert.equal(searches, 1);
  let fail;
  app.preparePatientHistorySearch = () => new Promise((_, reject) => { fail = reject; });
  const pending = app.searchPatientHistory('이전', 0);
  app.openSearchPromptModal(0, '새 검색'); fail(Error('late failure'));
  assert.equal(await pending, false);
  assert.equal(notices, 1);
  assert.equal(app.elSearchPromptModal.style.display, 'flex');
});

test('search prompt remembers a dragged location after closing and after restarting the app', () => {
  const first = createSearchPrompt();
  first.app.openSearchPromptModal(0, '가상환자');
  assert.equal(first.card.style.position, '');
  let autocompleteMoves = 0;
  first.app._searchPromptACPosition = () => autocompleteMoves++;
  first.move(125, 210);
  assert.equal(autocompleteMoves, 1);
  assert.deepEqual(JSON.parse(first.storage.get('PT_SEARCH_PROMPT_POSITION')), { left: 125, top: 210 });
  first.app.closeSearchPromptModal();
  first.app.openSearchPromptModal(0, '');
  assert.equal(first.card.style.left, '125px');
  assert.equal(first.card.style.top, '210px');
  const restarted = createSearchPrompt(first.storage);
  restarted.app.openSearchPromptModal(0, '');
  assert.equal(restarted.card.style.left, '125px');
  assert.equal(restarted.card.style.top, '210px');
});

test('search prompt clamps restored and resized locations without losing the preferred location', () => {
  const fixture = createSearchPrompt();
  fixture.app.openSearchPromptModal(0, '');
  fixture.move(700, 620);
  fixture.app.closeSearchPromptModal();
  fixture.context.window.innerWidth = 390; fixture.context.window.innerHeight = 400;
  fixture.app.openSearchPromptModal(0, '');
  assert.equal(fixture.card.style.left, '142px');
  assert.equal(fixture.card.style.top, '262px');
  fixture.context.window.innerWidth = 320; fixture.context.window.innerHeight = 300;
  fixture.windowEvents.resize();
  assert.equal(fixture.card.style.left, '72px');
  assert.equal(fixture.card.style.top, '162px');
  fixture.app.closeSearchPromptModal();
  fixture.context.window.innerWidth = 1000; fixture.context.window.innerHeight = 800;
  fixture.app.openSearchPromptModal(0, '');
  assert.equal(fixture.card.style.left, '700px');
  assert.equal(fixture.card.style.top, '620px');
});

test('invalid or unavailable position storage never prevents opening or moving search', () => {
  for (const saved of ['broken json', '{"left":null,"top":20}', '{"left":"100","top":20}']) {
    const fixture = createSearchPrompt(new Map([['PT_SEARCH_PROMPT_POSITION', saved]]));
    fixture.app.openSearchPromptModal(0, '');
    assert.equal(fixture.card.style.position, '');
    fixture.move(-100, -100);
    assert.equal(fixture.card.style.left, '8px');
    assert.equal(fixture.card.style.top, '8px');
  }
  const fixture = createSearchPrompt();
  fixture.context.localStorage = { getItem() { throw Error('blocked'); }, setItem() { throw Error('blocked'); } };
  fixture.app.openSearchPromptModal(0, '');
  fixture.move(90, 110);
  fixture.app.closeSearchPromptModal();
  fixture.app.openSearchPromptModal(0, '');
  assert.equal(fixture.card.style.left, '90px');
  assert.equal(fixture.card.style.top, '110px');
});

test('clicking the search header without dragging does not save a position', () => {
  const fixture = createSearchPrompt();
  fixture.app.openSearchPromptModal(0, '');
  fixture.events.pointerdown({ button: 0, pointerId: 1, clientX: 400, clientY: 310,
    target: { closest: () => null }, preventDefault() {} });
  fixture.events.pointerup();
  assert.equal(fixture.storage.size, 0);
});

test('Ctrl and Cmd minus retain the single selected cell column after rendering its replacement row', () => {
  for (const modifier of ['ctrlKey','metaKey']) for (const colKey of ['no','chartNo','name','memo','specialNote']) {
    const rows = [{name:'첫행'},{name:'삭제행'},{name:'다음행'}];
    const {app,context} = createApp(rows);
    app.activeCell = {rowIdx:1,colKey};
    let rendered=false, prevented=false, stopped=false, focused=false, committed=false;
    const cell={};
    context.document.activeElement={matches:()=>true,blur(){committed=true;}};
    app.renderTable=()=>{assert.equal(committed,true);rendered=true;};
    app.elTableBody.querySelector=selector=>{
      assert.equal(rendered,true);assert.equal(selector,`[data-row="1"][data-col="${colKey}"]`);return cell;
    };
    app.selectCell=(rowIdx,colKey,element)=>{assert.equal(element,cell);app.activeCell={rowIdx,colKey};};
    app.elSheetContainer.focus=()=>{focused=true;};
    assert.equal(app.handleRowDeleteShortcut({key:'-',code:'Minus',[modifier]:true,
      preventDefault(){prevented=true;},stopPropagation(){stopped=true;}}),true);
    assert.equal(rows[1].name,'다음행');
    assert.deepEqual(app.activeCell,{rowIdx:1,colKey});
    assert.equal(prevented&&stopped&&focused,true);
  }
});

test('row deletion keeps No. as the destination for multiple selected cells', () => {
  const {app}=createApp([{name:'유지'},{name:'삭제'},{name:'다음'}]);
  app.activeCell={rowIdx:1,colKey:'name'};
  app.selectedRange={minRow:1,maxRow:1,minCol:3,maxCol:4};
  let target;
  app.deleteRowAt=(row,colKey)=>{target={row,colKey};};
  app.handleRowDeleteShortcut({ctrlKey:true,key:'-',preventDefault(){},stopPropagation(){}});
  assert.deepEqual(target,{row:1,colKey:'no'});
});

test('deleting a row range selects No. at the first deleted row and clamps at the remaining last row', () => {
  for (const [length,minRow,maxRow,expected] of [[120,4,6,4],[123,120,122,119]]) {
    const rows=Array.from({length},(_,i)=>({name:String(i)}));
    const {app}=createApp(rows);
    app.selectedRowRange={minRow,maxRow};
    app.elTableBody.querySelector=selector=>{assert.equal(selector,`[data-row="${expected}"][data-col="no"]`);return {};};
    app.selectCell=(rowIdx,colKey)=>{app.activeCell={rowIdx,colKey};};
    app.deleteRowAt(minRow);
    assert.deepEqual(app.activeCell,{rowIdx:expected,colKey:'no'});
    assert.equal(app.selectedRowRange,null);
    assert.equal(rows.length,120);
    if(minRow===4)assert.equal(rows[4].name,'7');
  }
});

test('history range paste hands all four arrows to the pasted current-date cells', async () => {
  const rows = Array.from({ length: 10 }, () => ({}));
  const { app } = createApp(rows);
  const source = { startRow: 0, endRow: 1, minRow: 0, maxRow: 1, startCol: 3, endCol: 4, minCol: 3, maxCol: 4 };
  app.crossDateSelection = source;
  app.crossDateResults = [{ name: '복사환자' }, { name: '다음환자' }];
  app.elSearchInput.value = '복사환자';
  app.activeCell = { rowIdx: 4, colKey: 'name' };
  app.selectedRange = null;
  app.clipboardBuffer = '복사환자\t목\n다음환자\t허리';
  app.clipboardSelection = { ...source, kind: 'history' };
  app.elTableBody = { querySelector: () => ({}), querySelectorAll: () => [] };
  app.elSheetContainer.scrollTop = 240;
  app.renderClipboardSelection = () => {};
  let highlighted;
  app.renderCrossDateSelectionHighlight = () => { highlighted = app.crossDateSelection; };
  app.selectCell = (rowIdx, colKey) => { app.activeCell = { rowIdx, colKey }; };
  app.updateRangeSelection = () => {
    app.selectedRange = { minRow: 4, maxRow: 5, minCol: 3, maxCol: 4 };
  };
  app.ensureCurrentCellVisible = () => {};
  await app.pasteSelection(app.clipboardBuffer);
  assert.equal(rows[4].name, '복사환자');
  assert.equal(rows[5].part, '허리');
  assert.equal(highlighted, undefined, 'completed paste must not repaint the history selection');
  assert.equal(app.isCrossDateRowSelected, false);
  assert.equal(app.crossDateSelection, null);
  assert.equal(app.elSheetContainer.scrollTop, 240);
  for (const [key, rowIdx, colKey] of [
    ['ArrowDown', 5, 'name'], ['ArrowUp', 4, 'name'],
    ['ArrowRight', 4, 'part'], ['ArrowLeft', 4, 'name'],
  ]) {
    app.handleGlobalKeyDown({ key, target: { tagName: 'DIV', closest: () => null }, preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(app.activeCell, { rowIdx, colKey });
    assert.equal(app.crossDateSelection, null);
  }
});

test('holding Left moves the current cell through every column to No. and Right repeats still work', () => {
  const { app, context } = createApp([{}, {}, {}]);
  context.document.querySelector = () => null;
  const keys = ['no', 'gender', 'chartNo', 'name', 'part', 'prescription', 'extra', 'writer', 'memo', 'specialNote'];
  app.activeCell = { rowIdx: 1, colKey: 'specialNote' };
  app.elTableBody = { querySelector: () => ({}) };
  app.selectCell = (rowIdx, colKey) => { app.activeCell = { rowIdx, colKey }; };
  app.ensureCurrentCellVisible = () => {};
  const target = { tagName: 'DIV', closest: () => null };
  for (let i = 0; i < 12; i++) {
    app.handleGlobalKeyDown({ key: 'ArrowLeft', code: 'ArrowLeft', repeat: i > 0, target, preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(app.activeCell, { rowIdx: 1, colKey: keys[Math.max(0, 8 - i)] });
  }
  for (let i = 0; i < 9; i++) {
    app.handleGlobalKeyDown({ key: 'ArrowRight', code: 'ArrowRight', repeat: i > 0, target, preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(app.activeCell, { rowIdx: 1, colKey: keys[i + 1] });
  }
});

test('row-header Ctrl/Cmd+Down keeps row selection on the last actual record, independent of copied columns', () => {
  for (const modifier of ['ctrlKey', 'metaKey']) for (const lastCol of [9, 10]) {
    const rows = [{ no: '3', chartNo: '1', name: '첫 환자' }, {}, { name: '마지막 환자' }, {}, {}];
    const { app } = createApp(rows);
    app.activeCell = null;
    app.selectedRowRange = { minRow: 0, maxRow: 1 };
    app.selectedRange = { minRow: 0, maxRow: 1, minCol: 0, maxCol: lastCol };
    app.clipboardSelection = { date: app.currentDate, minCol: 2, maxCol: 5 };
    let selected, scrolled = 0, prevented = 0;
    const tr = { style: { display: 'none' } };
    app.elTableBody.querySelector = () => ({ closest: () => tr, scrollIntoView() { scrolled++; } });
    app.selectCell = () => assert.fail('row selection must remain a row selection');
    app.selectRowRange = (...args) => { selected = args; };
    const event = { key: 'ArrowDown', [modifier]: true, target: { tagName: 'DIV' }, preventDefault() { prevented++; } };
    app.handleGlobalKeyDown(event);
    assert.deepEqual(selected, [2, 2, lastCol]);
    assert.equal(tr.style.display, '');
    assert.equal(scrolled, 1);
    rows[2] = {};
    app.handleGlobalKeyDown(event);
    assert.deepEqual(selected, [0, 0, lastCol]);
    rows[0] = {};
    app.handleGlobalKeyDown(event);
    assert.deepEqual(selected, [0, 0, lastCol]);
    assert.equal(prevented, 3);
  }
});

test('Ctrl/Cmd+Down uses the last patient for row, cell, range and column selections regardless of default row count', () => {
  for (const modifier of ['ctrlKey','metaKey']) for (const count of [80,120,180]) for (const mode of ['row','cell','range','column']) {
    const rows=Array.from({length:count},()=>({writer:'S',memo:'미리 입력'}));
    rows[5].name='첫 환자';rows[31].name='마지막 성함';rows[42].chartNo='00999';
    rows[count-1].name='　 ';
    const {app}=createApp(rows);let selected,scrolled=0;
    app.clipboardSelection={date:app.currentDate,minCol:7,maxCol:9};
    if(mode==='row'){
      app.activeCell=null;app.selectedRowRange={minRow:1,maxRow:3};app.selectedRange={minRow:1,maxRow:3,minCol:0,maxCol:9};
      app.selectRowRange=(minRow,maxRow)=>{selected={minRow,maxRow};};
    }else if(mode==='column'){
      app.activeCell=null;app.selectedColumnRange={minCol:4,maxCol:4};app.selectedRange={minRow:0,maxRow:count-1,minCol:4,maxCol:4};
    }else{
      app.activeCell={rowIdx:2,colKey:'part'};
      app.selectedRange={minRow:2,maxRow:mode==='range'?8:2,minCol:4,maxCol:mode==='range'?8:4};
    }
    app.elTableBody.querySelector=()=>({closest:()=>({style:{}}),scrollIntoView(){scrolled++;}});
    app.ensureCurrentCellVisible=(cell,options)=>{
      assert.equal(options.center,true);
      assert.equal(options.viewportRatio,0.65);
      cell.scrollIntoView();
    };
    app.selectCell=(rowIdx,colKey)=>{selected={rowIdx,colKey};};
    app.handleGlobalKeyDown({key:'ArrowDown',[modifier]:true,target:{tagName:'DIV'},preventDefault(){}});
    assert.deepEqual(selected,mode==='row'?{minRow:42,maxRow:42}:{rowIdx:42,colKey:'part'},`${modifier}/${count}/${mode}`);
    assert.equal(scrolled,1);
  }
});

test('history Ctrl/Cmd+Down after copy or cut ignores prepared writer rows and selects the last patient', () => {
  for (const modifier of ['ctrlKey', 'metaKey']) for (const cut of [false, true]) {
    const rows = [{ name: '첫 환자' }, {}, { chartNo: 'LAST' }, { writer: 'J' }, { writer: 'S', memo: '미리 입력' }];
    const { app } = createApp(rows);
    app.crossDateSelection = { minRow: 0, maxRow: 0, minCol: 0, maxCol: 9 };
    app.clipboardSelection = { date: '2026-10-03', minRow: 0, maxRow: 0, minCol: 0, maxCol: 9 };
    app.pendingCut = cut ? { date: '2026-10-03', cells: [] } : null;
    let selected, scrolled = 0;
    app.ensureCurrentCellVisible = (cell, options) => {
      assert.equal(options.center, true);
      cell.scrollIntoView();
    };
    app.selectCell = (rowIdx, colKey) => { selected = { rowIdx, colKey }; };
    app.elTableBody.querySelector = () => ({ closest: () => ({ style: {} }), scrollIntoView() { scrolled++; } });
    app.handleGlobalKeyDown({ key: 'ArrowDown', [modifier]: true, target: { tagName: 'DIV' }, preventDefault() {} });
    assert.deepEqual(selected, { rowIdx: 2, colKey: 'no' });
    assert.equal(scrolled, 1);
    assert.equal(Boolean(app.pendingCut), cut);
    rows[2] = { writer: 'K' };
    app.jumpToLastRecord();
    assert.deepEqual(selected, { rowIdx: 0, colKey: 'no' });
  }
});

test('jumps place current cells at the requested viewport position below pinned headers', () => {
  for (const height of [500, 900]) for (const ratio of [0.5,0.65]) {
    const { app } = createApp();
    const top = 400, bottom = 100 + height;
    const container = {scrollTop: 0, clientHeight: height,
      getBoundingClientRect: () => ({top: 100}),
      querySelectorAll: () => [{getBoundingClientRect: () => ({top: 100, bottom: top, height: 300})}]};
    app.elSheetContainer = container;
    const cell = {scrollIntoView() {}, getBoundingClientRect: () => ({top: 1000 - container.scrollTop, bottom: 1030 - container.scrollTop})};
    app.ensureCurrentCellVisible(cell, {center: true,viewportRatio:ratio});
    const rect = cell.getBoundingClientRect();
    assert.equal((rect.top + rect.bottom) / 2, top+(bottom-top)*ratio);
  }
});

test('selected patient cells open a prefilled prompt with all text selected', () => {
  for (const colKey of ['name', 'chartNo', 'part']) for (const value of ['가상환자', '001234', 'T00411', ' 001234 ', '']) {
    const { app } = createApp([{ [colKey]: value }]);
    app.activeCell.colKey = colKey;
    let selected = false, focused = false;
    app.elSearchPromptModal = { style: {}, querySelector: () => null };
    app.elSearchPromptInput = { value: 'old', focus() { focused = true; }, select() { selected = true; } };
    app.closeSearchPromptAutocomplete = () => {};
    app.elSearchInput.value = 'old query';
    app.findActiveCell();
    assert.equal(app.elSearchPromptModal.style.display, 'flex');
    assert.equal(app.elSearchPromptInput.value, colKey === 'part' ? '' : value.trim());
    assert.equal(app.searchPromptTargetRowIdx, 0);
    assert.ok(selected && focused);
  }
});

test('Ctrl/Cmd+Up selects the newest history row in full from either a daily cell or row selection', () => {
  for (const modifier of ['ctrlKey', 'metaKey']) for (const rowSelected of [false, true]) {
    const { app } = createApp([{}, {}, { name: '가상환자' }]);
    app.activeCell = rowSelected ? null : { rowIdx: 2, colKey: 'name' };
    app.selectedRowRange = rowSelected ? { minRow: 2, maxRow: 2 } : null;
    app.isCrossDateRowSelected = true; // A previous history header selection may leave this flag set.
    app.selectedRange = rowSelected ? { minRow: 2, maxRow: 2, minCol: 0, maxCol: 9 } : null;
    let selected;
    app.elTableBody.querySelector = () => ({ closest: () => ({ style: {} }), scrollIntoView() {} });
    app.selectCell = (row, col) => { selected = ['cell', row, col]; };
    app.selectRowRange = (...args) => { selected = ['row', ...args]; };
    app.selectCrossDateCell = (...args) => { selected = ['history-cell', ...args]; };
    app.selectCrossDateRow = row => { selected = ['history-row', row]; };
    const event = { key: 'ArrowUp', [modifier]: true, target: { tagName: 'DIV' }, preventDefault() {} };
    app.handleGlobalKeyDown(event);
    assert.deepEqual(selected, rowSelected ? ['row', 0, 0, 9] : ['cell', 0, 'name']);
    app.crossDateResults = [{ _sourceDate: '2026-09-01' }, { _sourceDate: '2026-10-03' }, { _sourceDate: '2026-09-12' }];
    app.handleGlobalKeyDown(event);
    assert.deepEqual(selected, ['history-row', 1]);
  }
});

test('row-header Ctrl/Cmd+Up reveals the first row below fixed column headers', () => {
  for (const modifier of ['ctrlKey', 'metaKey']) for (const endRow of [40, 45]) {
    const { app } = createApp(Array.from({length:120},()=>({})));
    app.activeCell = null;
    app.selectedRowRange = {minRow:40,maxRow:endRow};
    app.selectedRange = {minRow:40,maxRow:endRow,minCol:0,maxCol:9};
    const container = {scrollTop:500,clientHeight:600,
      getBoundingClientRect:()=>({top:100}),
      querySelectorAll:()=>[{getBoundingClientRect:()=>({top:100,bottom:180,height:80})}]};
    app.elSheetContainer = container;
    const cell = {closest:()=>({style:{}}),
      scrollIntoView(){container.scrollTop=80;},
      getBoundingClientRect:()=>({top:180-container.scrollTop,bottom:210-container.scrollTop})};
    app.elTableBody.querySelector=()=>cell;
    let selected;
    app.selectRowRange=(...args)=>{selected=args;};
    app.handleGlobalKeyDown({key:'ArrowUp',[modifier]:true,target:{tagName:'DIV'},preventDefault(){}});
    assert.deepEqual(selected,[0,0,9]);
    assert.equal(container.scrollTop,0);
    assert.equal(cell.getBoundingClientRect().top,180,'first row is below the sticky headers');
  }
});

test('Ctrl/Cmd+F in a live cell editor still searches directly', () => {
  for (const modifier of ['ctrlKey', 'metaKey']) {
    const { app } = createApp([{ name: '가상환자', chartNo: 'T001' }]);
    let searched;
    app.dataStore = {'2026-10-03':[{name:'가상환자'}]};
    app.searchAllDates = (...args) => { searched = args; };
    const row = { dataset: { rowIdx: '0' }, classList: { add() {} } };
    const input = { tagName: 'INPUT', value: '가상환자', closest: selector => selector === '.excel-row' ? row : {}, blur() {} };
    app.handleGlobalKeyDown({ key: 'f', [modifier]: true, target: input, preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(JSON.parse(JSON.stringify(searched)), ['가상환자', 0, {searchStore: JSON.parse(JSON.stringify(app.getSearchDataStore()))}]);
  }
});

test('name and chart live/formula editors route Ctrl/Cmd+F directly before selection shortcuts', () => {
  for (const colKey of ['chartNo', 'name']) for (const formula of [false, true]) for (const modifier of ['ctrlKey', 'metaKey']) {
    const { app } = createApp([{ name: '가상환자', chartNo: 'T001' }]);
    app.activeCell = { rowIdx: 0, colKey };
    const cell = { dataset: { row: '0', col: colKey } };
    const input = { tagName: 'INPUT', value: colKey === 'name' ? '가상환자' : 'T001',
      closest: () => formula ? null : cell, blur() {} };
    if (formula) app.elFormulaInput = input;
    let searched, prompted;
    app.searchPatientHistory = (...args) => { searched = args; };
    app.openSearchPromptModal = (...args) => { prompted = args; };
    app.handleCellRowSelectShortcut = () => assert.fail('search must run before selection shortcuts');
    app.handleGlobalKeyDown({ key: 'ㄹ', code: 'KeyF', isComposing: true, [modifier]: true,
      target: input, preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(searched, [input.value, 0]);
    assert.equal(prompted, undefined);
  }
});

test('history applies to matching patient and otherwise appends after the last populated row', () => {
  for (const identity of [
    { name: '가상환자', chartNo: 'T001' },
    { name: '가상환자', chartNo: 'T002' },
    { name: '다른환자', chartNo: 'T001' },
    { name: '', chartNo: '' },
  ]) {
    const rows = [{ name: '가상환자', chartNo: 'T001', part: '원본' }, {}, { name: '마지막환자', memo: '보존' }, {}, {}];
    const { app } = createApp(rows);
    const same = identity.name === rows[0].name;
    app.applyHistoryRow({ ...identity, part: '새 부위', _sourceDate: '2026-10-01' });
    const idx = same ? 0 : 3;
    assert.equal(rows[idx].part, '새 부위');
    assert.equal(rows[2].memo, '보존');
    if (!same) assert.equal(rows[0].part, '원본');
    assert.equal(app.lastHistoryAppliedTarget.rowIdx, idx);
    assert.match(rows[idx].visitTime, /시 .*분/);
  }
});

test('multiple history rows append consecutively without overwriting other patients', () => {
  const rows = [{ name: '원본환자', chartNo: 'T000' }, { name: '마지막환자', chartNo: 'T999' }, {}, {}];
  const { app } = createApp(rows);
  app.crossDateResults = [
    { name: '첫환자', chartNo: 'T001', part: '목', _sourceDate: '2026-10-01' },
    { name: '둘환자', chartNo: 'T002', part: '허리', _sourceDate: '2026-10-02' },
  ];
  app.crossDateSelection = { minRow: 0, maxRow: 1, minCol: 0, maxCol: 9 };
  app.applyHistoryRow(app.crossDateResults[0]);
  assert.deepEqual(rows.map(row => row.name), ['원본환자', '마지막환자', '첫환자', '둘환자']);
});

test('history copies writer into a blank destination or for qualifying extra treatments', () => {
  const extras = ['충격파', '체외충격파 2000', '도수치료', '운동치료', '도수/충격파', '충격파/견인', '운동/견인', '주사 / 도수', '', undefined, null, '주사', '견인'];
  for (const extra of extras) for (const matching of [true, false]) for (const writer of ['', '　 ', undefined, null, 'J']) {
    const destination = { writer, _textColors: { writer: '#008800' }, _textStyles: { writer: { fontWeight: '700' } } };
    const rows = [{ name: '가상환자', chartNo: 'T001' }, destination, {}];
    if (matching) Object.assign(destination, { name: '동일환자', chartNo: 'T002' });
    const { app } = createApp(rows);
    app.historyApplyTarget = { date: app.currentDate, rows, row: destination, rowIdx: 1 };
    const source = { name: '동일환자', chartNo: 'T002', extra, writer: 'K',
      memo: '충격파 도수 운동', prescription: '충격파 도수 운동',
      _sourceDate: '2026-10-01', _textColors: { writer: '#0000ff' }, _textStyles: { writer: { fontWeight: '400' } } };
    const originalSource = JSON.stringify(source);
    app.applyHistoryRow(source);
    const qualified = !String(writer ?? '').trim() || /충격파|도수|운동/.test(extra ?? '');
    assert.equal(destination.writer, qualified ? 'K' : writer, `${extra}/${matching}/${writer}`);
    assert.equal(destination._textColors.writer, qualified ? '#0000ff' : '#008800');
    assert.equal(destination._textStyles.writer.fontWeight, qualified ? '400' : '700');
    assert.equal(destination.name, '동일환자');
    assert.equal(JSON.stringify(source), originalSource, 'source history stays intact');
  }
});

test('the writer rule uses the actual appended destination instead of the search origin row', () => {
  for (const writer of ['', 'S']) {
    const rows = [{ name: '검색 시작 환자', writer: 'J' }, { name: '마지막 환자', writer: 'K' }, { writer }];
    const { app } = createApp(rows);
    app.applyHistoryRow({ name: '새 환자', chartNo: 'NEW', extra: '견인', writer: 'K' });
    assert.equal(rows[0].writer, 'J');
    assert.equal(rows[2].name, '새 환자');
    assert.equal(rows[2].writer, writer || 'K');
  }
});

test('multi-row apply fills blank writers while preserving nonblank ordinary-treatment writers', () => {
  const rows = [{ name: '기존환자' }, { writer: '' }, { writer: 'J' }, { writer: '' }];
  const { app } = createApp(rows);
  app.crossDateResults = [
    { name: '첫환자', extra: '견인', writer: 'K' },
    { name: '둘째환자', extra: '주사', writer: 'S' },
    { name: '셋째환자', extra: '', writer: 'J' },
  ];
  app.crossDateSelection = { minRow: 0, maxRow: 2, minCol: 0, maxCol: 9 };
  app.applyHistoryRow(app.crossDateResults[0]);
  assert.deepEqual(rows.slice(1).map(row => row.writer), ['K', 'J', 'J']);
});

test('a multi-row history apply checks each source extra independently', () => {
  const rows = [{ name: '기존환자' }, { writer: 'J' }, { writer: 'S' }, { writer: 'K' }];
  const { app } = createApp(rows);
  app.crossDateResults = [
    { name: '충격파환자', extra: '체외충격파', writer: 'K' },
    { name: '일반환자', extra: '주사', writer: 'J' },
    { name: '운동환자', extra: '운동치료', writer: 'S' },
  ];
  app.crossDateSelection = { minRow: 0, maxRow: 2, minCol: 0, maxCol: 9 };
  app.applyHistoryRow(app.crossDateResults[0]);
  assert.deepEqual(rows.map(row => row.writer), [undefined, 'K', 'S', 'S']);
  assert.deepEqual(rows.slice(1).map(row => row.name), ['충격파환자', '일반환자', '운동환자']);
});

test('qualifying extras do not copy an unselected writer and sparse selections keep their boundaries', () => {
  const rows = [{ name: '첫환자', writer: 'J' }, { name: '둘째환자', writer: 'K', extra: '기존' }];
  const { app } = createApp(rows);
  app.crossDateResults = [
    { name: '첫환자', extra: '충격파', writer: 'K' },
    { name: '둘째환자', extra: '도수치료', writer: 'S' },
  ];
  app.crossDateSelection = { minRow: 0, maxRow: 1, minCol: 6, maxCol: 7 };
  app.selectedCellSet = new Set(['0:6', '1:7']);
  app.applyHistoryRow(app.crossDateResults[0]);
  assert.deepEqual(rows.map(row => [row.writer, row.extra]), [['J', '충격파'], ['S', '기존']]);
});

test('a blank destination writer is untouched when the writer column is not selected', () => {
  const rows = [{ name: '가상환자', writer: '' }];
  const { app } = createApp(rows);
  const source = { name: '가상환자', extra: '견인', writer: 'K' };
  app.crossDateResults = [source];
  app.crossDateSelection = { minRow: 0, maxRow: 0, minCol: 6, maxCol: 6 };
  app.applyHistoryRow(source);
  assert.equal(rows[0].extra, '견인');
  assert.equal(rows[0].writer, '');
});

test('history partial apply preserves unrelated fields on a matching row', () => {
  const rows = [{ name: '가상환자', chartNo: 'T001', part: '목', memo: '유지' }];
  const { app } = createApp(rows);
  const source = { name: '가상환자', chartNo: 'T001', part: '허리', memo: '바뀌면 안됨' };
  app.crossDateResults = [source];
  app.crossDateSelection = { minRow: 0, maxRow: 0, minCol: 4, maxCol: 4 };
  app.applyHistoryRow(source);
  assert.equal(rows[0].part, '허리');
  assert.equal(rows[0].memo, '유지');
});


test('leaving history restores the applied row at No. with a selection border', () => {
  const rows = [{ name: '가상환자' }, { name: '적용환자' }];
  const { app } = createApp(rows);
  let selected, scrolled = false;
  const cell = { scrollIntoView() { scrolled = true; } };
  app.elTableBody.querySelector = selector => {
    assert.equal(selector, '[data-row="1"][data-col="no"]');
    return cell;
  };
  app.selectCell = (...args) => { selected = args; };
  app.restoreAppliedHistorySelection({ date: app.currentDate, row: rows[1], rowIdx: 0 });
  assert.deepEqual(selected, [1, 'no', cell, false]);
  assert.ok(scrolled);
});

test('exiting history without applying restores the original cell, or the last patient name when unselected', () => {
  for (const original of [true, false]) {
    const rows = [{ name: '첫 환자' }, { chartNo: 'LAST' }, { writer: 'J' }];
    const { app } = createApp(rows);
    app.activeCell = original ? { rowIdx: 0, colKey: 'part' } : null;
    app.captureHistoryOriginSelection();
    app.activeCell = null;
    app.elBtnClearSearch = { style: {} };
    app.clearCrossDateRows = () => {};
    app.historyApplyTarget = null;
    let selected;
    const cell = { scrollIntoView() {} };
    app.elTableBody.querySelector = () => cell;
    app.selectCell = (...args) => { selected = args; };
    app.handleSearch();
    assert.deepEqual(selected, [original ? 0 : 1, original ? 'part' : 'name', cell, false]);
    assert.equal(app.historyOriginSelection, undefined);
  }
});

test('Escape exits history without clearing the restored selection again', () => {
  const { app } = createApp([{ name: '원래 환자' }]);
  app.activeCell = null;
  app.elSearchInput.value = '검색';
  app.crossDateSelection = { minRow: 0, maxRow: 0, minCol: 0, maxCol: 9 };
  for (const key of ['closeAutocompleteMenu', 'closeGenderDropdown', 'hideContextMenu', 'renderClipboardSelection']) app[key] = () => {};
  app.handleSearch = () => { app.activeCell = { rowIdx: 0, colKey: 'name' }; };
  app.handleGlobalKeyDown({ key: 'Escape', target: { tagName: 'DIV' }, preventDefault() {} });
  assert.equal(app.elSearchInput.value, '');
  assert.deepEqual(app.activeCell, { rowIdx: 0, colKey: 'name' });
});

test('history divider follows header and panel height changes', () => {
  const { app, context } = createApp();
  let headerHeight = 51, panelHeight = 365;
  const master = { style: {}, getBoundingClientRect: () => ({ height: panelHeight }) };
  const dividerCell = { style: {} };
  const currentHeaderCell = { style: {} };
  const header = { getBoundingClientRect: () => ({ height: headerHeight }) };
  context.document.querySelector = selector => selector === '.current-history-headers'
    ? { querySelectorAll: () => [currentHeaderCell] } : master;
  context.document.getElementById = id => id === 'excelTable'
    ? { querySelector: () => header }
    : { querySelectorAll: () => [dividerCell], getBoundingClientRect: () => ({ height: 30 }) };
  app.updateCrossDateStickyOffsets();
  assert.equal(master.style.top, '51px');
  assert.equal(dividerCell.style.top, '416px');
  assert.equal(currentHeaderCell.style.top, '446px');
  headerHeight = 58; panelHeight = 112;
  app.updateCrossDateStickyOffsets();
  assert.equal(master.style.top, '58px');
  assert.equal(dividerCell.style.top, '170px');
  assert.equal(currentHeaderCell.style.top, '200px');
  context.document.querySelector = () => null;
  assert.doesNotThrow(() => app.updateCrossDateStickyOffsets());
});


test('history ignores Enter repeats and handled search events until a fresh Enter press', () => {
  const { app } = createApp([{ name: '가상환자', chartNo: 'T001' }]);
  app.crossDateSelection = { minRow: 0 };
  app.crossDateResults = [{ name: '가상환자', chartNo: 'T001', part: '새 내역' }];
  let applied = 0;
  app.applyHistoryRow = () => { applied++; };
  const target = { tagName: 'DIV', closest: () => null };
  const event = { key: 'Enter', target, preventDefault() {}, stopPropagation() {} };
  app.handleGlobalKeyDown({ ...event, repeat: true });
  app.handleGlobalKeyDown({ ...event, defaultPrevented: true });
  app.handleGlobalKeyDown({ ...event, target: { tagName: 'BUTTON', closest: () => ({}) } });
  assert.equal(applied, 0);
  app.handleGlobalKeyDown(event);
  assert.equal(applied, 1);
});

test('opening and submitting a history search never changes daily records', () => {
  const rows = [{ name: '가상환자', chartNo: 'T001', memo: '보존' }];
  const { app } = createApp(rows);
  const before = JSON.stringify(rows);
  app.elSearchPromptModal = { style: {}, querySelector: () => null };
  app.elSearchPromptInput = { value: '', focus() {}, select() {} };
  app.updateSearchPromptAutocomplete = app.closeSearchPromptAutocomplete = () => {};
  app.searchAllDates = () => {};
  app.findActiveCell();
  assert.equal(JSON.stringify(rows), before);
  app.submitSearchPrompt();
  assert.equal(JSON.stringify(rows), before);
});


test('selected cells outside chart/name open an empty focused prompt and clear old suggestions', () => {
  for (const colKey of ['no', 'gender', 'part', 'prescription', 'extra', 'writer', 'memo', 'specialNote', 'visitTime']) {
    const { app } = createApp([{ [colKey]: '가상 내용' }]);
    app.activeCell.colKey = colKey;
    app.elSearchInput.value = '이전 검색어';
    let focused = false, cleared = false;
    app.elSearchPromptModal = { style: {}, querySelector: () => null };
    app.elSearchPromptInput = { value: '기존 입력', focus() { focused = true; }, select() {} };
    app.closeSearchPromptAutocomplete = () => { cleared = app.elSearchPromptInput.value === ''; };
    app.findActiveCell();
    assert.equal(app.elSearchPromptInput.value, '');
    assert.ok(focused && cleared);
    assert.equal(app.searchPromptTargetRowIdx, 0);
  }
});

test('history nonidentity cells also open an empty search prompt with the original daily target', () => {
  for (const modifier of ['ctrlKey', 'metaKey']) {
    const { app } = createApp([{ name: '가상환자' }]);
    app.crossDateResults = [{ memo: '검색에 넣지 않을 문구' }];
    app.crossDateSelection = { endRow: 0, endCol: 8 };
    let prompt;
    app.openSearchPromptModal = (...args) => { prompt = args; };
    app.searchAllDates = () => assert.fail('must open empty prompt');
    app.handleGlobalKeyDown({ key: 'f', [modifier]: true, target: { tagName: 'DIV' }, preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(prompt, [0, '']);
  }
});

test('transparent armed patient selections retain their prefilled search prompt', () => {
  for (const modifier of ['ctrlKey', 'metaKey']) for (const colKey of ['name', 'chartNo']) {
    const { app } = createApp([{ name: '가상환자', chartNo: 'T001' }]);
    app.activeCell.colKey = colKey;
    let prompt;
    app.openSearchPromptModal = (...args) => { prompt = args; };
    app.searchAllDates = () => { assert.fail('armed input must open a prompt'); };
    const input = { tagName: 'INPUT', value: '가상환자', closest: () => ({}), classList: { contains: name => name === 'is-armed' } };
    app.handleGlobalKeyDown({ key: 'f', [modifier]: true, target: input, preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(prompt, [0, app.getCurrentRows()[0][colKey]]);
  }
});


test('a fresh plain history Enter applies even if the previous search keyup was lost', () => {
  const { app } = createApp([{ name: '가상환자', chartNo: 'T001' }]);
  app.crossDateSelection = { minRow: 0 };
  app.crossDateResults = [{ name: '가상환자', chartNo: 'T001', part: '이전 내역' }];
  let applied = 0;
  app.applyHistoryRow = () => { applied++; };
  const enter = { key: 'Enter', target: { tagName: 'DIV', closest: () => null }, preventDefault() {}, stopPropagation() {} };
  for (const searchKey of ['f', 'enter']) {
    app.historyApplyBlockedKey = searchKey;
    app.handleGlobalKeyDown({ ...enter, repeat: true });
    const before = applied;
    app.handleGlobalKeyDown(enter);
    assert.equal(applied, before + 1);
    assert.equal(app.historyApplyBlockedKey, null);
  }
  for (const modifier of ['ctrlKey', 'metaKey', 'altKey', 'shiftKey']) app.handleGlobalKeyDown({ ...enter, [modifier]: true });
  assert.equal(applied, 2);
  app.handleGlobalKeyDown(enter);
  assert.equal(applied, 3);
});


test('horizontal arrows collapse a one-row range to the requested edge in daily and history tables', () => {
  for (const history of [false, true]) for (const key of ['ArrowLeft', 'ArrowRight']) for (const startFromRight of [false, true]) {
    const { app } = createApp([{}]);
    const range = { minRow: 0, maxRow: 0, minCol: 2, maxCol: 9, startCol: startFromRight ? 9 : 2, endCol: startFromRight ? 2 : 9 };
    if (history) app.crossDateSelection = range;
    else app.selectedRange = range;
    const cell = { scrollIntoView() {} };
    app.elTableBody = { querySelector: () => cell, querySelectorAll: () => [] };
    let selected;
    app.selectCell = (row, col) => { selected = [row, col]; };
    app.selectCrossDateCell = (row, col) => { selected = [row, col]; };
    const handled = app.collapseSelectedRowToEdge({ key, preventDefault() {}, stopPropagation() {} });
    assert.equal(handled, true);
    assert.deepEqual(selected, [0, history ? (key === 'ArrowLeft' ? 2 : 9) : (key === 'ArrowLeft' ? 'chartNo' : 'specialNote')]);
  }
});

test('Ctrl/Cmd+Shift+Left collapses the extended range while ordinary Shift+arrows keep extending', () => {
  for (const history of [false, true]) for (const modifier of ['ctrlKey', 'metaKey']) {
    const { app } = createApp([{}]);
    const range = { minRow: 0, maxRow: 0, minCol: 2, maxCol: 5 };
    if (history) app.crossDateSelection = range;
    else app.selectedRange = range;
    app.elTableBody = { querySelector: () => ({ scrollIntoView() {} }), querySelectorAll: () => [] };
    let selected;
    app.selectCell = (row, col) => { selected = [row, col]; };
    app.selectCrossDateCell = (row, col) => { selected = [row, col]; };
    const event = { key: 'ArrowLeft', shiftKey: true, preventDefault() {}, stopPropagation() {} };
    assert.equal(app.collapseSelectedRowToEdge(event), false);
    assert.equal(app.collapseSelectedRowToEdge({ ...event, [modifier]: true }), true);
    assert.deepEqual(selected, [0, history ? 2 : 'chartNo']);
    range.maxRow = 1;
    assert.equal(app.collapseSelectedRowToEdge({ ...event, shiftKey: false }), false);
  }
});


test('search prompt lists only names for a name query and only chart numbers for a chart query', () => {
  const { app } = createApp();
  app.getSearchDataStore = () => ({
    [app.currentDate]: [{ name: '임수영', chartNo: '11650' }, { name: '임수민', chartNo: '12323' }],
    '2026-10-01': [{ name: '임수영', chartNo: '14252' }, { name: '임수정', chartNo: '14081' }],
  });
  assert.deepEqual(Array.from(app.getSearchPromptSuggestions('임수'), item => item.value), ['임수영', '임수민', '임수정']);
  assert.deepEqual(Array.from(app.getSearchPromptSuggestions('14'), item => item.value), ['14252', '14081']);
  app.getSearchDataStore = () => ({ [app.currentDate]: [{ name: '가상환자', chartNo: 'T001' }] });
  assert.deepEqual(Array.from(app.getSearchPromptSuggestions('T00'), item => item.value), ['T001']);
});


test('Apply closes search immediately and selects No. on the actual destination row', () => {
  for (const match of [true, false]) {
    const rows = [{ name: match ? '가상환자' : '다른환자', chartNo: match ? 'T001' : 'OTHER' }, {}, {}];
    const { app, context } = createApp(rows);
    let restored, focused = false;
    context.document.querySelector = () => null;
    app.elBtnClearSearch = {style:{}};
    app.elSheetContainer = {classList:{remove(){}},focus(){focused=true;}};
    app.elTableBody = {querySelectorAll:()=>[],querySelector:()=>({scrollIntoView(){}})};
    app.elSearchInput.value = '가상환자';
    app.searchAllDates = () => assert.fail('Apply must not reopen search results');
    app.restoreAppliedHistorySelection = target => { restored = target; };
    app.applyHistoryRow({ name: '가상환자', chartNo: 'T001', part: '목' }, { focusAppliedRow: true });
    const expected = match ? 0 : 1;
    assert.equal(restored.rowIdx, expected);
    assert.equal(restored.row, rows[expected]);
    assert.equal(app.elSearchInput.value,'');
    assert.equal(app.crossDateResults.length,0);
    assert.equal(app.crossDateSelection,null);
    assert.equal(app.elBtnClearSearch.style.display,'none');
    assert.equal(focused,true);
  }
});


test('the first physical Ctrl/Cmd+F searches a composing editor and releases its apply guard on Korean keyup', () => {
  for (const modifier of ['ctrlKey', 'metaKey']) {
    const { app } = createApp([{ name: '가상환자' }]);
    const searches = [];
    app.dataStore = {'2026-10-03':[{name:'확정된이름'}]};
    app.searchAllDates = (...args) => searches.push(args);
    const row = { dataset: { rowIdx: '0' }, classList: { add() {} } };
    const input = { tagName: 'INPUT', value: '가상환자', closest: selector => selector === '.excel-row' ? row : {},
      blur() { this.value = '확정된이름'; } };
    const event = { key: 'ㄹ', code: 'KeyF', keyCode: 229, isComposing: true, [modifier]: true,
      target: input, preventDefault() {}, stopPropagation() {} };
    assert.ok(app.isSearchShortcut(event));
    app.handleGlobalKeyDown(event);
    assert.equal(searches.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(searches[0])), ['확정된이름', 0, {searchStore: JSON.parse(JSON.stringify(app.getSearchDataStore()))}]);
    assert.equal(app.historyApplyBlockedKey, 'f');
    app.releaseHistorySearchKey({ key: 'ㄹ', code: 'KeyF' });
    assert.equal(app.historyApplyBlockedKey, null);
    assert.equal(app.isSearchShortcut({ ...event, ctrlKey: false, metaKey: false }), false);
    assert.equal(app.isSearchShortcut({ ...event, altKey: true }), false);
  }
});


test('Ctrl/Cmd+A selects the cell row exactly like its current/history row header, including live IME editors', () => {
  for (const modifier of ['ctrlKey', 'metaKey']) for (const history of [false, true]) {
    const { app } = createApp();
    let selected;
    app.selectEntireRow = row => { selected = ['current', row]; };
    app.selectCrossDateRow = row => { selected = ['history', row]; };
    app.crossDateSelection = history ? { endRow: 4 } : null;
    app.activeCell = history ? null : { rowIdx: 3, colKey: 'memo' };
    const cell = { dataset: history ? { crossIdx: '4' } : { row: '3' } };
    const event = { key: 'ㅁ', code: 'KeyA', keyCode: 229, isComposing: true, [modifier]: true,
      target: { tagName: 'INPUT', closest: () => cell }, preventDefault() {}, stopPropagation() {} };
    app.handleGlobalKeyDown(event);
    assert.deepEqual(selected, [history ? 'history' : 'current', history ? 4 : 3]);
    // A selected cell with sheet focus uses the same row, and repeated presses stay on that row.
    selected = null;
    app.handleGlobalKeyDown({ ...event, key: 'a', target: { tagName: 'DIV', closest: () => null } });
    assert.deepEqual(selected, [history ? 'history' : 'current', history ? 4 : 3]);
  }
});

test('Ctrl/Cmd+A leaves search and other external input text selection intact', () => {
  const { app } = createApp();
  app.selectEntireRow = () => assert.fail('must not select a row from an external input');
  app.selectCrossDateRow = () => assert.fail('must not select history from an external input');
  const event = { key: 'a', ctrlKey: true, target: { closest: () => null, matches: () => true },
    preventDefault: () => assert.fail('must preserve native text selection'), stopPropagation() {} };
  assert.equal(app.handleCellRowSelectShortcut(event), false);
  assert.equal(app.handleCellRowSelectShortcut({ ...event, altKey: true }), false);
});


test('history applies to the selected name-only row and fills its chart instead of appending', () => {
  for (const chartNo of ['', 'OLD']) {
    const rows = [{ name: '보존환자', chartNo: 'X' }, { name: '김선', chartNo, part: '수정 전' }, {}];
    const { app } = createApp(rows);
    app.historyApplyTarget = { date: app.currentDate, rows, row: rows[1], rowIdx: 1, colKey: 'name' };
    app.applyHistoryRow({ name: '김선', chartNo: 'T001', part: '목' });
    assert.equal(rows[1].part, '목');
    assert.equal(rows[1].chartNo, 'T001');
    assert.equal(rows[0].name, '보존환자');
    assert.equal(rows[2].name, undefined);
    assert.equal(app.lastHistoryAppliedTarget.rowIdx, 1);
  }
});

test('history can populate a chart-only target but does not overwrite a different named patient', () => {
  const rows = [{ name: '', chartNo: 'T001' }, { name: '다른환자', chartNo: 'T001' }, {}];
  const { app } = createApp(rows);
  assert.equal(app.getHistoryDestinationIndex({ name: '김선', chartNo: 'T001' }, 0), 0);
  assert.equal(app.getHistoryDestinationIndex({ name: '김선', chartNo: 'T001' }, 1), 2);
});

test('history appends after the last patient identity despite prepared initials and notes below it', () => {
  const rows = Array.from({ length: 80 }, (_, index) => ({ writer: index >= 50 ? 'J' : '' }));
  rows[0] = { name: '첫 환자' };
  rows[49] = { chartNo: 'LAST' };
  rows[69].memo = '미리 입력';
  rows[79].visitTime = '09:00';
  const { app } = createApp(rows);
  const source = { name: '새 환자', chartNo: 'NEW', part: '허리', writer: 'K' };
  assert.equal(app.getHistoryDestinationIndex(source, 69), 50);
  app.applyHistoryRow(source);
  assert.equal(rows[50].name, '새 환자');
  assert.equal(rows[50].chartNo, 'NEW');
  assert.equal(rows[50].writer, 'J');
  assert.equal(rows[69].writer, 'J');
  assert.equal(rows[69].memo, '미리 입력');
  assert.equal(app.lastHistoryAppliedTarget.rowIdx, 50);
});

test('history starts at the first row when only initials have been prepared', () => {
  const { app } = createApp([{ writer: 'J' }, { writer: 'K', part: '허리' }, { writer: 'S' }]);
  assert.equal(app.getHistoryDestinationIndex({ name: '새 환자', chartNo: 'NEW' }, 2), 0);
});


test('daily row selections end at specialNote and exclude the hidden visitTime column', () => {
  const { app, context } = createApp([{}]);
  context.window.getSelection = () => ({ removeAllRanges() {} });
  context.document.querySelector = () => null;
  app.elCellAddress = {}; app.elSelectedCellCoords = {}; app.elFormulaInput = {};
  app.elTableBody.querySelectorAll=()=>[];
  app.selectEntireRow(0);
  assert.equal(app.selectedRange.minCol, 0);
  assert.equal(app.selectedRange.maxCol, 9);
  app.selectRowRange(0, 0);
  assert.equal(app.selectedRange.maxCol, 9);
  app.selectRowRange(0, 0, 10);
  assert.equal(app.selectedRange.maxCol, 9);
});

test('Tab navigation skips hidden visitTime when wrapping at specialNote', () => {
  const {app, context} = createApp([{}, {}]);
  context.document.querySelector = () => ({});
  let selected;
  app.selectCell = (row, col) => {selected = [row, col];};
  app.navigateCol(0, 'specialNote', 1);
  assert.deepEqual(selected, [1, 'no']);
  app.navigateCol(1, 'no', -1);
  assert.deepEqual(selected, [0, 'specialNote']);
});

test('search autocomplete puts the typed value first and omits matching duplicates', () => {
  const {app} = createApp();
  app.getSearchPromptSuggestions = () => [{value:'이연진',name:'이연진'}, {value:'이연',name:'이연'}];
  assert.deepEqual(JSON.parse(JSON.stringify(app.getSearchPromptAutocompleteItems('이연'))),
    [{value:'이연',typed:true}, {value:'이연진',name:'이연진'}]);
  assert.equal(app.getSearchPromptAutocompleteItems('')[0], undefined);
  app.getSearchPromptSuggestions = () => [];
  assert.equal(app.getSearchPromptAutocompleteItems('없는이름')[0].value, '없는이름');
});

test('search autocomplete keeps input focus and selects the typed first item until arrows choose a candidate', async () => {
  const {app} = createApp([{}]);
  app.dataStore = {'2026-10-04':[{}], '2026-09-28':[{name:'이연진'}]};
  app.searchPromptTargetRowIdx = 0;
  app.elSearchPromptInput = {value:'이연',setAttribute(){}};
  app._searchPromptACSuggestions = [{value:'이연',typed:true},{value:'이연진'}];
  app._searchPromptACIndex = 0;
  const selected = new Set();
  app._searchPromptACMenu = {querySelectorAll: () => [0,1].map(index => ({id:`option${index}`,
    classList:{toggle: (_, value) => value ? selected.add(index) : selected.delete(index)},
    setAttribute(){},scrollIntoView(){}}))};
  app.moveSearchPromptAutocompleteSelection(0);
  assert.deepEqual([...selected], [0]);
  assert.equal(app._searchPromptACExplicit, false);
  app.moveSearchPromptAutocompleteSelection(1);
  assert.deepEqual([...selected], [1]);
  assert.equal(app.elSearchPromptInput.value, '이연', 'arrow navigation does not replace the live input');
  let searched;
  app.closeSearchPromptModal = () => {};
  app.searchAllDates = query => {searched=query;};
  await app.submitSearchPrompt();
  assert.equal(searched, '이연진');
});


test('history Enter uses the same Apply button even with focus in the read-only formula and Korean/numpad key reports', () => {
  for (const key of [{ key: 'Enter' }, { key: 'Process', code: 'Enter', keyCode: 229 }, { key: 'Enter', code: 'NumpadEnter' }]) {
    const { app } = createApp();
    app.crossDateSelection = { minRow: 2 };
    app.crossDateResults = [{}, {}, { name: '가상환자' }];
    let clicks = 0;
    app.elTableBody.querySelector = selector => { assert.equal(selector, '.cross-date-row[data-cross-idx="2"] .history-apply-btn'); return { click() { clicks++; } }; };
    app.elFormulaInput = { tagName: 'INPUT', matches: () => true, closest: () => null };
    app.applyHistoryRow = () => assert.fail('must use the actual Apply button');
    const event = { ...key, target: app.elFormulaInput, preventDefault() {}, stopPropagation() {} };
    app.handleGlobalKeyDown(event);
    assert.equal(clicks, 1);
    app.handleGlobalKeyDown({ ...event, repeat: true });
    assert.equal(clicks, 1);
  }
});


test('row selection Ctrl/Cmd+Left/Right collapses to No./specialNote in the same current or history row', () => {
  for (const history of [false, true]) for (const modifier of ['ctrlKey', 'metaKey']) {
    for (const [key, col, colKey] of [['ArrowLeft', 0, 'no'], ['ArrowRight', 9, 'specialNote']]) {
      for (const lastCol of [9, 10]) {
        const { app } = createApp([{}, {}, { gender: 'F', name: '가상환자', visitTime: '10:00' }]);
        app.activeCell = null;
        let selected, prevented = 0;
        app.elTableBody.querySelector = () => ({ scrollIntoView() {} });
        app.navigateCell = (row, key) => { selected = ['current', row, key]; };
        app.selectCrossDateCell = (row, column, extend) => { selected = ['history', row, column, extend]; };
        if (history) {
          app.crossDateResults = [{}, {}, { gender: 'F', name: '가상환자' }];
          app.crossDateSelection = { startRow: 2, endRow: 2, minRow: 2, maxRow: 2, minCol: 0, maxCol: 9, endCol: 9 };
          app.isCrossDateRowSelected = true;
        } else {
          app.selectedRowRange = { minRow: 2, maxRow: 2 };
          app.rowRangeEnd = 2;
          app.selectedRange = { minRow: 2, maxRow: 2, minCol: 0, maxCol: lastCol };
          // A stale history selection flag must not affect daily navigation.
          app.isCrossDateRowSelected = true;
        }
        app.handleGlobalKeyDown({ key, [modifier]: true, target: { tagName: 'DIV' }, preventDefault() { prevented++; } });
        assert.deepEqual(selected, history ? ['history', 2, col, false] : ['current', 2, colKey]);
        assert.equal(prevented, 1);
      }
    }
  }
});


test('the Enter opening search cannot also apply history before its key release', () => {
  const { app } = createApp([{}]);
  app.crossDateSelection = {minRow:0};
  app.crossDateResults = [{name:'가상환자'}];
  app.historyApplyBlockedKey = 'enter';
  app.historySearchEnterAt = Date.now();
  let applied = 0;
  app.applyHistoryRow = () => { applied++; };
  const event = {key:'Enter', target:{tagName:'DIV',closest:()=>null}, preventDefault(){},stopPropagation(){}};
  app.handleGlobalKeyDown(event);
  app.handleGlobalKeyDown({...event,repeat:true});
  assert.equal(applied,0);
  app.releaseHistorySearchKey({key:'Enter'});
  app.handleGlobalKeyDown(event);
  assert.equal(applied,1);
  app.handleHistoryApplyShortcut({...event,defaultPrevented:true});
  assert.equal(applied,1);
});


test('search Enter preserves the typed exact name instead of accepting a highlighted longer name', async () => {
  const { app, context } = createApp([{name:'이연'}]);
  app.dataStore = {'2026-10-04':[{name:'이연'}], '2026-09-28':[{name:'이연진'}]};
  app.searchPromptTargetRowIdx = 0;
  app.searchPromptCellName = '이연';
  app.elSearchPromptInput = {value:'이연',focus(){},select(){}};
  app._searchPromptACMenu = {querySelector:()=>({querySelector:()=>({textContent:'이연진'})})};
  let searched, closed = 0, message;
  app.closeSearchPromptModal = () => { closed++; };
  app.searchAllDates = (...args) => { searched = args; };
  context.alert = text => { message = text; };
  await app.submitSearchPrompt();
  assert.equal(message,'일치하는 환자 내역이 없습니다.');
  assert.equal(app.elSearchPromptInput.value,'이연');
  assert.equal(searched,undefined);
  assert.equal(closed,1);
  app.dataStore['2026-09-27'] = [{name:'이연'}];
  await app.submitSearchPrompt();
  assert.deepEqual(JSON.parse(JSON.stringify(searched)),['이연',0,{focusCurrentTarget:true,searchStore:JSON.parse(JSON.stringify(app.getSearchDataStore()))}]);
  assert.equal(closed,2);
});

test('one-year-plus initial refresh finds older history without a duplicate forced download', async () => {
  const { app, context } = createApp([{}]);
  app.dataStore = {};
  app.supabaseClient = {};
  app.getSearchPeriod = () => '1year_plus';
  app.searchPromptTargetRowIdx = 0;
  app.elSearchPromptInput = { value: '양명자' };
  const loads = [];
  app.loadSearchHistory = async force => {
    loads.push(Boolean(force));
    app.cloudSearchHistory = { '2025-09-09': [{ name: '양명자' }] };
  };
  app.closeSearchPromptModal = () => {};
  let searched;
  app.searchAllDates = query => { searched = query; };
  context.alert = () => assert.fail('refreshed previous-year name must be found');
  await app.submitSearchPrompt();
  assert.deepEqual(loads, [false]);
  assert.equal(searched, '양명자');
});

test('cloud-only exact names and chart search remain usable', async () => {
  const {app,context} = createApp([{}]);
  app.searchPromptTargetRowIdx = 0;
  app.elSearchPromptInput = {value:'이연진',focus(){},select(){}};
  app._searchPromptACExplicit = true;
  app._searchPromptACMenu = {querySelector:()=>({querySelector:()=>({textContent:'이연진'})})};
  app.supabaseClient = {};
  app.loadSearchHistory = async () => {app.cloudSearchHistory={'2026-09-28':[{name:'이연진',chartNo:'15889'}]};};
  app.closeSearchPromptModal = () => {};
  const searches = [];
  app.searchAllDates = (...args) => searches.push(args);
  context.alert = () => assert.fail('known name and chart search must not report missing name');
  await app.submitSearchPrompt();
  assert.deepEqual(JSON.parse(JSON.stringify(searches[0])),['이연진',0,{focusCurrentTarget:false,searchStore:JSON.parse(JSON.stringify(app.getSearchDataStore()))}]);
  app._searchPromptACExplicit = false;
  app._searchPromptACMenu = null;
  app.elSearchPromptInput.value = '15889';
  await app.submitSearchPrompt();
  assert.deepEqual(JSON.parse(JSON.stringify(searches[1])),['15889',0,{focusCurrentTarget:false,searchStore:JSON.parse(JSON.stringify(app.getSearchDataStore()))}]);
});


test('direct cell name search also rejects a nonexistent exact name without changing rows', async () => {
  const rows = [{name:'이연'}];
  const {app,context} = createApp(rows);
  app.dataStore={'2026-10-04':rows,'2026-09-28':[{name:'이연진'}]};
  let message, searched=false;
  context.alert = text => {message=text;};
  app.searchAllDates = () => {searched=true;};
  const before=JSON.stringify(rows);
  assert.equal(await app.searchPatientHistory('이연',0),false);
  assert.equal(message,'일치하는 환자 내역이 없습니다.');
  assert.equal(searched,false);
  assert.equal(JSON.stringify(rows),before);
});


test('missing typed names and chart numbers close the search popup before showing the alert without changing records', async () => {
  for (const query of ['이연', '99999']) {
    const {app,context}=createApp([{name:'다른환자'}]);
    app.dataStore={'2026-09-28':[{name:'이연진',chartNo:'15889'}]};
    app.elSearchPromptInput={value:query};
    app.searchPromptTargetRowIdx=0;
    const before=JSON.stringify(app.dataStore), events=[];
    app.closeSearchPromptModal=()=>events.push('closed');
    app.searchAllDates=()=>assert.fail('missing identity must not open results');
    context.alert=message=>events.push(message);
    await app.submitSearchPrompt();
    assert.deepEqual(events,['closed','일치하는 환자 내역이 없습니다.']);
    assert.equal(JSON.stringify(app.dataStore),before);
    assert.equal(app.searchPromptSubmitting,false);
  }
});

test('searchNotFoundModal opens with message and closes on Enter or Escape key', () => {
  const {app,context} = createApp([{}]);
  app.ensureCurrentCellVisible = () => {};
  let resumedNameEditor = false;
  app.selectCell = (rowIdx, colKey, cell, editing) => {
    resumedNameEditor = rowIdx === 0 && colKey === 'name' && editing;
  };
  const modal = { style: { display: 'none' } };
  const msgEl = { textContent: '' };
  let focusedBtn = false;
  const btnClose = { focus() { focusedBtn = true; } };
  let searchInputFocused = false;
  app.elSearchInput = { focus() { searchInputFocused = true; } };

  const listeners = [];
  context.document.addEventListener = (type, fn) => { listeners.push({ type, fn }); };
  context.document.removeEventListener = (type, fn) => {
    const idx = listeners.findIndex(l => l.type === type && l.fn === fn);
    if (idx >= 0) listeners.splice(idx, 1);
  };
  context.document.dispatchEvent = (event) => {
    [...listeners].filter(l => l.type === 'keydown').forEach(l => l.fn(event));
  };

  context.document.getElementById = (id) => {
    if (id === 'searchNotFoundModal') return modal;
    if (id === 'searchNotFoundMessage') return msgEl;
    if (id === 'btnCloseSearchNotFound') return btnClose;
    return null;
  };

  // 1. Enter key closes modal
  app.showSearchNotFoundModal('일치하는 환자 내역이 없습니다.');
  assert.equal(modal.style.display, 'flex');
  assert.equal(msgEl.textContent, '일치하는 환자 내역이 없습니다.');
  assert.equal(focusedBtn, true);

  const enterEvent = { key: 'Enter', preventDefault() {}, stopPropagation() {} };
  context.document.dispatchEvent(enterEvent);
  assert.equal(modal.style.display, 'none');
  assert.equal(searchInputFocused, false);
  assert.equal(resumedNameEditor, true);

  // 2. Escape key closes modal
  modal.style.display = 'none';
  searchInputFocused = false;
  app.showSearchNotFoundModal();
  assert.equal(modal.style.display, 'flex');

  const escEvent = { key: 'Escape', preventDefault() {}, stopPropagation() {} };
  context.document.dispatchEvent(escEvent);
  assert.equal(modal.style.display, 'none');
  assert.equal(searchInputFocused, false);
  assert.equal(resumedNameEditor, true);
});


test('Escape ends a cell edit or armed selection without clearing its border, including history current rows', () => {
  for (const editing of [true,false]) {
    const {app}=createApp([{name:'입력값'}]);
    app.activeCell={rowIdx:0,colKey:'name'};
    app.elSearchInput.value=editing?'검색중':'';
    const cell={};
    app.elTableBody.querySelector=()=>cell;
    let selected,blurred=false,focused=false;
    app.selectCell=(rowIdx,colKey,element)=>{selected={rowIdx,colKey,element};};
    app.closeAutocompleteMenu=app.closeGenderDropdown=app.hideContextMenu=app.renderClipboardSelection=()=>{};
    app.elSheetContainer={focus(){focused=true;}};
    const target=editing?{tagName:'INPUT',closest:()=>cell,blur(){blurred=true;}}:app.elSheetContainer;
    let prevented=false;
    app.handleGlobalKeyDown({key:'Escape',target,preventDefault(){prevented=true;},stopPropagation(){}});
    assert.equal(selected.rowIdx,0);
    assert.equal(selected.colKey,'name');
    assert.equal(selected.element,cell);
    assert.equal(blurred,editing);
    assert.ok(prevented && focused);
    assert.equal(app.getCurrentRows()[0].name,'입력값');
    assert.equal(app.elSearchInput.value,editing?'검색중':'');
  }
});


test('Ctrl/Cmd+F in nonidentity live editors opens the empty patient popup without searching the cell text', () => {
  for (const modifier of ['ctrlKey','metaKey']) for(const colKey of ['no','gender','part','prescription','extra','writer','memo','specialNote','visitTime']) {
    const {app}=createApp([{[colKey]:'입력중인 내용'}]);
    app.activeCell={rowIdx:0,colKey};
    let opened,blurred=false;
    app.openSearchPromptModal=(...args)=>{opened=args;};
    app.searchAllDates=app.searchPatientHistory=()=>assert.fail('nonidentity cells must not search their text');
    const cell={dataset:{col:colKey,row:'0'}};
    const input={tagName:'INPUT',value:'입력중인 내용',classList:{contains:()=>false},closest:()=>cell,blur(){blurred=true;}};
    app.handleGlobalKeyDown({key:'f',[modifier]:true,target:input,preventDefault(){},stopPropagation(){}});
    assert.deepEqual(opened,[0,'']);
    assert.equal(blurred,true);
  }
});

test('current-cell navigation scrolls past pinned history headers only when obscured', () => {
  const {app}=createApp();
  let position={top:380,bottom:408};
  const cell={getBoundingClientRect:()=>position,scrollIntoView(){}};
  app.elSheetContainer={scrollTop:700,clientTop:0,clientHeight:900,
    getBoundingClientRect:()=>({top:100}),
    querySelectorAll:()=>[{getBoundingClientRect:()=>({top:100,bottom:130,height:30})},
      {getBoundingClientRect:()=>({top:640,bottom:670,height:30})}]};
  app.ensureCurrentCellVisible(cell);
  assert.equal(app.elSheetContainer.scrollTop,410);
  position={top:670,bottom:698};
  app.ensureCurrentCellVisible(cell);
  assert.equal(app.elSheetContainer.scrollTop,410);
  position={top:985,bottom:1013};
  app.ensureCurrentCellVisible(cell);
  assert.equal(app.elSheetContainer.scrollTop,423);
});

test('destination tint follows actual Apply destination or selected paste row without modifying records', () => {
  const rows=[{name:'가상환자',chartNo:'T1'},{name:'다른환자'},{}];
  const {app}=createApp(rows);
  const before=JSON.stringify(rows);
  const highlighted=new Set();
  const elements=rows.map((_,index)=>({dataset:{rowIdx:String(index)},
    classList:{add(){highlighted.add(index);},remove(){highlighted.delete(index);}},querySelector:()=>null}));
  app.elTableBody={querySelectorAll:()=>[...highlighted].map(index=>elements[index]),
    querySelector:selector=>elements[Number(selector.match(/data-row-idx="(\d+)"/)[1])]};
  app.elSearchInput.value='가상환자';
  app.activeCell=null;
  app.crossDateSelection={minRow:0};
  app.crossDateResults=[{name:'가상환자',chartNo:'T1'}];
  app.updateHistoryDestinationHighlight();
  assert.deepEqual([...highlighted],[0]);
  app.updateHistoryDestinationHighlight({name:'새환자',chartNo:'NEW'});
  assert.deepEqual([...highlighted],[2]);
  app.crossDateSelection=null;
  app.activeCell={rowIdx:1,colKey:'memo'};
  app.updateHistoryDestinationHighlight();
  assert.deepEqual([...highlighted],[1]);
  app.activeCell=null;
  app.selectedRange={minRow:1,maxRow:2};
  app.updateHistoryDestinationHighlight();
  assert.deepEqual([...highlighted],[1,2]);
  app.elSearchInput.value='';
  app.updateHistoryDestinationHighlight();
  assert.equal(highlighted.size,0);
  assert.equal(JSON.stringify(rows),before);
});

test('history focus keeps destination row tint without a second cell border', () => {
  const {app}=createApp([{name:'가상환자',chartNo:'T1'},{}]);
  const rowClasses=new Set(), cellClasses=new Set();
  const classList=set=>({add:value=>set.add(value),remove:(...values)=>values.forEach(value=>set.delete(value))});
  const cell={classList:classList(cellClasses),scrollIntoView(){}};
  const row={classList:classList(rowClasses),querySelector:()=>cell};
  app.elTableBody={querySelectorAll:()=>[row,cell],querySelector:()=>row};
  app.elSearchInput.value='가상환자';
  app.activeCell=null;
  app.crossDateResults=[{name:'가상환자',chartNo:'T1'}];
  app.crossDateSelection=null;
  app.updateHistoryDestinationHighlight();
  assert.ok(cellClasses.has('history-destination-cell'));
  for (const minRow of [0,1,0]) {
    app.crossDateSelection={minRow};
    app.updateHistoryDestinationHighlight(app.crossDateResults[0]);
    assert.ok(rowClasses.has('history-destination-row'));
    assert.equal(cellClasses.has('history-destination-cell'),false);
  }
  app.crossDateSelection=null;
  app.activeCell={rowIdx:0,colKey:'name'};
  app.updateHistoryDestinationHighlight();
  assert.ok(rowClasses.has('history-destination-row'));
  assert.equal(cellClasses.has('history-destination-cell'),false);
});

test('history Down transition targets the first current row actually visible below sticky headers', () => {
  const {app}=createApp();
  const rows=Array.from({length:80},(_,i)=>({dataset:{rowIdx:String(i)},
    getBoundingClientRect:()=>({top:100+i*30-1200,bottom:130+i*30-1200})}));
  app.elTableBody={querySelectorAll:()=>rows};
  app.elSheetContainer={clientTop:0,clientHeight:900,getBoundingClientRect:()=>({top:100}),
    querySelectorAll:()=>[{getBoundingClientRect:()=>({top:100,bottom:500,height:400})}]};
  assert.equal(app.getTopVisibleCurrentRow().dataset.rowIdx,'53');
});

test('search prompt keeps last history selection while revealing the middle-row destination before deferred layout', () => {
  const rows=Array.from({length:80},(_,i)=>({name:i===19?'가상환자':`시험${i}`}));
  const {app,context}=createApp(rows);
  app.activeCell={rowIdx:19,colKey:'name'};
  app.dataStore={'2026-10-04':rows,'2026-09-21':[{name:'가상환자',part:'허리'}]};
  const targetCell={},currentElements=rows.map((_,i)=>({dataset:{rowIdx:String(i)},style:{}}));
  app.elTableBody={querySelectorAll:()=>currentElements,querySelector:selector=>selector.includes('history-destination-row')||selector.includes('data-col="no"')?targetCell:{querySelector:()=>targetCell}};
  app.elSheetContainer={classList:{add(){}},focus(){}};
  app.elBtnClearSearch={style:{}};
  app.loadSearchHistory=app.clearCrossDateRows=app.syncMainColumnWidths=()=>{};
  let preserve,revealed=0,highlighted=0;
  app.renderCrossDateSection=options=>{preserve=options.preserveCurrentSelection;app.activeCell=null;app.crossDateSelection={minRow:6,maxRow:6};};
  app.selectCell=()=>assert.fail('daily selection must not replace the history selection');
  app.updateHistoryDestinationHighlight=()=>{highlighted++;};
  app.ensureCurrentCellVisible=cell=>{assert.equal(cell,targetCell);revealed++;};
  const deferred=[];context.setTimeout=fn=>{deferred.push(fn);};
  app.searchAllDates('가상환자',19,{focusCurrentTarget:true});
  assert.equal(preserve,false);
  assert.equal(app.activeCell,null);
  assert.equal(app.historyApplyTarget.colKey,'no');
  assert.deepEqual(app.crossDateSelection,{minRow:6,maxRow:6});
  assert.equal(revealed,1,'target is visible immediately, before the timer');
  assert.equal(highlighted,1);
  deferred[0]();assert.equal(revealed,2);
  app.activeCell={rowIdx:20,colKey:'memo'};
  deferred[0]();assert.equal(revealed,2,'deferred layout must not undo subsequent navigation');
});

test('destination highlighting touches only old marks and destination cells, independent of table size', () => {
  const rows=Array.from({length:1000},(_,i)=>({name:`시험${i}`}));
  const {app}=createApp(rows);
  app.elSearchInput.value='시험500';
  app.activeCell={rowIdx:500,colKey:'name'};
  let cleared=0,rowLookups=0,cellLookups=0;
  const oldMarks=Array.from({length:2},()=>({classList:{remove(){cleared++;}}}));
  const row={classList:{add(){}},querySelector(){cellLookups++;return null;}};
  app.elTableBody={querySelectorAll(selector){assert.equal(selector,'.history-destination-row, .history-destination-cell');return oldMarks;},
    querySelector(selector){rowLookups++;assert.equal(selector,'.excel-row[data-row-idx="500"]');return row;}};
  app.updateHistoryDestinationHighlight();
  assert.equal(cleared,2);
  assert.equal(rowLookups,1);
  assert.equal(cellLookups,0,'active daily selection needs no per-cell preview work');
});

test('tail destinations retain twelve preceding rows after immediate and deferred reveals', () => {
  const rows = Array.from({length: 35}, (_, i) => i <= 30 ? {name: `시험${i}`} : {});
  const {app} = createApp(rows);
  let tailSpace;
  const container = {scrollTop: 0, clientTop: 0, clientHeight: 900,
    style: {setProperty: (name, value) => {assert.equal(name, '--history-tail-space'); tailSpace = value;}},
    getBoundingClientRect: () => ({top: 100}),
    querySelectorAll: () => [{getBoundingClientRect: () => ({top: 100, bottom: 400, height: 300})}]};
  const cells = rows.map((_, i) => ({dataset: {row: String(i)}, scrollIntoView() {},
    getBoundingClientRect: () => ({top: 400 + i * 30 - container.scrollTop, bottom: 430 + i * 30 - container.scrollTop})}));
  app.elSheetContainer = container;
  app.elTableBody = {querySelector: selector => cells[Number(selector.match(/data-row="(\d+)"/)[1])]};
  for (const idx of [30, 31]) {
    app.revealHistoryDestination(cells[idx]);
    assert.equal(container.scrollTop, (idx - 12) * 30);
    assert.equal(cells[idx - 12].getBoundingClientRect().top, 400);
    assert.ok(cells[idx].getBoundingClientRect().bottom <= 1000);
    assert.equal(tailSpace, '210px', 'trailing space permits context alignment at the scroll limit');
    app.revealHistoryDestination(cells[idx]);
    assert.equal(container.scrollTop, (idx - 12) * 30, 'later layout keeps the same context');
  }
  container.scrollTop = 150;
  app.revealHistoryDestination(cells[10]);
  assert.equal(container.scrollTop, 0, 'middle destinations also show preceding rows from the beginning');
  container.clientHeight = 450;
  app.revealHistoryDestination(cells[30]);
  assert.equal(tailSpace, '0px');
  assert.equal(cells[30].getBoundingClientRect().bottom, 550, 'small screens still reveal the destination');
});

test('row selection arrows reveal the endpoint below pinned history headers, including Shift extension', () => {
  for (const shiftKey of [false, true]) for (const key of ['ArrowUp', 'ArrowDown']) {
    const {app} = createApp(Array.from({length: 80}, (_, i) => ({name: `시험${i}`})));
    app.activeCell = null;
    app.selectedRowRange = {minRow: 40, maxRow: 40};
    app.rowRangeStart = app.rowRangeEnd = 40;
    app.crossDateResults = [{}];
    const targetRow = key === 'ArrowUp' ? 39 : 41;
    const header = {scrollIntoView: () => assert.fail('native scrolling alone misses pinned headers')};
    app.elTableBody = {querySelectorAll: () => [{dataset: {rowIdx: '0'}}],
      querySelector: selector => {assert.equal(selector, `tr[data-row-idx="${targetRow}"] .row-num`); return header;}};
    let selected, revealed = 0;
    app.selectRowRange = (...args) => {selected = args;};
    app.ensureCurrentCellVisible = cell => {assert.equal(cell, header); revealed++;};
    app.handleGlobalKeyDown({key, shiftKey, target: {tagName: 'DIV'}, preventDefault() {}});
    assert.deepEqual(selected, [shiftKey ? 40 : targetRow, targetRow]);
    assert.equal(revealed, 1);
  }
});

test('current rows keep at least 120 rows and fifteen blank rows after the last entered cell', () => {
  for (const [lastIdx, count] of [[49, 120], [119, 135], [149, 165], [179, 195]]) {
    const {app, context} = createApp();
    const rows = Array.from({length: lastIdx + 1}, () => ({}));
    rows[lastIdx] = {name: '가상환자'};
    app.dataStore = {[app.currentDate]: rows};
    const before = JSON.stringify(rows);
    const result = context.App.prototype.getCurrentRows.call(app);
    assert.equal(result.length, count);
    assert.equal(JSON.stringify(result.slice(0, lastIdx + 1)), before);
    assert.ok(result.slice(lastIdx + 1).every(row => !row.name && !row.writer && !row.prescription));
    context.App.prototype.getCurrentRows.call(app);
    assert.equal(result.length, count, 'repeated reads must not continually add blank rows');
  }
});


test('120-row default compacts only pristine legacy allocation and preserves extra data and formatting', () => {
  for (const kind of ['empty','patient','format','visit','added']) {
    const {app,context}=createApp();
    const rows=context.App.prototype.createDefaultEmptyRows.call(app,kind==='added'?151:150);
    if(kind==='patient')rows[140].name='기존 환자';
    if(kind==='format')rows[140]._textStyles={part:{textAlign:'right'}};
    if(kind==='visit')rows[140].visitTime='12:34:56';
    app.dataStore={[app.currentDate]:rows};
    const protectedCount=kind==='format'?141:rows.length;
    const saved=kind!=='empty'?JSON.stringify(rows.slice(0,protectedCount)):null;
    const result=context.App.prototype.getCurrentRows.call(app);
    assert.equal(result.length,kind==='empty'?120:kind==='patient'||kind==='visit'?156:kind==='added'?151:141,kind);
    if(saved)assert.equal(JSON.stringify(result.slice(0,protectedCount)),saved);
    assert.equal(context.App.prototype.createDefaultEmptyRows.call(app).length,120);
  }
});

test('selected text cells enter editing on Enter while Shift+Enter still moves up', () => {
  for (const value of ['', '기존 값']) for (const colKey of ['no','chartNo','name','part','memo','specialNote']) {
    const {app,context}=createApp([{}, {[colKey]:value}, {}]);
    context.document.querySelector=()=>({});
    app.activeCell={rowIdx:1,colKey};
    let edits=0;
    app.startInlineEdit=(row,key)=>{assert.equal(row,1);assert.equal(key,colKey);edits++;};
    app.selectCell=(rowIdx,colKey)=>{app.activeCell={rowIdx,colKey};};
    const event={key:'Enter',target:{tagName:'DIV',closest:()=>null},preventDefault(){},stopPropagation(){}};
    app.handleGlobalKeyDown(event);
    assert.deepEqual(app.activeCell,{rowIdx:1,colKey});assert.equal(edits,1);
    app.handleGlobalKeyDown({...event,shiftKey:true});
    assert.deepEqual(app.activeCell,{rowIdx:0,colKey});assert.equal(edits,1);
  }
});

test('date navigation applies its destination selection and cancels stale delayed focus', () => {
  for (const autoFocus of [false, true]) {
    const { app, context } = createApp(Array.from({ length: 80 }, () => ({ name: '가상 환자' })));
    const pending = new Map();
    let timerId = 0;
    context.setTimeout = fn => { pending.set(++timerId, fn); return timerId; };
    context.clearTimeout = id => pending.delete(id);
    app.isEditingCell = () => false;
    for (const name of ['getEditHistory', 'updateHistoryButtons', 'updateSidebarStats']) app[name] = () => {};
    app.elDatePicker = {};
    app.elDateLabel = { classList: { toggle() {} } };
    app.elSidebarDateTag = {};
    app.elSheetTabTitle = {};
    app.focusFirstEmptyCell = () => { app.elSheetContainer.scrollTop = 2500; };
    app.focusDateEntryCell = () => { app.activeCell = {rowIdx:80,colKey:'name'}; app.elSheetContainer.scrollTop = 2000; };
    app.setDate(app.currentDate, true); // A pending startup/Today focus must not leak into the next date.
    app.activeCell = { rowIdx: 79, colKey: 'memo' };
    app.selectedRowIdx = 79;
    app.rangeStart = app.rangeEnd = { rowIdx: 79, colKey: 'memo' };
    app.elSheetContainer.scrollTop = 2500;
    app.renderTable = () => { assert.equal(app.activeCell, null); assert.equal(app.elSheetContainer.scrollTop, 0); };
    app.setDate('2026-10-05', autoFocus);
    for (const fn of pending.values()) fn();
    assert.equal(app.elSheetContainer.scrollTop, 2000);
    assert.deepEqual(app.activeCell, {rowIdx:80,colKey:'name'});
    assert.equal(app.selectedRowIdx, null);
    assert.equal(app.rangeStart, null);
    assert.equal(app.rangeEnd, null);
    assert.equal(app.elDatePicker.value, '2026-10-05');
  }
});


test('closing a failed general search edits the name cell after the last named row, never an earlier gap', () => {
  for (const names of [[], ['', '', ''], ['첫 이름', '', '끝 이름', '', '']]) {
    const rows = names.map(name => ({ name }));
    if (rows.length) rows.at(-1).memo = '준비된 메모';
    const { app } = createApp(rows);
    app.activeCell = { rowIdx: 0, colKey: 'memo' };
    app.addNewRow = () => rows.push({});
    app.ensureCurrentCellVisible = () => {};
    let selection;
    app.selectCell = (rowIdx, colKey, cell, editing) => { selection = { rowIdx, colKey, editing }; };
    app.showSearchNotFoundModal(undefined, { query: '내역없는 이름', targetRowIdx: 0 });
    app.closeSearchNotFoundModal();
    assert.deepEqual(selection, { rowIdx: names.includes('끝 이름') ? 3 : 0, colKey: 'name', editing: true });
    assert.equal(app.searchNotFoundReturnTarget, null);
  }
});

test('failed prompt search restores the original name border; changed queries resume a new name editor', async () => {
  for (const query of ['검색할 이름', '다른 이름']) {
    const rows = [{name:'검색할 이름'}, {name:'마지막 이름'}, {}];
    const { app, context } = createApp(rows);
    const modal = {style:{display:'none'}};
    const prompt = {style:{display:'flex'}};
    context.document.getElementById = id => id === 'searchNotFoundModal' ? modal : null;
    app.elSearchPromptModal = prompt;
    app.elSearchPromptInput = {value:query};
    app.searchPromptTargetRowIdx = 0;
    app.hasRecordedPatientValue = () => false;
    app.closeSearchPromptAutocomplete = () => {};
    app.ensureCurrentCellVisible = () => {};
    let selected, sheetFocus = 0;
    app.elSheetContainer.focus = () => { sheetFocus++; };
    app.selectCell = (rowIdx, colKey, cell, editing) => { selected = {rowIdx,colKey,editing}; };
    await app.submitSearchPrompt();
    assert.equal(prompt.style.display,'none');
    assert.equal(modal.style.display,'flex');
    assert.equal(selected,undefined);
    sheetFocus = 0;
    app.closeSearchNotFoundModal();
    const sameName = query === rows[0].name;
    assert.deepEqual(selected,{rowIdx:sameName ? 0 : 2,colKey:'name',editing:!sameName});
    assert.equal(sheetFocus,0);
  }
});

test('failed history search from an active patient editor returns its original border without editing', async () => {
  for (const colKey of ['name','chartNo']) {
    const query = colKey === 'name' ? '편집중 이름' : '001234';
    const rows = [{[colKey]:query}, {}];
    const {app} = createApp(rows);
    app.activeCell = {rowIdx:0,colKey};
    app.hasRecordedPatientValue = () => false;
    app.ensureCurrentCellVisible = () => {};
    let selected;
    app.selectCell = (rowIdx,colKey,cell,editing) => { selected = {rowIdx,colKey,editing}; };
    assert.equal(await app.searchPatientHistory(query,0),false);
    app.closeSearchNotFoundModal();
    assert.deepEqual(selected,{rowIdx:0,colKey,editing:false});
  }
});


test('focused patient inputs search the committed draft even when rendering has re-armed them', () => {
  for (const colKey of ['name', 'chartNo']) for (const modifier of ['ctrlKey', 'metaKey']) for (const armed of [false, true]) {
    const value = colKey === 'name' ? '입력한 이름' : '001234';
    const committed = colKey === 'name' ? '확정한 이름' : '0012345';
    const { app, context } = createApp([{ [colKey]: value }]);
    app.activeCell = { rowIdx: 0, colKey };
    const cell = {dataset:{row:'0',col:colKey}};
    const input = {tagName:'INPUT',value,classList:{contains:()=>armed},
      closest:()=>cell,blur(){ this.value = committed; }};
    context.document.activeElement = input;
    if (armed) app.rememberPatientSearchDraft(0,colKey,{tagName:'INPUT',value:input.value,classList:{contains:()=>false},closest:()=>null,blur(){this.value=committed;}});
    app.openSearchPromptModal = () => assert.fail('populated patient draft must skip the prompt');
    let searched;
    app.searchPatientHistory = (...args) => { searched = args; };
    const event = {key:'ㄹ',code:'KeyF',keyCode:229,isComposing:true,[modifier]:true,
      target:input,preventDefault(){},stopPropagation(){}};
    app.handleGlobalKeyDown(event);
    assert.deepEqual(searched,[committed,0]);
    assert.equal(app.historyApplyBlockedKey,'f');
  }
});

test('empty patient editors and selected chart inputs still open the search prompt', () => {
  for (const modifier of ['ctrlKey','metaKey']) for (const [colKey,value,armed] of [['name','',false],['chartNo','',false],['name','선택한 이름',true],['chartNo','1234',true]]) {
    const {app}=createApp([{[colKey]:value}]);
    app.activeCell = {rowIdx:0,colKey};
    const input = {tagName:'INPUT',value,classList:{contains:()=>armed},closest:()=>({dataset:{row:'0',col:colKey}}),blur(){}};
    let prompt;
    app.openSearchPromptModal = (...args) => { prompt=args; };
    app.searchPatientHistory = () => assert.fail('empty names and selected chart cells must open the prompt');
    app.handleGlobalKeyDown({key:'f',code:'KeyF',[modifier]:true,target:input,preventDefault(){},stopPropagation(){}});
    assert.deepEqual(prompt,[0,value]);
  }
});


test('new-name IME search uses the focused editor when the shortcut is delivered to the sheet', () => {
  for (const modifier of ['ctrlKey','metaKey']) for (const focusOnInput of [true,false]) {
    const {app,context}=createApp([{name:''}]);
    const cell={dataset:{row:'0',col:'name'}};
    const input={tagName:'INPUT',value:'입력중이름',classList:{contains:()=>false},closest:()=>cell,
      blur(){this.value='입력한이름';}};
    context.document.activeElement=focusOnInput ? input : null;
    app.elTableBody.querySelector=()=>input;
    app.openSearchPromptModal=()=>assert.fail('new-name IME search must not open a prompt');
    let searched;
    app.searchPatientHistory=(...args)=>{searched=args;};
    app.handleGlobalKeyDown({key:'Process',code:'KeyF',keyCode:229,isComposing:true,[modifier]:true,
      target:{tagName:'DIV',closest:()=>null},preventDefault(){},stopPropagation(){}});
    assert.deepEqual(searched,['입력한이름',0]);
  }
});


test('search prompt input never borrows a composing name draft from the table', () => {
  const {app,context}=createApp([{name:''}]);
  context.document.activeElement={tagName:'INPUT',value:'성함 초안',closest:()=>({dataset:{col:'name',row:'0'}})};
  const prompt={tagName:'INPUT',value:'별도 검색어',closest:()=>null};
  app.searchPatientHistory=()=>assert.fail('a modal shortcut must not search the table draft');
  assert.equal(app.handlePatientEditorSearchShortcut({key:'f',code:'KeyF',ctrlKey:true,target:prompt}),false);
});


test('Windows Control handoff searches the typed patient draft after the native editor has been removed', () => {
  for (const colKey of ['name','chartNo']) for (const modifier of ['ctrlKey','metaKey']) for (const targetCell of [false,true]) {
    const value = colKey === 'name' ? '입력한이름' : 'T00411';
    const {app,context}=createApp([{[colKey]:value}]);
    app.activeCell = { rowIdx: 0, colKey };
    context.document.activeElement=null;
    app.elTableBody.querySelector=()=>null; // Control ended composition and the blur removed the input.
    const input={tagName:'INPUT',value,classList:{contains:()=>false},closest:()=>null,blur(){}};
    app.rememberPatientSearchDraft(0,colKey,input);
    let searches=[];
    app.searchPatientHistory=(...args)=>searches.push(args);
    app.openSearchPromptModal=()=>assert.fail('Windows draft handoff must skip the prompt');
    const cell={dataset:{row:'0',col:colKey}};
    app.handleGlobalKeyDown({key:'f',code:'KeyF',[modifier]:true,
      target:{tagName:targetCell?'TD':'DIV',closest:()=>targetCell?cell:null},preventDefault(){},stopPropagation(){}});
    assert.deepEqual(searches,[[value,0]]);
    assert.equal(app.patientSearchDraft,null);
  }
});

test('draft search cannot reuse another date or a different cell, or replace modal search text', () => {
  for (const colKey of ['name','chartNo']) for (const mismatch of ['date','row','column','modal']) {
    const {app,context}=createApp([{[colKey]:'현재 값'},{}]);
    app.activeCell = {rowIdx:0,colKey};
    context.document.activeElement=null;
    app.elTableBody.querySelector=()=>null;
    const input={tagName:'INPUT',value:'이전 입력',closest:()=>null};
    app.rememberPatientSearchDraft(0,colKey,input);
    if(mismatch==='date') app.currentDate='2026-10-05';
    if(mismatch==='row') app.activeCell.rowIdx=1;
    if(mismatch==='column') app.activeCell.colKey='memo';
    app.searchPatientHistory=()=>assert.fail('stale drafts must not search');
    const target=mismatch==='modal'?{tagName:'INPUT',value:'검색창',closest:()=>null}:{tagName:'DIV',closest:()=>null};
    assert.equal(app.handlePatientEditorSearchShortcut({key:'f',code:'KeyF',ctrlKey:true,target}),false);
  }
});


test('direct patient search closes a lingering prompt, cancels its focus callback and ignores held F repeats', () => {
  for (const colKey of ['name','chartNo']) for (const modifier of ['ctrlKey','metaKey']) {
    const {app,context}=createApp([{name:'검색 이름',chartNo:'4455'}]);
    app.activeCell={rowIdx:0,colKey};
    const timers=new Map();let timerId=0,focused=0;
    context.setTimeout=fn=>{timers.set(++timerId,fn);return timerId;};
    context.clearTimeout=id=>timers.delete(id);
    app.elSearchPromptModal={style:{display:'none'},querySelector:()=>null};
    app.elSearchPromptInput={value:'',focus(){focused++;},select(){}};
    app.openSearchPromptModal(0,'이전 검색');
    app.updateSearchPromptAutocomplete=()=>assert.fail('closed prompt must not recreate suggestions');
    const input={tagName:'INPUT',value:colKey === 'name' ? '검색 이름' : '4455',
      closest:()=>({dataset:{row:'0',col:colKey}}),blur(){}};
    let searches=0;
    app.searchPatientHistory=()=>{searches++;};
    const event={key:'f',code:'KeyF',[modifier]:true,target:input,preventDefault(){},stopPropagation(){}};
    app.handleGlobalKeyDown(event);
    assert.equal(app.elSearchPromptModal.style.display,'none');
    for(const fn of timers.values()) fn();
    assert.equal(focused,1,'opening focuses immediately; a closed prompt must never reclaim focus');
    app.openSearchPromptModal=()=>assert.fail('held shortcut must not reopen the prompt');
    app.handleGlobalKeyDown({...event,repeat:true,target:{tagName:'DIV',closest:()=>null}});
    assert.equal(searches,1);
    app.releaseHistorySearchKey({key:'f',code:'KeyF'});
    assert.equal(app.directHistorySearchKeyHeld,false);
  }
});

test('a direct cloud history search removes any prompt opened during its await before rendering results', async () => {
  const {app}=createApp([{name:'검색 이름'}]);
  app.elSearchPromptModal={style:{display:'flex'}};
  app.supabaseClient={};
  app.loadSearchHistory=async()=>{
    assert.equal(app.elSearchPromptModal.style.display,'none');
    app.elSearchPromptModal.style.display='flex';
  };
  app.hasRecordedPatientName=()=>true;
  let rendered=false;
  app.searchAllDates=()=>{assert.equal(app.elSearchPromptModal.style.display,'none');rendered=true;};
  assert.equal(await app.searchPatientHistory('검색 이름',0),true);
  assert.equal(rendered,true);
});


test('IME replay of the direct search shortcut without repeat cannot reopen the prompt', () => {
  const {app}=createApp([{name:'입력 이름'}]);
  app.elSearchPromptModal={style:{display:'none'},querySelector:()=>null};
  app.elSearchPromptInput={value:'',focus(){},select(){}};
  const input={tagName:'INPUT',value:'입력 이름',closest:()=>({dataset:{col:'name',row:'0'}}),blur(){}};
  let searches=0;
  app.searchPatientHistory=()=>{searches++;app.activeCell=null;app.crossDateSelection={endRow:0,endCol:9};};
  app.handleGlobalKeyDown({key:'f',code:'KeyF',ctrlKey:true,target:input,preventDefault(){},stopPropagation(){}});
  for(const repeat of [true,false]) app.handleGlobalKeyDown({key:'f',code:'KeyF',ctrlKey:true,repeat,
    target:{tagName:'DIV',closest:()=>null},preventDefault(){},stopPropagation(){}});
  app.openSearchPromptModal(0,'입력 이름');
  assert.equal(searches,1);
  assert.equal(app.elSearchPromptModal.style.display,'none');
  app.releaseHistorySearchKey({key:'Control'});
  app.closeSearchPromptAutocomplete=app.updateSearchPromptAutocomplete=()=>{};
  app.openSearchPromptModal(0,'입력 이름');
  assert.equal(app.elSearchPromptModal.style.display,'flex');
  assert.equal(app.elSearchPromptInput.value,'입력 이름');
});

test('chart searches match the complete chart number and ignore prefixes, suffixes and other fields', () => {
  const rows=[{chartNo:'411',name:'정확 번호'},{chartNo:'41123',name:'긴 번호'},{chartNo:'1411',name:'접미 번호'},{chartNo:'999',name:'다른 번호',memo:'411'}];
  const {app}=createApp([{}]);
  app.dataStore={'2026-09-01':rows};
  app.elBtnClearSearch={style:{}};
  app.elSheetContainer.classList={add(){}};
  app.elTableBody={querySelectorAll:()=>[],querySelector:()=>null};
  for(const name of ['clearCrossDateRows','syncMainColumnWidths','updateHistoryDestinationHighlight','loadSearchHistory'])app[name]=()=>{};
  let initialOptions;
  app.renderCrossDateSection=options=>{initialOptions=options;};
  assert.equal(app.hasAnySearchMatches('411'),true);
  app.searchAllDates('411',0);
  assert.deepEqual(Array.from(app.allCrossDateMatchedRows,row=>row.chartNo),['411']);
  assert.equal(initialOptions.selectLatestHistory,true);
  app.dataStore['2026-09-01']=rows.slice(1);
  assert.equal(app.hasAnySearchMatches('411'),false);
  app.searchAllDates('411',0);
  assert.equal(app.allCrossDateMatchedRows.length,0);
  app.dataStore['2026-09-01']=[{chartNo:'T411',name:'문자번호'},{chartNo:'T41123',name:'긴 문자번호'}];
  app.searchAllDates('t411',0);
  assert.deepEqual(Array.from(app.allCrossDateMatchedRows,row=>row.chartNo),['T411']);
});


test('asynchronous history refresh restores the selected row header after rebuilding cached-scroll results', () => {
  const {app}=createApp([{}]);
  const older={name:'검색 환자',part:'허리',_sourceDate:'2026-09-01',_sourceRowIdx:0};
  const latest={name:'검색 환자',part:'손목',_sourceDate:'2026-10-01',_sourceRowIdx:0};
  app.crossDateResults=[older,latest];app.isCrossDateRowSelected=true;
  app.crossDateSelection={startRow:1,endRow:1,minRow:1,maxRow:1,startCol:0,endCol:9,minCol:0,maxCol:9};
  app.activeCell=null;app.dataStore={'2026-09-01':[older],'2026-10-01':[latest]};
  app.elSearchInput.value='검색 환자';app.elBtnClearSearch={style:{}};
  app.elSheetContainer.classList={add(){}};
  app.elTableBody={querySelectorAll:()=>[],querySelector:()=>null};
  app.loadSearchHistory=app.syncMainColumnWidths=app.updateHistoryDestinationHighlight=()=>{};
  app.clearCrossDateRows=()=>{app.crossDateSelection=null;app.isCrossDateRowSelected=false;};
  app.renderCrossDateSection=()=>{app.crossDateResults=app.allCrossDateMatchedRows;};
  let selected;
  app.selectCrossDateRow=index=>{selected=index;app.isCrossDateRowSelected=true;app.crossDateSelection={startRow:index,endRow:index,minRow:index,maxRow:index,startCol:0,endCol:9,minCol:0,maxCol:9};};
  app.searchAllDates('검색 환자',undefined,{preserveCurrentSelection:true});
  assert.equal(selected,1);assert.equal(app.isCrossDateRowSelected,true);
  assert.equal(app.crossDateSelection.minCol,0);assert.equal(app.crossDateSelection.maxCol,9);
  // Main table repaint clears its nodes first but forwards the same history snapshot.
  app.pendingHistorySearchSelection=app.captureHistorySearchSelection();
  app.clearCrossDateRows();selected=null;
  app.searchAllDates('검색 환자',undefined,{preserveCurrentSelection:true});
  assert.equal(selected,1);assert.equal(app.pendingHistorySearchSelection,null);
});

test('history selection restores by source identity after indices shift, while current cells are left alone', () => {
  const {app}=createApp();
  const a={_sourceDate:'2026-09-01',_sourceRowIdx:0},b={_sourceDate:'2026-10-01',_sourceRowIdx:2};
  app.crossDateResults=[a,b];app.isCrossDateRowSelected=true;
  app.crossDateSelection={startRow:1,endRow:1,startCol:0,endCol:9};
  const snapshot=app.captureHistorySearchSelection();
  app.crossDateResults=[{_sourceDate:'2025-01-01',_sourceRowIdx:0},a,b];
  let selected;app.selectCrossDateRow=index=>{selected=index;};
  app.restoreHistorySearchSelection(snapshot);assert.equal(selected,2);
  app.crossDateResults=[a];app.restoreHistorySearchSelection(snapshot);assert.equal(selected,0);
  app.crossDateSelection=null;app.activeCell={rowIdx:0,colKey:'name'};
  assert.equal(app.captureHistorySearchSelection(),null);
});

test('closing history and no-results keeps the native name editor focused for the first IME key', () => {
  for (const closing of ['origin', 'notFound']) {
    const rows=[{name:'가상환자'}];
    const {app,context}=createApp(rows);
    let editorFocus=0;
    const input={focus(){editorFocus++;}},cell={};
    app.elTableBody.querySelector=selector=>selector.endsWith(' input') ? input : cell;
    app.elSheetContainer.focus=()=>assert.fail('returning to the sheet loses the native IME context');
    app.selectCell=(rowIdx,colKey)=>{app.activeCell={rowIdx,colKey};};
    app.ensureCurrentCellVisible=()=>{};
    app.focusSelectedCellEditor=context.App.prototype.focusSelectedCellEditor;
    if(closing==='origin') {
      app.historyOriginSelection={date:app.currentDate,row:rows[0],colKey:'name'};
      app.restoreHistoryOriginSelection();
    } else {
      app.searchNotFoundReturnTarget={date:app.currentDate,row:rows[0]};
      app.closeSearchNotFoundModal();
    }
    assert.deepEqual(app.activeCell,{rowIdx:0,colKey:'name'});
    assert.equal(editorFocus,1);
  }
});

test('native name search commits its highlighted autocomplete name before searching the same row', () => {
  for (const modifier of ['ctrlKey','metaKey']) for (const selectedIndex of [0,1,2]) {
    const {app}=createApp([{name:'이추'}]);
    const cell={dataset:{row:'0',col:'name'}};
    const input={tagName:'INPUT',value:'이추',classList:{contains:()=>false},closest:()=>cell,blur(){app.autocompleteState=null;this.value='이추';}};
    input.commitAutocompleteValue=value=>{app.getCurrentRows()[0].name=value;app.autocompleteState=null;return true;};
    app.autocompleteState={rowIdx:0,colKey:'name',input,candidates:['이추','이춘식','이춘화'],selectedIndex};
    app.isAutocompleteOpen=()=>true;
    app.closeAutocompleteMenu=()=>{app.autocompleteState=null;};
    let searched;app.searchPatientHistory=(...args)=>{searched=args;};
    app.handlePatientEditorSearchShortcut({key:'Process',code:'KeyF',keyCode:229,isComposing:true,[modifier]:true,target:input,preventDefault(){},stopPropagation(){}});
    assert.deepEqual(searched,[['이추','이춘식','이춘화'][selectedIndex],0]);
    assert.equal(app.getCurrentRows()[0].name,searched[0]);
    assert.equal(app.getHistoryDestinationIndex({name:searched[0],chartNo:'123'},0),0);
  }
});

test('patient search uses the live value when no own name autocomplete candidate is highlighted', () => {
  for (const mode of ['closed','unselected','otherRow','otherInput','chart']) {
    const {app}=createApp([{name:'입력한이름',chartNo:'411'}]);
    const colKey=mode==='chart'?'chartNo':'name';
    const cell={dataset:{row:'0',col:colKey}};
    const input={tagName:'INPUT',value:colKey==='name'?'입력한이름':'411',classList:{contains:()=>false},closest:()=>cell,blur(){}};
    app.autocompleteState={rowIdx:mode==='otherRow'?1:0,colKey:'name',input:mode==='otherInput'?{}:input,candidates:['다른이름'],selectedIndex:mode==='unselected'?-1:0};
    app.isAutocompleteOpen=()=>mode!=='closed';app.closeAutocompleteMenu=()=>{};
    let searched, prompted;
    app.searchPatientHistory=(...args)=>{searched=args;};
    app.openSearchPromptModal=(...args)=>{prompted=args;};
    app.handlePatientEditorSearchShortcut({key:'f',code:'KeyF',ctrlKey:true,target:input,preventDefault(){},stopPropagation(){}});
    assert.deepEqual(searched,[input.value,0]);
    assert.equal(prompted, undefined);
  }
});

test('missing prompt searches report immediately after one history load without forced redownload', async () => {
  for(const period of ['3months','6months','1year_plus']) {
    const {app}=createApp([{}]);app.dataStore={};app.supabaseClient={};
    app.getSearchPeriod=()=>period;app.elSearchPromptInput={value:'없는가상이름'};app.searchPromptTargetRowIdx=0;
    let loads=0,shown=false;app.loadSearchHistory=async force=>{assert.equal(force,undefined);loads++;};
    app.closeSearchPromptModal=()=>{};app.showSearchNotFoundModal=()=>{shown=true;};
    await app.submitSearchPrompt();assert.equal(loads,1);assert.equal(shown,true);assert.equal(app.searchPromptSubmitting,false);
  }
});

test('Windows removed-editor handoff completes the captured autocomplete name and colors in the original row', () => {
  const rows=[{name:'가상추'},{}],{app}=createApp(rows);
  app.dataStore={'2026-09-29':[{name:'가상춘식',chartNo:'999',_textColors:{name:'#ff0000'}}]};
  const input={tagName:'INPUT',value:'가상추',classList:{contains:()=>false},closest:()=>null,blur(){},commitAutocompleteValue(){return false;}};
  app.rememberPatientSearchDraft(0,'name',input);
  app.autocompleteState={rowIdx:0,colKey:'name',input,candidates:['가상추','가상춘식'],selectedIndex:1,query:'가상추'};
  app.isAutocompleteOpen=()=>true;app.closeAutocompleteMenu=()=>{};app.refreshNewPatientRows=()=>{};
  app.elTableBody.querySelector=()=>null;
  let searched;app.searchPatientHistory=(...args)=>{searched=args;};
  app.handlePatientEditorSearchShortcut({key:'f',code:'KeyF',ctrlKey:true,target:{tagName:'DIV',closest:()=>null},preventDefault(){},stopPropagation(){}});
  assert.equal(rows[0].name,'가상춘식');assert.equal(rows[0]._textColors.name,'#ff0000');
  assert.deepEqual(searched,['가상춘식',0]);
  assert.equal(app.getHistoryDestinationIndex({name:'가상춘식',chartNo:'999'},0),0);
  assert.equal(rows[1].name,undefined);
});

test('slow prompt search exposes pending state, ignores duplicate submission and completes once', async () => {
  const { app } = createApp([{}]);
  app.elSearchPromptInput = { value: '가상환자', setAttribute() {}, removeAttribute() {} };
  app.elBtnSearchPromptSubmit = { innerHTML: '검색 <span>Enter</span>', disabled: false };
  app.searchPromptTargetRowIdx = 0;
  app.supabaseClient = {};
  let finish, loads = 0, searches = 0;
  app.loadSearchHistory = () => { loads++; return new Promise(resolve => { finish = resolve; }); };
  app.searchAllDates = () => searches++;
  const pending = app.submitSearchPrompt();
  assert.equal(app.elBtnSearchPromptSubmit.disabled, true);
  assert.equal(app.elBtnSearchPromptSubmit.textContent, '검색 중');
  await app.submitSearchPrompt();
  assert.equal(loads, 1);
  app.cloudSearchHistory = { '2026-10-01': [{ name: '가상환자' }] };
  finish(true); await pending;
  assert.equal(searches, 1);
  assert.equal(app.elBtnSearchPromptSubmit.disabled, false);
  assert.equal(app.elBtnSearchPromptSubmit.innerHTML, '검색 <span>Enter</span>');
  assert.equal(app.searchPromptSubmitting, false);
});

test('failed prompt history load permits retry and does not falsely report missing history', async () => {
  const { app } = createApp([{}]);
  app.elSearchPromptInput = { value: '가상환자' }; app.searchPromptTargetRowIdx = 0;
  app.supabaseClient = {};
  let misses = 0, searches = 0, message = '';
  app.showSearchNotFoundModal = () => misses++;
  app.showSaveIndicator = value => { message = value; };
  app.searchAllDates = () => searches++;
  app.loadSearchHistory = async () => { app.searchHistoryLoadError = new Error('offline'); };
  await app.submitSearchPrompt();
  assert.equal(misses, 0); assert.equal(searches, 0); assert.match(message, /연결/);
  assert.equal(app.searchPromptSubmitting, false);
  app.loadSearchHistory = async () => { app.searchHistoryLoadError = null; };
  await app.submitSearchPrompt(); assert.equal(misses, 1);
  app.cloudSearchHistory = { '2026-10-01': [{ name: '가상환자' }] };
  await app.submitSearchPrompt(); assert.equal(searches, 1);
});

test('closing a pending search discards its late result and releases the submission guard', async () => {
  const { app } = createApp([{}]);
  app.elSearchPromptModal = { style: { display: 'flex' } };
  app.elSearchPromptInput = { value: '가상환자' }; app.searchPromptTargetRowIdx = 0;
  app.supabaseClient = {}; let finish;
  app.loadSearchHistory = () => new Promise(resolve => { finish = resolve; });
  app.searchAllDates = app.showSearchNotFoundModal = () => assert.fail('closed search must not render');
  const pending = app.submitSearchPrompt();
  app.closeSearchPromptModal(); finish(true); await pending;
  assert.equal(app.searchPromptSubmitting, false);
});

test('IME Process/229 Enter searches the final Korean text once without swallowing composition confirmation',()=>{
  for(const code of ['Enter','NumpadEnter']) {
    const {app,context}=createApp();let queued,blurred=0,searched=[];
    context.setTimeout=fn=>{queued=fn;return 1;};
    app.elSearchPromptInput={value:'가상환',blur(){blurred++;}};
    app.submitSearchPrompt=()=>{searched.push(app.elSearchPromptInput.value);};
    const event={key:'Process',code,keyCode:229,isComposing:true,stopPropagation(){},preventDefault(){assert.fail('native IME must confirm its text');}};
    app.handleSearchPromptKeyDown(event);
    app.handleSearchPromptKeyDown({...event,repeat:true});
    app.handleSearchPromptKeyDown({...event,key:'Enter',keyCode:13,isComposing:false});
    assert.equal(searched.length,0);
    app.elSearchPromptInput.value='가상환자';queued();
    assert.deepEqual(searched,['가상환자']);assert.equal(blurred,1);
    assert.equal(app.searchPromptEnterPending,false);
    app.handleSearchPromptKeyDown({...event,code:'KeyA'});
    assert.equal(searched.length,1);
  }
});

test('closing and reopening search immediately permits new Enter while the previous lookup is still unresolved',async()=>{
  const {app}=createSearchPrompt();
  const button=app.elBtnSearchPromptSubmit={innerHTML:'검색 <span>Enter</span>',disabled:false};
  app.supabaseClient={};const finish=[];const searched=[];
  app.loadSearchHistory=()=>new Promise(resolve=>finish.push(resolve));
  app.hasRecordedPatientValue=()=>false;app.searchAllDates=query=>searched.push(query);
  app.openSearchPromptModal(0,'첫검색');const first=app.submitSearchPrompt();
  assert.equal(button.disabled,true);
  app.closeSearchPromptModal();
  assert.equal(app.searchPromptSubmitting,false);assert.equal(button.disabled,false);
  app.openSearchPromptModal(0,'새검색');const second=app.submitSearchPrompt();
  await first;
  assert.equal(finish.length,2);assert.equal(app.searchPromptSubmitting,true);
  finish[0](true);await Promise.resolve();await Promise.resolve();
  assert.equal(app.searchPromptSubmitting,true);assert.equal(button.disabled,true);
  app.hasRecordedPatientValue=()=>true;finish[1](true);await second;
  assert.deepEqual(searched,['새검색']);assert.equal(button.disabled,false);
  assert.equal(button.innerHTML,'검색 <span>Enter</span>');
});

test('closing search invalidates a queued IME Enter before it can submit another dialog',()=>{
  const {app,context}=createSearchPrompt();let queued;
  app.openSearchPromptModal(0,'가상');context.setTimeout=fn=>{queued=fn;return 1;};
  app.submitSearchPrompt=()=>assert.fail('cancelled Enter must not submit');
  app.handleSearchPromptKeyDown({key:'Process',code:'Enter',keyCode:229,isComposing:true,stopPropagation(){}});
  app.closeSearchPromptModal();queued();assert.equal(app.searchPromptEnterPending,false);
});

test('current-date search highlights all matching name rows instead of the empty Apply destination', () => {
  const {app}=createApp([{name:'다른가상'}, {name:'일치가상',chartNo:'123'}, {name:'일치가상',chartNo:'456'}, {}]);
  app.includeCurrentDateSearch=true;app.elSearchInput.value='일치가상';
  const marks=Array.from({length:4},()=>new Set());
  const rows=marks.map(classes=>({classList:{add:k=>classes.add(k),remove:k=>classes.delete(k)},querySelector:()=>null}));
  app.elTableBody={querySelectorAll:()=>rows,querySelector:selector=>rows[Number(selector.match(/data-row-idx="(\d+)"/)?.[1])]};
  app.updateHistoryDestinationHighlight({name:'일치가상'});
  assert.deepEqual(marks.map((m,i)=>m.has('history-destination-row')?i:null).filter(i=>i!==null),[1,2]);
  app.includeCurrentDateSearch=false;
  app.updateHistoryDestinationHighlight();
  assert.deepEqual(marks.map((m,i)=>m.has('history-destination-row')?i:null).filter(i=>i!==null),[0]);
});

test('table refresh restores patient search focus and its exact text selection without resetting live input', () => {
  const {app,context}=createApp();let focuses=0,selections=0;
  const input={value:'가상대기',selectionStart:0,selectionEnd:4,selectionDirection:'backward',
    focus(){focuses++;context.document.activeElement=this;},
    setSelectionRange(start,end,direction){selections++;this.selectionStart=start;this.selectionEnd=end;this.selectionDirection=direction;}};
  app.elSearchPromptInput=input;app.elSearchPromptModal={style:{display:'flex'},contains:element=>element===input};
  context.document.activeElement=input;app.searchPromptRequestId=5;
  const snapshot=app.captureSearchPromptFocus();
  app.restoreSearchPromptFocus(snapshot);
  assert.equal(focuses,0);assert.equal(selections,0,'unchanged native selection must not be rewritten');
  context.document.activeElement={};input.selectionStart=input.selectionEnd=4;
  app.restoreSearchPromptFocus(snapshot);
  assert.equal(context.document.activeElement,input);
  assert.equal(input.selectionStart,0);assert.equal(input.selectionEnd,4);assert.equal(input.selectionDirection,'backward');
  input.value='수정된가상';input.selectionStart=input.selectionEnd=5;
  app.restoreSearchPromptFocus(snapshot);
  assert.equal(input.selectionStart,5,'do not restore a stale selection after the query changes');
  app.elSearchPromptModal.style.display='none';context.document.activeElement={};
  app.restoreSearchPromptFocus(snapshot);assert.equal(focuses,1,'closed prompts cannot reclaim focus');
});

test('background armed cell restoration does not focus or open an editor while the search prompt is visible', () => {
  const {app}=createApp([{name:'가상대기'}]);
  app.elSearchPromptModal={style:{display:'flex'}};
  app.loadSearchHistory=()=>assert.fail('must not start a background editor');
  app.startInlineEdit(0,'name',{},true);
});

test('cloud search refresh waits for native editing to end and coalesces focus transitions', () => {
  const {app,context}=createApp([{}]);const events=new Map(),tasks=[];let editing=true,refreshes=0;
  context.document.addEventListener=(type,fn)=>events.set(type,fn);
  context.document.removeEventListener=(type,fn)=>{if(events.get(type)===fn)events.delete(type);};
  context.setTimeout=fn=>{tasks.push(fn);};
  app.elSearchInput.value='가상환자';app.isEditingCell=()=>editing;
  app.searchAllDates=query=>{assert.equal(query,'새가상환자');refreshes++;};
  app.refreshLoadedSearchResults();app.refreshLoadedSearchResults();
  assert.equal(events.size,2);assert.equal(refreshes,0);
  events.get('focusout')();tasks.shift()();
  assert.equal(refreshes,0,'moving directly to another editor must not replace it');
  assert.equal(events.size,2);
  editing=false;app.elSearchInput.value='새가상환자';
  events.get('focusin')();tasks.shift()();
  assert.equal(events.size,0);assert.equal(refreshes,1);
});

test('clearing search cancels a deferred table refresh without rendering old results', () => {
  const {app,context}=createApp([{}]);const events=new Map();
  context.document.addEventListener=(type,fn)=>events.set(type,fn);
  context.document.removeEventListener=type=>events.delete(type);
  app.elSearchInput.value='가상환자';app.isEditingCell=()=>true;
  app.searchAllDates=()=>assert.fail('cleared search must stay closed');
  app.refreshLoadedSearchResults();assert.equal(events.size,2);
  app.elSearchInput.value='';app.refreshLoadedSearchResults();
  assert.equal(events.size,0);assert.equal(app.searchHistoryFocusCleanup,null);
});


test('interrupted pointer selection releases all drag guards without changing data or the selected range', () => {
  const {app}=createApp([{name:'가상환자'}]);const range={minRow:0,maxRow:0,minCol:0,maxCol:3};
  app.selectedRange=range;const before=JSON.stringify(app.dataStore);let cancelled=0;
  const classes=new Set(['is-selecting','is-fill-dragging']);
  app.elSheetContainer.classList={remove(...names){names.forEach(name=>classes.delete(name));}};
  app.cancelFillDrag=()=>{cancelled++;app.fillDrag=null;};
  let resizeCancelled=0;app.endColumnResize=()=>{resizeCancelled++;};
  Object.assign(app,{fillDrag:{},isSelectingCrossDate:true,isSelectingRange:true,isSelectingRows:true,_isRowDragging:true,_rowDragAnchor:0,columnDragAnchor:'name'});
  app.cancelSheetPointerInteraction();
  for(const key of ['isSelectingCrossDate','isSelectingRange','isSelectingRows','_isRowDragging'])assert.equal(app[key],false);
  assert.equal(app._rowDragAnchor,undefined);assert.equal(classes.size,0);assert.equal(cancelled,1);
  assert.equal(app.columnDragAnchor,null);assert.equal(resizeCancelled,1);
  assert.equal(app.selectedRange,range);assert.equal(JSON.stringify(app.dataStore),before);
});


test('a local patient hit opens the search immediately while its first cloud refresh remains pending', async () => {
  for (const direct of [false, true]) {
    const {app}=createApp([{}]);
    const local={'2026-10-03':[{name:'가상환자',chartNo:'731'}]};
    app.dataStore=local;app.supabaseClient={};app.searchHistoryLoadedAt=0;
    let loads=0,reads=0,rendered;
    app.loadSearchHistory=()=>{loads++;return new Promise(()=>{});};
    const read=app.getSearchDataStore.bind(app);
    app.getSearchDataStore=()=>{reads++;return read();};
    app.searchAllDates=(q,row,options)=>{rendered={q,row,options};};
    app.elSearchPromptInput={value:'가상환자'};app.searchPromptTargetRowIdx=0;
    const pending=direct?app.searchPatientHistory('가상환자',0):app.submitSearchPrompt();
    assert.equal(rendered.q,'가상환자','a known patient must render before network resolves');
    assert.equal(rendered.options.searchStore['2026-10-03'],local['2026-10-03']);
    assert.equal(reads,1,'matching and rendering share one transaction snapshot');
    assert.equal(loads,1);
    await pending;
  }
});

test('a cached-history miss waits for changed server records instead of reporting no match early', async () => {
  const {app}=createApp([{}]);app.supabaseClient={};app.searchHistoryLoadedAt=Date.now();
  let finish,rendered=false,misses=0;
  app.loadSearchHistory=()=>new Promise(resolve=>{finish=resolve;});
  app.elSearchPromptInput={value:'가상새환자'};app.searchPromptTargetRowIdx=0;
  app.searchAllDates=(query,row,{searchStore})=>{rendered=true;assert.equal(searchStore['2026-10-02'][0].name,query);};
  app.showSearchNotFoundModal=()=>{misses++;};
  const pending=app.submitSearchPrompt();
  assert.equal(rendered,false);assert.equal(misses,0);assert.equal(app.searchPromptSubmitting,true);
  app.cloudSearchHistory={'2026-10-02':[{name:'가상새환자'}]};finish(true);await pending;
  assert.equal(rendered,true);assert.equal(misses,0);
});

test('search snapshots do not outlive a lookup after local edits or incoming cloud changes', () => {
  const {app}=createApp([{}]);
  app.dataStore['2026-10-03']=[{name:'가상환자',chartNo:'731'}];
  const first=app.preparePatientHistorySearch('가상환자',0);
  assert.equal(first.exists,true);
  app.dataStore['2026-10-03'][0].name='바뀐가상환자';
  assert.equal(app.preparePatientHistorySearch('가상환자',0).exists,false);
  assert.equal(app.preparePatientHistorySearch('바뀐가상환자',0).exists,true);
  app.cloudSearchHistory={'2026-10-02':[{name:'서버가상환자'}]};
  const next=app.preparePatientHistorySearch('서버가상환자',0);
  assert.equal(next.exists,true);assert.notEqual(first.searchStore,next.searchStore);
});

test('cancelling a pending lookup skips a second expensive history snapshot', async () => {
  const {app}=createApp([{}]);app.supabaseClient={};
  app.loadSearchHistory=()=>new Promise(()=>{});
  let cancel,reads=0;
  const cancelled=new Promise(resolve=>{cancel=resolve;});
  const read=app.getSearchDataStore.bind(app);
  app.getSearchDataStore=()=>{reads++;return read();};
  const pending=app.preparePatientHistorySearch('없는가상환자',0,cancelled);
  assert.equal(reads,1);cancel();
  assert.equal((await pending).exists,false);
  assert.equal(reads,1,'cancel must not trigger another merge or scan');
});

test('an earlier direct lookup cannot replace a newer direct or dialog search after a slow refresh', async () => {
  for(const dialog of [false,true]) {
    const {app}=createApp([{}]);app.supabaseClient={};app.searchHistoryLoadedAt=Date.now();
    app.dataStore['2026-10-03']=[{name:'최신가상환자'}];
    let finish;const refresh=new Promise(resolve=>{finish=resolve;});
    app.loadSearchHistory=()=>refresh;
    const searched=[];app.searchAllDates=query=>searched.push(query);
    const old=app.searchPatientHistory('이전가상환자',0);
    if(dialog){app.elSearchPromptInput={value:'최신가상환자'};app.searchPromptTargetRowIdx=0;await app.submitSearchPrompt();}
    else await app.searchPatientHistory('최신가상환자',0);
    app.cloudSearchHistory={'2026-10-02':[{name:'이전가상환자'}]};finish(true);
    assert.equal(await old,false);
    assert.deepEqual(searched,['최신가상환자']);
  }
});

test('clearing notes retains selection when duplicate dates collapse into a new representative', () => {
  const {app,context}=createApp();
  const first={name:'가상환자',specialNote:'',_sourceDate:'2026-09-01',_sourceRowIdx:0};
  const last={...first,_sourceDate:'2026-10-01'};
  app.crossDateResults=[first,last];
  app.crossDateSelection={startRow:0,endRow:1,startCol:9,endCol:9};
  context.document.activeElement=app.elSheetContainer;
  const snapshot=app.captureHistorySearchSelection();
  app.allCrossDateMatchedRows=[first,last];app.crossDateResults=[last];
  const selected=[];let focused=0;
  app.selectCrossDateCell=(...args)=>selected.push(args);
  app.elSheetContainer.focus=()=>focused++;
  app.restoreHistorySearchSelection(snapshot);
  assert.deepEqual(selected,[[0,9]]);
  assert.equal(focused,1);
});

test('date toggles and refreshes remap sparse selection by exact source without selecting gaps', () => {
  const {app}=createApp();
  const sources=Array.from({length:5},(_,i)=>({_sourceDate:'2026-09-0'+(i+1),_sourceRowIdx:0}));
  app.crossDateResults=[sources[1],sources[4]];
  app.crossDateSelection={minRow:0,maxRow:1,minCol:9,maxCol:9,startRow:0,endRow:1,startCol:9,endCol:9};
  app.selectedCellKind='history';app.selectedCellSet=new Set(['0:9','1:9']);
  app.elSelectedCellCoords={};app.elFormulaInput={};
  const snapshot=app.captureHistorySearchSelection();
  app.crossDateResults=sources;
  app.clearHeaderSelections=()=>{app.selectedCellSet=null;app.crossDateSelection=null;};
  app.paintCellSet=app.updateHistoryDestinationHighlight=()=>{};
  app.restoreHistorySearchSelection(snapshot);
  assert.deepEqual([...app.selectedCellSet],['1:9','4:9']);
  assert.equal(app.isSelectedCoordinate(2,9),false);assert.equal(app.isSelectedCoordinate(3,9),false);
  assert.equal(app.isSelectedCoordinate(1,9),true);
  const expanded=app.captureHistorySearchSelection();
  app.crossDateResults=[sources[4]];app.restoreHistorySearchSelection(expanded);
  assert.deepEqual([...app.selectedCellSet],['0:9']);
});


function koreanPromptFixture(platform='MacIntel') {
  const {app,context}=createSearchPrompt();
  context.navigator={platform};
  const input=app.elSearchPromptInput;
  input.dataset={};input.selectionStart=input.selectionEnd=0;
  input.setSelectionRange=(start,end)=>{input.selectionStart=start;input.selectionEnd=end;};
  input.select=()=>input.setSelectionRange(0,input.value.length);
  app.openSearchPromptModal(0,'');
  return {app,input,context};
}
function promptKey(key,options={}) {
  return {type:'keydown',key,code:/^[a-zA-Z]$/.test(key)?'Key'+key.toUpperCase():key,
    isComposing:false,preventDefault(){this.defaultPrevented=true;},stopPropagation(){},...options};
}
function promptType(app,keys) {for(const key of keys)app.handleSearchPromptKeyDown(promptKey(key));}

test('releasing the search shortcut allows immediate native input without a keydown', () => {
  for (const release of [{key:'Control'}, {key:'Meta'}, {key:'Process', code:'KeyF'}]) {
    const {app, input} = koreanPromptFixture();
    app.historyApplyBlockedKey = 'f';
    app.releaseHistorySearchKey(release);
    app.handleSearchPromptCompositionStart({type:'compositionstart', data:''});
    for (const text of ['ㅊ', '초', '최']) {
      input.value = text;
      app.handleSearchPromptInput({type:'input', inputType:'insertCompositionText', data:text, isComposing:true});
      assert.equal(input.value, text);
    }
    app.handleSearchPromptInput({type:'compositionend', data:'최'});
    assert.equal(input.value, '최');
  }
});

test('an unidentified IME typing key releases the search guard even if shortcut keyup was lost', () => {
  const {app, input} = koreanPromptFixture('Win32');
  app.historyApplyBlockedKey = 'f';
  app.historySearchKeyAt = Date.now();
  app.handleSearchPromptKeyDown(promptKey('Process', {code:'Unidentified', keyCode:229}));
  app.handleSearchPromptCompositionStart({type:'compositionstart', data:''});
  input.value = 'ㅊ';
  app.handleSearchPromptInput({type:'input', inputType:'insertCompositionText', data:'ㅊ', isComposing:true});
  assert.equal(input.value, 'ㅊ');
});

test('a software-composed search only suppresses a replay of its own letter', () => {
  for (const beforeInput of [true, false]) {
    const {app, input} = koreanPromptFixture();
    promptType(app, 'rla');
    const insert = {inputType:'insertText', data:'ㅊ', isComposing:false, cancelable:true,
      preventDefault() { assert.fail('fresh input was cancelled'); }};
    if (beforeInput) app.handleSearchPromptBeforeInput({...insert, type:'beforeinput'});
    input.value += 'ㅊ';
    app.handleSearchPromptInput({...insert, type:'input'});
    assert.equal(input.value, '김ㅊ');
  }
});

test('only a C overlapping the opening modifier in a blank prompt starts 최', () => {
  for (const modifier of ['ctrlKey', 'metaKey']) {
    const {app, input} = koreanPromptFixture();
    const open = value => {
      app.historyApplyBlockedKey = 'f';
      app.historySearchKeyAt = Date.now();
      app.openSearchPromptModal(0, value);
      app.releaseHistorySearchKey({key:'f', code:'KeyF', [modifier]:true});
    };
    open('');
    app.handleSearchPromptKeyDown(promptKey('c', {[modifier]:true}));
    app.releaseHistorySearchKey({key:modifier === 'ctrlKey' ? 'Control' : 'Meta'});
    promptType(app, 'hl');
    assert.equal(input.value, '최');
    for (const initial of ['', '기존']) {
      open(initial);
      if (!initial) app.releaseHistorySearchKey({key:modifier === 'ctrlKey' ? 'Control' : 'Meta'});
      const copy = promptKey('c', {[modifier]:true});
      app.handleSearchPromptKeyDown(copy);
      assert.ok(!copy.defaultPrevented);
      assert.equal(input.value, initial);
    }
  }
});

test('search prompt composes rapid Latin keys as Korean on Windows and Mac regardless of English input state',()=>{
  for(const platform of ['MacIntel','Win32']) {
    const {app,input}=koreanPromptFixture(platform);
    for(let i=0;i<100;i++) {
      input.select();promptType(app,'rlarktkd');assert.equal(input.value,'김가상');
      // A late duplicate native input must keep the software-owned value once.
      input.value+='d';
      app.handleSearchPromptInput({type:'input',inputType:'insertText',data:'d',isComposing:false});
      assert.equal(input.value,'김가상');
    }
  }
});

test('prompt software Backspace, caret replacement and language keys never resurrect an earlier buffer',()=>{
  const {app,input}=koreanPromptFixture();
  promptType(app,'rla');app.handleSearchPromptKeyDown(promptKey('Backspace'));assert.equal(input.value,'기');
  input.select();promptType(app,'gjsfl');assert.equal(input.value,app.convertEngToHangul('gjsfl'));
  input.setSelectionRange(0,input.value.length);
  app.handleSearchPromptKeyDown(promptKey('Backspace'));
  input.value='';input.setSelectionRange(0,0);
  app.handleSearchPromptBeforeInput({type:'beforeinput',inputType:'deleteContentBackward'});
  app.handleSearchPromptInput({type:'input',inputType:'deleteContentBackward',isComposing:false});
  app.handleSearchPromptKeyDown(promptKey('CapsLock'));
  promptType(app,'rlarktkd');assert.equal(input.value,'김가상');
});

test('native Korean composition stays untouched and can alternate with fast software Korean',()=>{
  for(const platform of ['MacIntel','Win32']) {
    const {app,input}=koreanPromptFixture(platform);
    promptType(app,'rla');
    app.handleSearchPromptKeyDown(promptKey('Process',{code:'KeyR',keyCode:229,isComposing:true}));
    app.handleSearchPromptCompositionStart({type:'compositionstart'});
    for(const value of ['김ㄱ','김가','김갓','김가사','김가상']) {
      input.value=value;input.setSelectionRange(value.length,value.length);
      app.handleSearchPromptInput({type:'input',inputType:'insertCompositionText',data:value.slice(1),isComposing:true});
      assert.equal(input.value,value,'live IME value must stay unchanged');
    }
    app.handleSearchPromptInput({type:'compositionend',data:'가상'});
    promptType(app,'rla');assert.equal(input.value,'김가상김');
    // A definite new non-composing letter also recovers a missing compositionend.
    input.dataset.nativeComposing='true';promptType(app,'rla');assert.equal(input.value,'김가상김김');
  }
});

test('chart numbers, paste and shortcuts keep normal search input semantics',()=>{
  const {app,input}=koreanPromptFixture();
  promptType(app,'rla');
  assert.equal(app.handleSearchPromptKoreanKey(promptKey('1')),false);
  input.value='12345';input.setSelectionRange(5,5);
  app.handleSearchPromptBeforeInput({type:'beforeinput',inputType:'insertFromPaste'});
  app.handleSearchPromptInput({type:'input',inputType:'insertFromPaste',isComposing:false,data:'12345'});
  assert.equal(input.value,'12345');
  assert.equal(app.handleSearchPromptKoreanKey(promptKey('a',{ctrlKey:true})),false);
  assert.equal(app.handleSearchPromptKoreanKey(promptKey('v',{metaKey:true})),false);
  promptType(app,'rla');assert.equal(input.value,'12345김');
  app.closeSearchPromptModal();
  const previous=input.value;
  input.value='late';app.handleSearchPromptInput({type:'compositionend',data:'late'});
  app.openSearchPromptModal(0,previous);input.select();promptType(app,'rla');assert.equal(input.value,'김');
});

test('Ctrl/Cmd+F from other cells and history non-name cells opens search prompt with empty string', () => {
  for (const modifier of ['ctrlKey', 'metaKey']) {
    for (const colKey of ['no', 'gender', 'part', 'prescription', 'extra', 'writer', 'memo', 'specialNote', 'visitTime']) {
      const { app } = createApp([{ [colKey]: '입력된값', name: '김환자' }]);
      app.activeCell = { rowIdx: 0, colKey };
      let prompt;
      app.openSearchPromptModal = (...args) => { prompt = args; };
      app.searchPatientHistory = app.searchAllDates = () => assert.fail('non-name cell must not search directly');
      const cell = { dataset: { row: '0', col: colKey } };
      const liveInput = { tagName: 'INPUT', value: '입력중', classList: { contains: () => false }, closest: () => cell, blur() {} };
      app.handleGlobalKeyDown({ key: 'f', code: 'KeyF', [modifier]: true, target: liveInput, preventDefault() {}, stopPropagation() {} });
      assert.deepEqual(prompt, [0, '']);

      prompt = null;
      const armedInput = { tagName: 'INPUT', value: '입력된값', classList: { contains: k => k === 'is-armed' }, closest: () => cell, blur() {} };
      app.handleGlobalKeyDown({ key: 'f', code: 'KeyF', [modifier]: true, target: armedInput, preventDefault() {}, stopPropagation() {} });
      assert.deepEqual(prompt, [0, '']);
    }
    const { app } = createApp([{ name: '김환자' }]);
    app.crossDateResults = [{ chartNo: '1234', name: '박환자', part: '허리' }];
    let prompt;
    app.openSearchPromptModal = (...args) => { prompt = args; };
    app.crossDateSelection = { endRow: 0, endCol: 2 }; // chartNo
    app.handleGlobalKeyDown({ key: 'f', code: 'KeyF', [modifier]: true, target: { tagName: 'DIV' }, preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(prompt, [0, '']);
    app.crossDateSelection = { endRow: 0, endCol: 3 }; // name
    app.handleGlobalKeyDown({ key: 'f', code: 'KeyF', [modifier]: true, target: { tagName: 'DIV' }, preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(prompt, [0, '박환자']);
  }
});

test('closing search prompt restores active cell native editor and clears stuck input/search guards', () => {
  const rows = [{ name: '가상환자', part: '허리' }];
  const { app, context } = createApp(rows);
  app.activeCell = { rowIdx: 0, colKey: 'part' };
  let restoredEditorFocus = 0, restoredSelect = 0;
  const editorInput = { focus() { restoredEditorFocus++; context.document.activeElement = this; } };
  const cell = { querySelector: sel => sel === 'input' ? editorInput : null, scrollIntoView() {} };
  app.elTableBody.querySelector = sel => sel.endsWith(' input') ? editorInput : cell;
  app.selectCell = (r, c) => { restoredSelect++; app.activeCell = { rowIdx: r, colKey: c }; };
  app.focusSelectedCellEditor = context.App.prototype.focusSelectedCellEditor;
  app.elSearchPromptModal = { style: {}, querySelector: () => null };
  app.elSearchPromptInput = { value: '', focus() { context.document.activeElement = this; }, select() {} };
  app.updateSearchPromptAutocomplete = app.closeSearchPromptAutocomplete = () => {};

  app.guardNextCellInput = true;
  app.presetLeftKeyHeld = true;
  app.leftEditHandoffUntil = Date.now() + 5000;
  app.openSearchPromptModal(0, '');
  assert.equal(app.guardNextCellInput, false);
  assert.equal(app.presetLeftKeyHeld, false);
  assert.equal(app.leftEditHandoffUntil, 0);

  app.directHistorySearchKeyHeld = true;
  app.historyApplyBlockedKey = 'f';
  app.guardNextCellInput = true;
  app.closeSearchPromptModal();
  assert.equal(app.directHistorySearchKeyHeld, false);
  assert.equal(app.historyApplyBlockedKey, null);
  assert.equal(app.guardNextCellInput, false);
  assert.equal(restoredSelect, 1);
  assert.equal(restoredEditorFocus, 1);
  assert.equal(app.historyOriginSelection, undefined);
});

test('Ctrl/Cmd+F while composing Korean in a non-name cell commits the cell and blocks trailing syllable leak into search prompt', () => {
  for (const modifier of ['ctrlKey', 'metaKey']) {
    for (const keyVariant of [
      { key: 'f', code: 'KeyF', keyCode: 70 },
      { key: 'ㄹ', code: 'KeyF', keyCode: 70 },
      { key: 'Process', code: 'KeyF', keyCode: 229, isComposing: true },
    ]) {
      const { app, input: promptInput, context } = koreanPromptFixture('MacIntel');
      const rows = [{ name: '박환자', part: '' }];
      app.getCurrentRows = () => rows;
      app.activeCell = { rowIdx: 0, colKey: 'part' };
      const cell = { dataset: { row: '0', col: 'part' } };
      let committedCellText = null;
      const cellEditor = {
        tagName: 'INPUT',
        value: '허리',
        dataset: { composing: 'true', nativeComposing: 'true' },
        classList: { contains: () => false },
        closest: () => cell,
        commitAutocompleteValue() {
          committedCellText = this.value;
          rows[0].part = this.value;
          this.dataset.composing = 'false';
          this.dataset.nativeComposing = 'false';
          return true;
        },
        blur() {
          rows[0].part = this.value;
        },
      };
      context.document.activeElement = cellEditor;
      app.elTableBody.querySelector = sel => sel.includes('input') ? cellEditor : cell;

      app.handleGlobalKeyDown({
        ...keyVariant,
        [modifier]: true,
        target: cellEditor,
        preventDefault() {},
        stopPropagation() {},
      });

      assert.equal(committedCellText, '허리', 'active non-name cell text must be committed intact');
      assert.equal(rows[0].part, '허리');
      assert.equal(app.elSearchPromptModal.style.display, 'flex');
      assert.equal(promptInput.value, '', 'search prompt input must start completely empty');
      assert.equal(promptInput.dataset.navigationInputGuard, 'true');

      // Simulate OS IME flushing the trailing syllable ("리" of "허리") into the newly focused search prompt input
      promptInput.value = '리';
      app.handleSearchPromptCompositionStart({ type: 'compositionstart', data: '리', preventDefault() {}, stopPropagation() {} });
      assert.equal(promptInput.value, '');

      promptInput.value = '리';
      app.handleSearchPromptBeforeInput({ type: 'beforeinput', inputType: 'insertCompositionText', data: '리', isComposing: true, preventDefault() {}, stopPropagation() {} });
      assert.equal(promptInput.value, '');

      promptInput.value = '리';
      app.handleSearchPromptInput({ type: 'input', inputType: 'insertCompositionText', data: '리', isComposing: true, preventDefault() {}, stopPropagation() {} });
      assert.equal(promptInput.value, '');

      promptInput.value = '리';
      app.handleSearchPromptInput({ type: 'compositionend', data: '리', preventDefault() {}, stopPropagation() {} });
      assert.equal(promptInput.value, '');

      // Simulate held/replayed F or ㄹ key after shortcut
      app.handleSearchPromptKeyDown(promptKey('ㄹ', { code: 'KeyF', keyCode: 70 }));
      assert.equal(promptInput.value, '');
      assert.equal(promptInput.dataset.navigationInputGuard, 'true');

      // Release modifier/shortcut key and type a fresh query in the search prompt
      app.releaseHistorySearchKey({ key: 'f', code: 'KeyF' });
      promptType(app, 'rla');
      assert.equal(promptInput.dataset.navigationInputGuard, undefined);
      assert.equal(promptInput.value, '김');
    }
  }
});

test('expired input guards do not swallow subsequent IME arrows on a selected cell', () => {
  const { app } = createApp([{}]);
  for (const code of ['ArrowRight', 'ArrowLeft']) {
    const target = { dataset: { navigationInputGuard: 'true', navigationInputGuardUntil: String(Date.now() - 500) } };
    assert.equal(app.consumePresetLeftRepeat({
      key: 'Process', code, keyCode: 229, target, preventDefault() {}, stopPropagation() {},
    }), false);
    assert.equal(target.dataset.navigationInputGuard, undefined);
  }
});

test('after applying history, all four arrows navigate from the armed editor and manual cell selection even under Process/229 IME events and stuck drag/key guards', () => {
  const rows = [
    { name: '첫환자', chartNo: '100', part: '목' },
    { name: '둘째환자', chartNo: '200', part: '허리' },
    {},
  ];
  const { app, context } = createApp(rows);
  const colKeys = ['no', 'gender', 'chartNo', 'name', 'part', 'prescription', 'extra', 'writer', 'memo', 'specialNote', 'visitTime'];
  let activeInput = null;
  context.KeyboardEvent = class {
    constructor(type, options) { Object.assign(this, { type }, options); }
  };
  const cells = new Map();
  for (let r = 0; r < rows.length; r++) {
    colKeys.forEach((col, c) => {
      const cell = {
        dataset: { row: String(r), col, colIdx: String(c), colLetter: String.fromCharCode(65 + c), excelRow: String(r + 1) },
        style: {},
        classList: { add() {}, remove() {}, toggle() {} },
        closest: () => ({ classList: { add() {}, remove() {} }, style: {} }),
        querySelector: sel => sel === 'input' ? cell._input : null,
        querySelectorAll: () => [],
        appendChild: el => { if (el.tagName === 'INPUT') { cell._input = el; activeInput = el; } },
        scrollIntoView() {},
      };
      cells.set(`${r}:${col}`, cell);
    });
  }

  context.document.createElement = tag => {
    const listeners = {};
    const classSet = new Set();
    const el = {
      tagName: tag.toUpperCase(),
      dataset: {},
      style: {},
      value: '',
      isConnected: true,
      _listeners: listeners,
      set className(val) {
        classSet.clear();
        String(val || '').split(/\s+/).filter(Boolean).forEach(n => classSet.add(n));
      },
      get className() { return [...classSet].join(' '); },
      classList: {
        add(...names) { names.forEach(n => classSet.add(n)); },
        remove(...names) { names.forEach(n => classSet.delete(n)); },
        contains(n) { return classSet.has(n); },
        toggle(n, v) { if (v === undefined ? !classSet.has(n) : v) classSet.add(n); else classSet.delete(n); },
      },
      addEventListener(type, fn) { listeners[type] = fn; },
      removeEventListener() {},
      focus() { context.document.activeElement = el; },
      blur() { if (listeners.blur) listeners.blur(); if (context.document.activeElement === el) context.document.activeElement = null; },
      setSelectionRange(s, e) { el.selectionStart = s; el.selectionEnd = e; },
      remove() { el.isConnected = false; },
      matches(sel) { return tag === 'input' && sel.includes('cell-input-element') && (!sel.includes(':not(.is-armed)') || !classSet.has('is-armed')); },
      closest(sel) { return sel === '.excel-cell' ? cells.get(`${app.activeCell?.rowIdx ?? 0}:${app.activeCell?.colKey ?? 'no'}`) : null; },
    };
    return el;
  };

  app.elTableBody = {
    querySelector(sel) {
      const m = sel.match(/\[data-row="(\d+)"\]\[data-col="(\w+)"\](?:\s+input)?/);
      if (!m) return null;
      const cell = cells.get(`${m[1]}:${m[2]}`);
      return sel.endsWith('input') ? cell?._input : cell;
    },
    querySelectorAll() { return []; },
  };
  app.elSheetContainer = {
    classList: { add() {}, remove() {}, toggle() {} },
    focus() { context.document.activeElement = app.elSheetContainer; },
    dispatchEvent(evt) { app.handleGlobalKeyDown({ ...evt, target: app.elSheetContainer, preventDefault() {}, stopPropagation() {} }); },
  };
  app.elBtnClearSearch = { style: {} };
  app.elCellAddress = { textContent: '' };
  app.elSelectedCellCoords = { textContent: '' };
  app.elFormulaInput = { value: '' };
  for (const fn of ['clearCrossDateRows', 'syncMainColumnWidths', 'updateHistoryDestinationHighlight', 'updateFontColorIndicator', 'updateBackgroundColorIndicator', 'updateUnderlineIndicator', 'ensureCurrentCellVisible', 'revealHistoryDestination', 'renderClipboardSelection', 'closeAutocompleteMenu', 'closeGenderDropdown', 'hideContextMenu', 'updateActiveHeaders', 'highlightCell']) {
    app[fn] = () => {};
  }
  app.selectCell = context.App.prototype.selectCell;
  app.clearHeaderSelections = context.App.prototype.clearHeaderSelections;
  app.focusSelectedCellEditor = context.App.prototype.focusSelectedCellEditor;
  app.cancelSheetPointerInteraction = context.App.prototype.cancelSheetPointerInteraction;
  app.endColumnResize = () => {};
  app.cancelHighlightStroke = () => {};
  app.cancelFillDrag = () => {};

  // Simulate stuck pointer/key guards before applying history row
  Object.assign(app, {
    isSelectingRange: true,
    isSelectingRows: true,
    _isRowDragging: true,
    _rowDragAnchor: 0,
    presetLeftKeyHeld: true,
    leftEditHandoffUntil: Date.now() + 5000,
    clipboardArrowModifierHandoff: true,
    elSearchInput: { value: '첫환자' },
    _editorExitKeyHeld: 'ArrowRight',
    _editorExitKeyHeldUntil: Date.now() + 5000,
    _imeExitHandoff: { key: 'ArrowRight', until: Date.now() + 5000 },
  });

  app.applyHistoryRow({ name: '첫환자', chartNo: '100', part: '어깨', _sourceDate: '2026-10-01' }, { focusAppliedRow: true });

  assert.equal(app.isSelectingRange, false);
  assert.equal(app.isSelectingRows, false);
  assert.equal(app._isRowDragging, false);
  assert.equal(app.presetLeftKeyHeld, false);
  assert.equal(app.clipboardArrowModifierHandoff, false);
  assert.deepEqual(JSON.parse(JSON.stringify(app.activeCell)), { rowIdx: 0, colKey: 'no' });
  assert.ok(activeInput?.classList.contains('is-armed'));

  assert.equal(app._imeExitHandoff, null);
  assert.equal(app._editorExitKeyHeld, null);
  const destination = activeInput;
  destination._listeners.keydown({
    key: 'Enter', code: 'Enter', repeat: true, preventDefault() {}, stopPropagation() {},
  });
  assert.equal(activeInput, destination);
  assert.ok(destination.classList.contains('is-armed'));
  destination._listeners.keydown({
    key: 'Unidentified', code: '', keyCode: 39, preventDefault() {}, stopPropagation() {},
  });
  assert.equal(app.activeCell.colKey, 'gender');
  app.handleGlobalKeyDown({
    key: 'Left', code: 'ArrowLeft', target: app.elSheetContainer, preventDefault() {}, stopPropagation() {},
  });
  assert.equal(app.activeCell.colKey, 'no');

  // Simulate Korean IME reporting Process/229 on ArrowRight, ArrowDown, ArrowLeft, ArrowUp in the armed editor
  for (const [code, expectedRow, expectedCol] of [
    ['ArrowRight', 0, 'gender'],
    ['ArrowRight', 0, 'chartNo'],
    ['ArrowDown', 1, 'chartNo'],
    ['ArrowLeft', 1, 'gender'],
    ['ArrowUp', 0, 'gender'],
  ]) {
    const editor = cells.get(`${app.activeCell.rowIdx}:${app.activeCell.colKey}`)?.querySelector('input');
    if (editor && app.activeCell.colKey !== 'gender') {
      editor._listeners.keydown({
        key: 'Process', code, keyCode: 229, isComposing: true,
        preventDefault() {}, stopPropagation() {},
      });
    } else {
      app.handleGlobalKeyDown({
        key: 'Process', code, keyCode: 229, isComposing: true,
        target: app.elSheetContainer, preventDefault() {}, stopPropagation() {},
      });
    }
    assert.deepEqual(JSON.parse(JSON.stringify(app.activeCell)), { rowIdx: expectedRow, colKey: expectedCol }, `navigate ${code}`);
  }

  // Pressing Escape when activeCell is null but selectedRowIdx is set restores selection border instead of leaving table dead
  app.activeCell = null;
  app.selectedRowIdx = 1;
  app.handleGlobalKeyDown({ key: 'Escape', target: app.elSheetContainer, preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(JSON.parse(JSON.stringify(app.activeCell)), { rowIdx: 1, colKey: 'no' });
});

test('chartNo Ctrl/Cmd+F search not found restores armed focus after IME Enter or confirm and keeps all four arrow keys working', async () => {
  const { app, context } = createApp([{ no: '1', chartNo: '', name: '' }, { no: '2', chartNo: '', name: '' }]);
  context.KeyboardEvent = class KeyboardEvent { constructor(type, opts = {}) { Object.assign(this, { type }, opts); } };
  const cells = new Map();
  let activeInput = null;
  const cols = ['no', 'gender', 'chartNo', 'name', 'part'];
  for (let r = 0; r < 2; r++) {
    cols.forEach((col, colIdx) => {
      const cell = {
        dataset: { row: String(r), col, colIdx: String(colIdx), colLetter: 'ABCDE'[colIdx], excelRow: String(r + 1) },
        childNodes: [],
        classList: { add() {}, remove() {}, toggle() {} },
        closest: () => null,
        querySelector: sel => sel === 'input' ? (cell._input?.isConnected ? cell._input : null) : null,
        querySelectorAll: () => [],
        appendChild: el => {
          el.parentElement = cell;
          if (!cell.childNodes.includes(el)) cell.childNodes.push(el);
          if (el.tagName === 'INPUT') { cell._input = el; activeInput = el; el.isConnected = true; }
        },
        removeChild: el => {
          cell.childNodes = cell.childNodes.filter(c => c !== el);
          if (cell._input === el) cell._input = null;
          el.isConnected = false;
        },
        scrollIntoView() {},
      };
      cells.set(`${r}:${col}`, cell);
    });
  }

  context.document.createElement = tag => {
    const listeners = {};
    const classSet = new Set();
    const el = {
      tagName: tag.toUpperCase(),
      dataset: {},
      style: {},
      value: '',
      children: [],
      isConnected: true,
      _listeners: listeners,
      set className(val) {
        classSet.clear();
        String(val || '').split(/\s+/).filter(Boolean).forEach(n => classSet.add(n));
      },
      get className() { return [...classSet].join(' '); },
      classList: {
        add(...names) { names.forEach(n => classSet.add(n)); },
        remove(...names) { names.forEach(n => classSet.delete(n)); },
        contains(n) { return classSet.has(n); },
        toggle(n, v) { if (v === undefined ? !classSet.has(n) : v) classSet.add(n); else classSet.delete(n); },
      },
      addEventListener(type, fn) { listeners[type] = fn; },
      removeEventListener() {},
      focus() { context.document.activeElement = el; },
      blur() { if (listeners.blur) listeners.blur(); if (context.document.activeElement === el) context.document.activeElement = context.document.body; },
      setSelectionRange(s, e) { el.selectionStart = s; el.selectionEnd = e; },
      remove() { el.isConnected = false; },
      matches(sel) { return tag === 'input' && sel.includes('cell-input-element') && (!sel.includes(':not(.is-armed)') || !classSet.has('is-armed')); },
      closest(sel) { return sel === '.excel-cell' ? cells.get(`${app.activeCell?.rowIdx ?? 0}:${app.activeCell?.colKey ?? 'no'}`) : null; },
    };
    return el;
  };

  const listeners = [];
  context.document.addEventListener = (type, fn, cap) => listeners.push({ type, fn, cap: Boolean(cap) });
  context.document.removeEventListener = (type, fn, cap) => {
    const idx = listeners.findIndex(l => l.type === type && l.fn === fn && l.cap === Boolean(cap));
    if (idx >= 0) listeners.splice(idx, 1);
  };
  context.document.dispatchEvent = ev => {
    for (const l of [...listeners].filter(item => item.type === ev.type)) l.fn(ev);
  };

  const modal = {
    style: { display: 'none' },
    contains: el => el === modal || el === btnClose,
  };
  const msgEl = { textContent: '' };
  const btnClose = {
    id: 'btnCloseSearchNotFound',
    focus() { context.document.activeElement = btnClose; },
    blur() { if (context.document.activeElement === btnClose) context.document.activeElement = context.document.body; },
  };
  app.elSearchNotFoundModal = modal;
  app.elSearchNotFoundMessage = msgEl;
  app.elBtnCloseSearchNotFound = btnClose;
  context.document.getElementById = id => {
    if (id === 'searchNotFoundModal') return modal;
    if (id === 'searchNotFoundMessage') return msgEl;
    if (id === 'btnCloseSearchNotFound') return btnClose;
    return null;
  };

  app.elTableBody = {
    querySelector(sel) {
      const m = sel.match(/\[data-row="(\d+)"\]\[data-col="(\w+)"\](?:\s+input)?/);
      if (!m) return null;
      const cell = cells.get(`${m[1]}:${m[2]}`);
      return sel.endsWith('input') ? (cell?._input?.isConnected ? cell._input : null) : cell;
    },
    querySelectorAll: () => [],
  };
  app.elSheetContainer = {
    classList: { add() {}, remove() {}, toggle() {} },
    focus() { context.document.activeElement = app.elSheetContainer; },
    dispatchEvent(evt) { app.handleGlobalKeyDown({ ...evt, target: app.elSheetContainer, preventDefault() {}, stopPropagation() {} }); },
  };
  app.elCellAddress = { textContent: '' };
  app.elSelectedCellCoords = { textContent: '' };
  app.elFormulaInput = { value: '' };
  app.elSearchInput = { value: '' };
  for (const fn of ['updateActiveHeaders', 'highlightCell', 'updateHistoryDestinationHighlight', 'ensureCurrentCellVisible', 'updateFontColorIndicator', 'updateBackgroundColorIndicator', 'updateUnderlineIndicator', 'closeAutocompleteMenu', 'closeGenderDropdown', 'hideContextMenu', 'refreshNewPatientRows', 'renderColoredText', 'applyCellFormatting', 'refreshEditorTextColors']) {
    app[fn] = () => {};
  }
  app.cancelHighlightStroke = () => {};
  app.cancelFillDrag = () => {};
  app.endColumnResize = () => {};
  app.hasRecordedPatientValue = () => false;
  app.selectCell = context.App.prototype.selectCell;
  app.clearHeaderSelections = context.App.prototype.clearHeaderSelections;
  app.focusSelectedCellEditor = context.App.prototype.focusSelectedCellEditor;
  app.cancelSheetPointerInteraction = context.App.prototype.cancelSheetPointerInteraction;

  // Enter chartNo cell, type a chart number, and trigger Cmd+F directly
  const chartCell = cells.get('0:chartNo');
  app.selectCell(0, 'chartNo', chartCell, false);
  const editor = chartCell.querySelector('input');
  app.activateNativeEditor(editor);
  editor.value = '99999';
  app.presetLeftKeyHeld = true;
  app.isSelectingRange = true;

  await new Promise(resolve => {
    const origShow = app.showSearchNotFoundModal.bind(app);
    app.showSearchNotFoundModal = (...args) => {
      origShow(...args);
      resolve();
    };
    app.handlePatientEditorSearchShortcut({
      key: 'f', code: 'KeyF', metaKey: true, keyCode: 70, target: editor,
      preventDefault() {}, stopPropagation() {},
    });
  });

  assert.equal(modal.style.display, 'flex');
  assert.equal(context.document.activeElement, btnClose);
  assert.equal(app.isSearchDialogOpen(), true);
  assert.equal(app.isCellInteractionActive(), true);

  // Background armed restoration while searchNotFoundModal is open must not steal focus from the modal button
  app.startInlineEdit(0, 'chartNo', chartCell, true);
  assert.equal(context.document.activeElement, btnClose);

  // Korean IME Process + NumpadEnter closes the modal and returns to chartNo armed editor cleanly
  context.document.dispatchEvent({
    type: 'keydown', key: 'Process', code: 'NumpadEnter', keyCode: 229, isComposing: true,
    preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {},
  });

  assert.equal(modal.style.display, 'none');
  assert.equal(app.isSearchDialogOpen(), false);
  assert.equal(app.presetLeftKeyHeld, false);
  assert.equal(app.isSelectingRange, false);
  assert.deepEqual(JSON.parse(JSON.stringify(app.activeCell)), { rowIdx: 0, colKey: 'chartNo' });
  const restoredInput = chartCell.querySelector('input');
  assert.ok(restoredInput && restoredInput.classList.contains('is-armed'));
  assert.equal(context.document.activeElement, restoredInput);

  // All 4 arrow keys must navigate freely after dismissing the modal
  for (const [key, expectedRow, expectedCol] of [
    ['ArrowRight', 0, 'name'],
    ['ArrowDown', 1, 'name'],
    ['ArrowLeft', 1, 'chartNo'],
    ['ArrowUp', 0, 'chartNo'],
  ]) {
    const curInput = cells.get(`${app.activeCell.rowIdx}:${app.activeCell.colKey}`)?.querySelector('input');
    curInput._listeners.keydown({
      key, code: key, isComposing: false, preventDefault() {}, stopPropagation() {},
    });
    assert.deepEqual(JSON.parse(JSON.stringify(app.activeCell)), { rowIdx: expectedRow, colKey: expectedCol }, `move ${key}`);
  }
});

test('closeSearchNotFoundModal recovers sheet focus and fallback selection even when target row was replaced or missing', () => {
  const { app, context } = createApp([{ no: '1', chartNo: '555', name: '' }]);
  const cell = {
    dataset: { row: '0', col: 'chartNo', colIdx: '2', colLetter: 'C', excelRow: '1' },
    classList: { add() {}, remove() {}, toggle() {} },
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    appendChild() {},
    scrollIntoView() {},
  };
  let sheetFocused = 0;
  app.elTableBody = {
    querySelector: sel => sel === '[data-row="0"][data-col="chartNo"]' ? cell : null,
    querySelectorAll: () => [],
  };
  app.elSheetContainer = {
    classList: { add() {}, remove() {}, toggle() {} },
    focus() { sheetFocused++; context.document.activeElement = app.elSheetContainer; },
  };
  app.elCellAddress = { textContent: '' };
  app.elSelectedCellCoords = { textContent: '' };
  app.elFormulaInput = { value: '' };
  for (const fn of ['updateActiveHeaders', 'highlightCell', 'updateHistoryDestinationHighlight', 'ensureCurrentCellVisible', 'updateFontColorIndicator', 'updateBackgroundColorIndicator', 'updateUnderlineIndicator', 'closeAutocompleteMenu', 'closeGenderDropdown', 'startInlineEdit']) {
    app[fn] = () => {};
  }
  app.getCurrentRows = () => app.dataStore[app.currentDate];
  app.selectCell = context.App.prototype.selectCell;
  app.clearHeaderSelections = context.App.prototype.clearHeaderSelections;
  app.focusSelectedCellEditor = context.App.prototype.focusSelectedCellEditor;
  app.cancelSheetPointerInteraction = context.App.prototype.cancelSheetPointerInteraction;
  app.endColumnResize = () => {};
  app.cancelHighlightStroke = () => {};
  app.cancelFillDrag = () => {};
  const btnClose = { blur() { context.document.activeElement = context.document.body; } };
  const modal = { style: { display: 'flex' }, contains: el => el === btnClose };
  app.elSearchNotFoundModal = modal;
  context.document.getElementById = id => id === 'searchNotFoundModal' ? modal : null;

  // 1. Replaced row object (e.g., background cloud sync) still restores patient chartNo cell
  app.activeCell = { rowIdx: 0, colKey: 'chartNo' };
  app.showSearchNotFoundModal('일치하는 환자 내역이 없습니다.', { query: '555', targetRowIdx: 0 });
  app.dataStore[app.currentDate] = [{ no: '1', chartNo: '555', name: '' }];
  context.document.activeElement = btnClose;
  app.closeSearchNotFoundModal();
  assert.deepEqual(JSON.parse(JSON.stringify(app.activeCell)), { rowIdx: 0, colKey: 'chartNo' });
  assert.equal(sheetFocused > 0, true);

  // 2. Missing target / detached modal still blurs button and focuses sheet instead of body
  modal.style.display = 'flex';
  context.document.activeElement = btnClose;
  app.searchNotFoundReturnTarget = null;
  app.closeSearchNotFoundModal();
  assert.equal(modal.style.display, 'none');
  assert.equal(context.document.activeElement, app.elSheetContainer);
});



test('failed results rendering releases both direct and prompt searches and restores sheet input', async () => {
  for (const direct of [true, false]) {
    const {app}=createSearchPrompt();
    let restored=0, reports=0;
    app.inputHealth={record:reason=>{ if(reason==='search') reports++; }};
    app.restoreSheetFocusAfterModal=()=>{ restored++; };
    app.preparePatientHistorySearch=()=>({searchStore:{},exists:true});
    app.searchAllDates=()=>{throw Error('synthetic renderer');};
    if (direct) assert.equal(await app.searchPatientHistory('가상',0),false);
    else {
      app.openSearchPromptModal(0,'가상');
      await app.submitSearchPrompt();
    }
    assert.equal(restored,1);
    assert.equal(reports,1);
    assert.equal(app.searchPromptSubmitting,false);
    app.searchAllDates=()=>{};
    assert.equal(await app.searchPatientHistory('가상',0),true);
  }
});
