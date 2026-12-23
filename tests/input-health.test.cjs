const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function setup() {
  const events = {}, disk = new Map();
  const app = {isSearchDialogOpen:()=>false,appVersion:'v521',activeCell:{rowIdx:2,colKey:'name'},dataStore:{memo:'PRIVATE'}};
  const context = vm.createContext({
    requestAnimationFrame:()=>1,cancelAnimationFrame(){},document:{addEventListener(){},documentElement:{classList:{contains:()=>false}},activeElement:{value:'PRIVATE',dataset:{composing:'true'}}},
    window:{ptApp:app,addEventListener:(type,handler)=>{events[type]=handler;}},
    sessionStorage:{setItem:(k,v)=>disk.set(k,v),getItem:k=>disk.get(k),removeItem:k=>disk.delete(k)}
  });
  vm.runInContext(fs.readFileSync(require.resolve('../input-health.js'),'utf8')+'\nglobalThis.Health=PTInputHealth;',context);
  app.inputHealth = new context.Health(app);
  app.inputHealth.start();
  return {events,disk,app,context,health:app.inputHealth};
}

test('diagnostics keep bounded, allow-listed metadata only, including after reload',()=>{
  const {events,disk,app,context,health}=setup();
  for(let i=0;i<40;i++) {
    events.error({filename:'https://PRIVATE/app.js?PRIVATE',message:'PRIVATE',lineno:14});
    events.unhandledrejection({reason:'PRIVATE'});
  }
  assert.equal(health.entries.length,30);
  assert.equal(health.entries[0].source,'app');
  assert.equal(health.entries[0].composing,true);
  assert.equal(health.entries[0].row,3);
  assert.equal(disk.size,1);
  const [key,raw]=[...disk][0];
  assert.ok(!raw.includes('PRIVATE'));
  disk.set(key,JSON.stringify([{...health.entries[0],col:'PRIVATE',source:'PRIVATE',text:'PRIVATE'}, {reason:'PRIVATE'}]));
  const loaded=new context.Health(app);
  assert.equal(loaded.entries.length,1);
  assert.ok(!JSON.stringify(loaded.entries).includes('PRIVATE'));
  loaded.entries.length=0; loaded.persist();
  assert.equal(disk.size,0);
});

test('locked screens and storage failures never expose data or interrupt input',()=>{
  const {events,context,health}=setup();
  context.document.documentElement.classList.contains=()=>true;
  events.error({});
  assert.equal(health.entries.length,0);
  context.document.documentElement.classList.contains=()=>false;
  context.sessionStorage.setItem=()=>{throw Error('quota');};
  events.error({});events.error({});
  assert.equal(health.entries.length,1);
  assert.equal(health.temporary,true);
});

test('automatic recovery yields to a new selection, date, dialog, editor or composition', () => {
  const {context,app,health} = setup();
  const doc = context.document;
  let resume, restored = 0;
  context.requestAnimationFrame = callback => { resume = callback; return 1; };
  doc.hasFocus = () => true;
  doc.body = {};
  doc.activeElement = doc.body;
  app.currentDate = '2026-12-19';
  app.isBlockingModalOpen = () => false;
  app.isCellInteractionActive = () => false;
  app.elTableBody = {querySelector: () => null};
  app.restoreSelectedCellInput = () => {
    restored++;
    doc.activeElement = { closest: () => ({ dataset: { col: 'name', row: '2' } }) };
  };
  health.checkFocus();
  app.activeCell = {...app.activeCell};
  resume();
  health.checkFocus();
  app.currentDate = '2026-12-20';
  resume();
  health.checkFocus();
  app.searchPromptRequestId = 1;
  resume();
  health.checkFocus();
  doc.activeElement = {dataset:{nativeComposing:'true'}};
  resume();
  doc.activeElement = doc.body;
  health.checkFocus();
  app.isBlockingModalOpen = () => true;
  resume();
  app.isBlockingModalOpen = () => false;
  app.elTableBody.querySelector = () => ({value:'draft'});
  health.checkFocus();
  resume();
  assert.equal(restored,0);
  app.elTableBody.querySelector = () => null;
  health.checkFocus();
  resume();
  assert.equal(restored,1);
});

test('manual recovery leaves a range or paste transaction intact', () => {
  const {context,app,health} = setup();
  context.document.hasFocus = () => true;
  context.document.activeElement = context.document.body = {};
  app.isBlockingModalOpen = app.isCellInteractionActive = () => false;
  app.elTableBody = {querySelector: () => null};
  app.guardNextCellInput = true;
  app.selectedRange = {minRow:0,maxRow:2,minCol:0,maxCol:0};
  assert.equal(health.recover(app.activeCell,app.currentDate,true),false);
  app.selectedRange = null;
  app._isPasting = true;
  assert.equal(health.recover(app.activeCell,app.currentDate,true),false);
  assert.equal(app.guardNextCellInput,true);
});

test('automatic recovery ignores committed inputs, restores sheet focus for multi-cell/row selections, and listens to mouseup/keydown/dialog close', () => {
  const {context,app,health} = setup();
  const doc = context.document;
  const docEvents = {};
  doc.addEventListener = (type, fn) => { docEvents[type] = fn; };
  let resume, sheetFocused = 0, restored = 0;
  context.requestAnimationFrame = callback => { resume = callback; return 1; };
  doc.hasFocus = () => true;
  doc.body = {};
  doc.activeElement = doc.body;
  app.currentDate = '2026-12-23';
  app.isBlockingModalOpen = () => false;
  app.isCellInteractionActive = () => false;
  app.elSheetContainer = { focus() { sheetFocused++; doc.activeElement = app.elSheetContainer; } };
  let queriedSelector = '';
  app.elTableBody = {
    querySelector(sel) { queriedSelector = sel; return null; },
  };
  app.restoreSelectedCellInput = () => {
    restored++;
    doc.activeElement = { closest: () => ({ dataset: { col: 'name', row: '2' } }) };
  };

  // Re-start with a fresh instance so new document listeners are captured
  const h2 = new context.Health(app);
  h2.start();
  assert.equal(typeof docEvents.mouseup, 'function', 'input-health must monitor mouseup when focus is on body');
  assert.equal(typeof docEvents.keydown, 'function', 'input-health must monitor keydown when focus is on body');
  assert.equal(typeof docEvents.close, 'function', 'input-health must monitor dialog close');

  // 1. Committed residue query selector must exclude [data-committed="true"]
  assert.equal(h2.recover(app.activeCell, app.currentDate, false), true);
  assert.ok(queriedSelector.includes(':not([data-committed="true"])'), 'recover must ignore committed inputs');
  assert.equal(restored, 1);

  // 2. Automatic recovery for row/range selection focuses sheet container without breaking manual=false contract
  doc.activeElement = doc.body;
  app.selectedRowRange = { minRow: 0, maxRow: 2 };
  assert.equal(h2.recover(app.activeCell, app.currentDate, false), true);
  assert.equal(sheetFocused, 1, 'automatic recovery must return focus from body to sheet container for row selections');

  // 3. keydown on body schedules focus check
  doc.activeElement = doc.body;
  docEvents.keydown({});
  resume();
  assert.equal(sheetFocused, 2, 'keydown while body is focused must schedule and execute recovery');

  // 4. dialog close triggers focus check
  doc.activeElement = doc.body;
  docEvents.close({ target: { tagName: 'DIALOG' } });
  resume();
  assert.equal(sheetFocused, 3, 'closing a dialog with focus left on body must recover sheet focus');

  // 5. Unfocused live unarmed editor in activeCell is refocused directly instead of aborting recovery
  app.selectedRowRange = null;
  doc.activeElement = doc.body;
  let editorFocused = 0;
  const ownCell = { dataset: { col: 'name', row: '2' } };
  const liveEditor = {
    isConnected: true,
    dataset: {},
    classList: { contains: () => false },
    closest: (sel) => sel === '.excel-cell' ? ownCell : null,
    focus() { editorFocused++; doc.activeElement = liveEditor; },
  };
  ownCell.querySelector = () => liveEditor;
  app.elTableBody = {
    querySelector: (sel) => sel.includes('[data-row="2"][data-col="name"]') ? ownCell : liveEditor,
    querySelectorAll: () => [liveEditor],
  };
  assert.equal(h2.recover(app.activeCell, app.currentDate, false), true, 'recover must refocus activeCell unarmed editor when focus dropped to body');
  assert.equal(editorFocused, 1);
  assert.equal(doc.activeElement, liveEditor);
});
