const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { webcrypto: crypto } = require('node:crypto');
const source = require('./helpers/load-app-source.cjs');

function makeElement(tagName, doc) {
  const listeners = new Map();
  const classes = new Set();
  const styleProps = new Map();
  const style = new Proxy({
    setProperty: (k, v) => styleProps.set(k, v),
    removeProperty: k => styleProps.delete(k),
    getPropertyValue: k => styleProps.get(k) || '',
  }, {
    set(target, prop, value) {
      target[prop] = value;
      return true;
    }
  });
  const el = {
    tagName: tagName.toUpperCase(),
    dataset: {},
    style,
    children: [],
    parentElement: null,
    isConnected: false,
    value: '',
    selectionStart: 0,
    selectionEnd: 0,
    _className: '',
    textContent: '',
    classList: {
      add: (...names) => names.forEach(n => classes.add(n)),
      remove: (...names) => names.forEach(n => classes.delete(n)),
      toggle: (n, force) => {
        const next = force === undefined ? !classes.has(n) : Boolean(force);
        if (next) classes.add(n);
        else classes.delete(n);
        return next;
      },
      contains: n => classes.has(n),
    },
    matches(selector) {
      const hasClass = String(el.className || '').split(/\s+/).filter(Boolean);
      const isArmed = classes.has('is-armed') || hasClass.includes('is-armed');
      const isCellInput = classes.has('cell-input-element') || hasClass.includes('cell-input-element');
      if (selector.includes('.cell-input-element:not(.is-armed)')) return isCellInput && !isArmed;
      if (selector.includes('.cell-input-element')) return isCellInput;
      return false;
    },
    closest: () => null,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      let stopped = false;
      const ev = {
        type: event.type || 'keydown',
        target: el,
        defaultPrevented: false,
        preventDefault() { ev.defaultPrevented = true; },
        stopPropagation() {},
        stopImmediatePropagation() { stopped = true; },
        ...event,
      };
      for (const fn of [...(listeners.get(ev.type) || [])]) {
        if (stopped) break;
        fn(ev);
      }
      return ev;
    },
    appendChild(child) {
      child.parentElement = el;
      child.isConnected = el.isConnected;
      el.children.push(child);
      return child;
    },
    append(...nodes) {
      nodes.forEach(n => { if (n && typeof n === 'object') el.appendChild(n); });
    },
    remove() {
      if (el.parentElement) {
        el.parentElement.children = el.parentElement.children.filter(c => c !== el);
        el.parentElement = null;
      }
      el.isConnected = false;
      if (doc.activeElement === el) doc.activeElement = doc.body;
    },
    querySelector(sel) {
      return el.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      if (sel === 'input[data-committed="true"]') {
        return el.children.filter(c => c.tagName === 'INPUT' && c.dataset?.committed === 'true');
      }
      if (sel === 'input') {
        return el.children.filter(c => c.tagName === 'INPUT');
      }
      return [];
    },
    focus() {
      if (el.isConnected) doc.activeElement = el;
    },
    setSelectionRange(start, end) {
      el.selectionStart = start;
      el.selectionEnd = end;
    },
    select() {},
    get listeners() { return listeners; },
  };
  Object.defineProperty(el, 'className', {
    get: () => [...classes].join(' '),
    set: v => {
      classes.clear();
      String(v ?? '').split(/\s+/).filter(Boolean).forEach(n => classes.add(n));
    }
  });
  Object.defineProperty(el, 'textContent', {
    get: () => el._textContent || '',
    set: v => {
      el._textContent = String(v ?? '');
      if (el._textContent === '') {
        [...el.children].forEach(c => c.remove());
      }
    }
  });
  return el;
}

test('PTDeviceRecovery.flush breaks cleanly instead of spinning forever when folder disconnects or switches repeatedly', async () => {
  const context = vm.createContext({
    crypto,
    Date,
    setTimeout,
    clearTimeout,
    console,
    navigator: { storage: { persisted: async () => false } },
    location: { origin: 'https://virtual.invalid', pathname: '/index.html' },
  });
  const recoverySrc = ['device-settings.js', 'device-recovery.js']
    .map(file => fs.readFileSync(require.resolve('../' + file), 'utf8')).join('\n');
  vm.runInContext(recoverySrc + '\nglobalThis.Recovery = PTDeviceRecovery;', context);

  let snapshotCalls = 0;
  let locksHeld = 0;
  context.navigator.locks = {
    request: async (_name, fn) => {
      locksHeld++;
      try { return await fn(); } finally { locksHeld--; }
    }
  };

  const folder = { name: 'ext', queryPermission: async () => 'granted' };
  const tools = {
    folder,
    settings: {},
    app: { readDevicePreferences: () => ({ columnWidths: { name: 200 }, columnWidthUpdatedAt: { name: 1 } }) },
    store: async () => ({})
  };
  const recovery = new context.Recovery(tools);
  recovery.ready = true;
  recovery.dirty = true;
  recovery.meta = { id: 'dev-1' };
  recovery.connection = 1;
  recovery.snapshot = async () => {
    snapshotCalls++;
    tools.folder = null; // folder detached mid-flush
    return {
      version: 1,
      deviceId: 'dev-1',
      savedAt: new Date().toISOString(),
      ui: { columnWidths: { name: 200 }, columnWidthUpdatedAt: { name: 1 } },
      exports: { _fieldUpdatedAt: {} }
    };
  };

  await recovery.flush();
  assert.equal(snapshotCalls, 1, 'flush must exit on detached folder without looping infinitely');
  assert.equal(recovery.dirty, true);
  assert.equal(recovery.writing, null);
  assert.equal(locksHeld, 0);

  // Rapid folder-switching case must stop cleanly rather than holding lock forever
  let switchSnapshots = 0;
  const scheduled = [];
  const timersContext = vm.createContext({
    crypto, Date, console,
    setTimeout: fn => { scheduled.push(fn); return scheduled.length; },
    clearTimeout() {},
    navigator: context.navigator,
    location: context.location,
  });
  vm.runInContext(recoverySrc + '\nglobalThis.Recovery = PTDeviceRecovery;', timersContext);
  const tools2 = { folder: { name: 'a' }, settings: {} };
  const recovery2 = new timersContext.Recovery(tools2);
  recovery2.ready = true;
  recovery2.dirty = true;
  recovery2.meta = { id: 'dev-2' };
  recovery2.connection = 1;
  recovery2.snapshot = async () => {
    switchSnapshots++;
    recovery2.connection++;
    return {
      version: 1,
      deviceId: 'dev-2',
      savedAt: new Date().toISOString(),
      ui: { columnWidths: { name: 200 }, columnWidthUpdatedAt: { name: 1 } },
      exports: { _fieldUpdatedAt: {} }
    };
  };
  await recovery2.flush();
  assert.equal(switchSnapshots, 5);
  assert.equal(locksHeld, 0);
  assert.equal(scheduled.length, 1, 'bounded retry scheduled after loop limit');
});

test('committed or stale cell inputs never brick isEditingCell or swallow Escape/navigation keys', () => {
  const doc = { activeElement: null, hasFocus: () => true, querySelectorAll: () => [], getElementById: () => null };
  doc.documentElement = makeElement('html', doc);
  doc.body = makeElement('body', doc);
  doc.body.isConnected = true;
  doc.createElement = tag => makeElement(tag, doc);

  const context = vm.createContext({
    window: { addEventListener() {} },
    document: doc,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    setTimeout: () => 0,
    clearTimeout() {},
    Date,
    Event: class Event { constructor(type) { this.type = type; } },
  });
  vm.runInContext(source + '\nglobalThis.App = PTApp;', context);
  const app = Object.create(context.App.prototype);
  const row = { name: '김환자' };
  const sheet = makeElement('div', doc);
  sheet.isConnected = true;
  const cell = makeElement('td', doc);
  cell.isConnected = true;
  cell.dataset = { row: '0', col: 'name' };
  sheet.appendChild(cell);

  Object.assign(app, {
    currentDate: '2026-11-14',
    dataStore: { '2026-11-14': [row] },
    activeCell: { rowIdx: 0, colKey: 'name' },
    elTableBody: sheet,
    elSheetContainer: sheet,
    elFormulaInput: null,
    getCurrentRows: () => [row],
    usesNativeCellInput: () => true,
    getCellInputLanguage: () => 'kor',
    isKoreanPreferredColumn: () => true,
    initMemoInput() {},
    closeAutocompleteMenu() {},
    loadSearchHistory: async () => {},
    saveDataStore() {},
    debounceSaveDataStore() {},
    applyCellFormatting() {},
    renderColoredText(el, r, k) { el.textContent = r[k] || ''; },
    getEffectiveCellRichText: () => null,
    normalizeCellEditorValue: (_i, v) => v,
    assembleCellEditorText: (_i, v) => v,
    endNativeCellEditing() {},
    applyCompoundPatientInput: () => false,
    applyAutocompleteColor() {},
    refreshNewPatientRows() {},
    getCellEditorValue: input => input.value,
    isHangulToggleKeyEvent: () => false,
    toggleCellInputLanguage: () => false,
    clearKoreanKeyBuffer() {},
    releaseNavigationInputGuard() {},
    blockInheritedNavigationInput: () => false,
    handleClipboardArrowHandoff: () => false,
    handleForcedCorrectionDelete: () => false,
    updateAutocomplete() {},
  });

  app.startInlineEdit(0, 'name', cell, false);
  const input = cell.querySelector('input');
  assert.ok(input);
  assert.equal(doc.activeElement, input);
  assert.equal(app.isEditingCell(), true);

  // Committing via commitAutocompleteValue marks committed, detaches input, and restores sheet focus
  assert.equal(input.commitAutocompleteValue('박수정'), true);
  assert.equal(input.dataset.committed, 'true');
  assert.equal(input.isConnected, false);
  assert.equal(doc.activeElement, sheet);
  assert.equal(app.isEditingCell(), false);

  // Even if a dead committed input somehow retains focus or stays in DOM, it cannot trap keys
  cell.appendChild(input);
  doc.activeElement = input;
  assert.equal(app.isEditingCell(), false, 'committed input must never lock isEditingCell()');
  const keyEv = input.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(keyEv.defaultPrevented, false, 'stale input must not swallow Escape');
  assert.equal(doc.activeElement, sheet, 'stale input keydown restores focus to sheet');
  assert.equal(cell.querySelector('input'), null, 'stale input removes itself');

  // Re-entering edit ignores leftover data-committed="true" input and opens fresh live editor
  const stale = makeElement('input', doc);
  stale.dataset.committed = 'true';
  cell.appendChild(stale);
  app.startInlineEdit(0, 'name', cell, false);
  const fresh = cell.querySelector('input');
  assert.ok(fresh && fresh !== stale);
  assert.equal(fresh.dataset.committed, undefined);
});

test('blocked inherited composition and armed navigation keys clear stuck composing flags', () => {
  const forwarded = [];
  const doc = {
    activeElement: null,
    hasFocus: () => true,
    dispatchEvent: ev => {
      forwarded.push({ ev, editing: app.isEditingCell() });
      return true;
    }
  };
  doc.documentElement = makeElement('html', doc);
  doc.body = makeElement('body', doc);
  doc.body.isConnected = true;
  doc.createElement = tag => makeElement(tag, doc);

  const context = vm.createContext({
    window: { addEventListener() {} },
    document: doc,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    setTimeout: () => 0,
    clearTimeout() {},
    Date,
    KeyboardEvent: class KeyboardEvent { constructor(type, init = {}) { Object.assign(this, init, { type }); } },
  });
  vm.runInContext(source + '\nglobalThis.App = PTApp;', context);
  const app = Object.create(context.App.prototype);
  const sheet = makeElement('div', doc);
  sheet.isConnected = true;
  const origSheetDispatch = sheet.dispatchEvent.bind(sheet);
  sheet.dispatchEvent = ev => {
    forwarded.push({ ev, editing: app.isEditingCell() });
    return origSheetDispatch(ev);
  };
  const cell = makeElement('td', doc);
  cell.isConnected = true;
  sheet.appendChild(cell);

  Object.assign(app, {
    currentDate: '2026-11-14',
    elTableBody: sheet,
    elSheetContainer: sheet,
    getCurrentRows: () => [{ name: '' }],
    usesNativeCellInput: () => true,
    getCellInputLanguage: () => 'kor',
    isKoreanPreferredColumn: () => true,
    initMemoInput() {},
    closeAutocompleteMenu() {},
    saveDataStore() {},
    debounceSaveDataStore() {},
    getEffectiveCellRichText: () => null,
    getCellEditorValue: input => input.value,
    isHangulToggleKeyEvent: () => false,
    toggleCellInputLanguage: () => false,
    clearKoreanKeyBuffer() {},
    handleClipboardArrowHandoff: () => false,
    handleForcedCorrectionDelete: () => false,
  });

  // 1. Blocked inherited composition on armed input resets nativeComposing / composing
  app.guardNextCellInput = true;
  app.startInlineEdit(0, 'name', cell, true);
  const armedInput = cell.querySelector('input');
  armedInput.dataset.nativeComposing = 'true';
  armedInput.dataset.composing = 'true';
  const blocked = app.blockInheritedNavigationInput(armedInput, { cancelable: true, preventDefault() {} }, '');
  assert.equal(blocked, true);
  assert.equal(armedInput.dataset.nativeComposing, 'false');
  assert.equal(armedInput.dataset.composing, 'false');
  assert.equal(app.isEditingCell(), false);

  // 2. Stuck composing on armed input is cleared by non-composing ArrowRight and forwarded with isEditingCell() === false
  armedInput.dataset.nativeComposing = 'true';
  armedInput.dataset.composing = 'true';
  doc.activeElement = armedInput;
  armedInput.dispatchEvent({ type: 'keydown', key: 'ArrowRight', isComposing: false, keyCode: 39 });
  assert.equal(armedInput.dataset.nativeComposing, 'false');
  assert.equal(armedInput.dataset.composing, 'false');
  assert.equal(app.isEditingCell(), false);
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].ev.key, 'ArrowRight');
  assert.equal(forwarded[0].editing, false);
});

test('toggleUnderline toggles off brush mode and initHighlightBrush exits when clicking controls or outside', () => {
  const docListeners = new Map();
  const doc = {
    activeElement: null,
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    getElementById: () => null,
  };
  const sheetListeners = new Map();
  const sheet = {
    _contains: new Set(),
    contains: target => target === sheet || sheet._contains.has(target),
    classList: { add() {}, toggle() {}, remove() {} },
    style: { setProperty() {}, removeProperty() {} },
    addEventListener: (type, fn) => {
      if (!sheetListeners.has(type)) sheetListeners.set(type, []);
      sheetListeners.get(type).push(fn);
    },
  };
  const context = vm.createContext({
    window: { addEventListener() {} },
    document: doc,
  });
  vm.runInContext(source + '\nglobalThis.App = PTApp;', context);
  const app = Object.create(context.App.prototype);
  app.elSheetContainer = sheet;
  app.elTableBody = { contains: () => false };
  app.getUnderlineTargets = () => [];
  app.getFormattingRange = () => ({ minRow: 0, maxRow: 0, minCol: 8, maxCol: 8 });
  app.getSelectedUnderline = () => ({ value: null, hasUnderline: false });
  app.isEditingCell = () => false;
  app.normalizeColumnColor = c => c;
  app.updateUnderlineIndicator = () => {};
  app.updateTextHighlightIndicator = () => {};

  // First click enters underline brush, second main-button click exits it
  app.toggleUnderline();
  assert.ok(app.underlineBrushStyle);
  assert.ok(app.highlightBrushColor);
  app.toggleUnderline();
  assert.equal(app.underlineBrushStyle, null);
  assert.equal(app.highlightBrushColor, null);

  // Brush never swallows interactive buttons inside sheet and exits on click
  app.initHighlightBrush();
  app.setHighlightBrush('#ffff00');
  const applyButton = { closest: sel => sel.includes('button') ? applyButton : null };
  sheet._contains.add(applyButton);
  let prevented = false, stopped = false;
  for (const fn of sheetListeners.get('mousedown') || []) {
    fn({ type: 'mousedown', target: applyButton, button: 0, preventDefault() { prevented = true; }, stopImmediatePropagation() { stopped = true; } });
  }
  assert.equal(prevented, false);
  assert.equal(stopped, false);
  assert.equal(app.highlightBrushColor, null);

  // Clicking outside sheet also exits brush mode
  app.setHighlightBrush('#ffff00');
  const outsideControl = { closest: () => null };
  for (const fn of docListeners.get('mousedown') || []) fn({ target: outsideControl });
  assert.equal(app.highlightBrushColor, null);
});

test('closeForcedCorrectionManager resets inert and column resizing cleans up on window blur', () => {
  const docListeners = new Map();
  const winListeners = new Map();
  const doc = {
    hidden: false,
    body: { style: { cursor: '', userSelect: '' } },
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    querySelectorAll: () => [],
    getElementById: id => id === 'forcedCorrectionModal' ? { style: { display: 'none' } } : null,
  };
  const context = vm.createContext({
    window: {
      addEventListener: (type, fn) => {
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type).push(fn);
      },
      getComputedStyle: () => ({ display: 'table-cell' }),
    },
    document: doc,
  });
  vm.runInContext(source + '\nglobalThis.App = PTApp;', context);
  const app = Object.create(context.App.prototype);

  // 1. inert reset even if modal is already non-flex
  app.elPresetManagerModal = { inert: true };
  app.closeForcedCorrectionManager(false);
  assert.equal(app.elPresetManagerModal.inert, false);

  // 2. Column resize cleans up on window blur
  app.getSavedColumnWidths = () => ({ name: 120 });
  app.applySavedColumnWidths = () => {};
  app.syncMainColumnWidths = () => {};
  app.saveColumnWidth = () => {};
  app.initColumnResizing();

  const th = { dataset: { col: 'name' }, style: { width: '120px' }, closest: () => null, getBoundingClientRect: () => ({ width: 120 }) };
  const resizer = {
    classList: { contains: name => name === 'col-resizer', add() {}, remove() {} },
    closest: sel => sel === 'th' ? th : null,
    setPointerCapture() {},
    releasePointerCapture() {},
  };
  for (const fn of docListeners.get('pointerdown') || []) {
    fn({ target: resizer, pointerId: 1, clientX: 100, preventDefault() {}, stopPropagation() {} });
  }
  assert.equal(doc.body.style.cursor, 'col-resize');
  assert.equal(doc.body.style.userSelect, 'none');

  for (const fn of winListeners.get('blur') || []) fn();
  assert.equal(doc.body.style.cursor, '');
  assert.equal(doc.body.style.userSelect, '');

  let movePrevented = false;
  for (const fn of docListeners.get('pointermove') || []) {
    fn({ clientX: 250, pointerType: 'mouse', buttons: 1, preventDefault() { movePrevented = true; } });
  }
  assert.equal(movePrevented, false);
});

test('clinic unlock restores sheet focus and clinic-locked blocks sheet keyboard shortcuts', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const authSource = fs.readFileSync(path.join(__dirname, '..', 'clinic-auth.js'), 'utf8');
  const storage = new Map();
  let restoredWith = null;
  let pwBlurred = false;
  const modal = { style: { display: 'flex' }, contains: el => el === pwInput };
  const pwInput = { value: '1', blur() { pwBlurred = true; }, addEventListener() {}, focus() {}, select() {} };
  const errEl = { style: { display: 'none' } };
  const docClasses = new Set(['clinic-locked']);
  const doc = {
    readyState: 'complete',
    documentElement: {
      classList: {
        add: c => docClasses.add(c),
        remove: c => docClasses.delete(c),
        contains: c => docClasses.has(c),
      },
    },
    getElementById: id => ({ clinicLoginModal: modal, clinicPasswordInput: pwInput, clinicLoginError: errEl }[id] || null),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const win = {
    ptApp: {
      restoreSheetFocusAfterModal(m) { restoredWith = m; },
    },
  };
  const authCtx = vm.createContext({
    window: win,
    document: doc,
    localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v), removeItem: k => storage.delete(k) },
    setTimeout,
  });
  vm.runInContext(authSource, authCtx);

  // While locked, PTApp.handleGlobalKeyDown ignores navigation/deletion shortcuts
  const appCtx = vm.createContext({
    window: { addEventListener() {} },
    document: doc,
    localStorage: { getItem: () => null, setItem() {} },
  });
  vm.runInContext(source + '\nglobalThis.App = PTApp;', appCtx);
  const app = Object.create(appCtx.App.prototype);
  let cleared = 0;
  app.activeCell = { rowIdx: 0, colKey: 'name' };
  app.clearSelection = () => { cleared++; };
  app.elSheetContainer = { focus() {} };
  app.handleGlobalKeyDown({ key: 'Delete', target: app.elSheetContainer, preventDefault() {}, stopPropagation() {} });
  assert.equal(cleared, 0, 'locked clinic screen must block sheet keyboard mutations');

  // Unlocking blurs password input, hides modal, and restores sheet focus via PTApp
  assert.equal(win.PTClinicAuth.unlock('1'), true);
  assert.equal(pwBlurred, true);
  assert.equal(modal.style.display, 'none');
  assert.equal(docClasses.has('clinic-locked'), false);
  assert.equal(restoredWith, modal);
});

test('modal close restores cell focus instead of td.focus no-op and blocks background keys while open', () => {
  const overlays = [];
  const doc = {
    activeElement: null,
    documentElement: { classList: { contains: () => false } },
    body: { tagName: 'BODY' },
    contains: () => true,
    querySelector: sel => sel === '.excel-cell[data-row="0"][data-col="name"]' ? cell : null,
    querySelectorAll: sel => sel === '.modal-overlay' ? overlays : [],
    getElementById: id => elements[id] || null,
  };
  let selectedArgs = null;
  let editorFocused = 0;
  let sheetFocused = 0;
  const cell = { dataset: { row: '0', col: 'name' }, querySelector: () => null };
  const fcInput = { blur() { doc.activeElement = doc.body; } };
  const fcModal = { style: { display: 'flex' }, contains: el => el === fcModal || el === fcInput };
  const qtInput = { blur() { doc.activeElement = doc.body; } };
  const qtModal = { style: { display: 'flex' }, contains: el => el === qtModal || el === qtInput };
  const elements = { forcedCorrectionModal: fcModal, quickTextEditModal: qtModal };

  const context = vm.createContext({
    window: { addEventListener() {} },
    document: doc,
    localStorage: { getItem: () => null, setItem() {} },
  });
  vm.runInContext(source + '\nglobalThis.App = PTApp;', context);
  const app = Object.create(context.App.prototype);
  app.activeCell = { rowIdx: 0, colKey: 'name' };
  app.elTableBody = { querySelector: sel => sel === '[data-row="0"][data-col="name"]' ? cell : null };
  app.elSheetContainer = { focus() { sheetFocused++; doc.activeElement = app.elSheetContainer; } };
  app.selectCell = (...args) => { selectedArgs = args; };
  app.focusSelectedCellEditor = () => { editorFocused++; };
  app.startInlineEdit = () => {};
  app.cancelSheetPointerInteraction = () => {};

  // 1. While a modal overlay is open, handleGlobalKeyDown does not mutate sheet rows
  overlays.push(fcModal);
  let deleted = 0;
  app.clearSelection = () => { deleted++; };
  app.handleGlobalKeyDown({ key: 'Delete', target: fcModal, preventDefault() {}, stopPropagation() {} });
  assert.equal(deleted, 0);

  // 2. Closing forcedCorrectionModal when previous input detached calls selectCell + focusSelectedCellEditor
  doc.activeElement = fcInput;
  app._forcedCorrectionPreviousFocus = { isConnected: false, dataset: { committed: 'true' }, matches: () => true, focus() { assert.fail('must not focus detached committed input'); } };
  app.elPresetManagerModal = { inert: true, style: { display: 'none' } };
  app.closeForcedCorrectionManager(true);
  assert.equal(fcModal.style.display, 'none');
  assert.equal(app.elPresetManagerModal.inert, false);
  assert.deepEqual(selectedArgs, [0, 'name', cell, false]);
  assert.equal(editorFocused, 1);

  // 3. Closing quickTextEditModal when original cell editor detached restores sheet/editor focus
  overlays.length = 0;
  overlays.push(qtModal);
  doc.activeElement = qtInput;
  app.textEditorState = { input: { isConnected: false } };
  app.closeQuickTextEditDialog();
  assert.equal(qtModal.style.display, 'none');
  assert.equal(editorFocused, 2);
});

test('arrow keys recover when activeCell is null or a committed cell input is stuck, and setDate/IME Escape clean up overlays', () => {
  const docListeners = new Map();
  const doc = {
    activeElement: null,
    documentElement: { classList: { contains: () => false } },
    body: { tagName: 'BODY' },
    addEventListener(type, fn) { (docListeners.get(type) || docListeners.set(type, []).get(type)).push(fn); },
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
  };
  const sheet = {
    classList: { add() {}, remove() {}, toggle() {} },
    style: { setProperty() {}, removeProperty() {} },
    contains: () => true,
    matches: () => false,
    addEventListener() {},
    focus() { doc.activeElement = sheet; },
  };
  const context = vm.createContext({
    window: { addEventListener() {} },
    document: doc,
    localStorage: { getItem: () => null, setItem() {} },
    clearTimeout,
  });
  vm.runInContext(source + '\nglobalThis.App = PTApp;', context);
  const app = Object.create(context.App.prototype);
  const fallbackCell = { dataset: { row: '0', col: 'no' } };
  let selected = null;
  Object.assign(app, {
    currentDate: '2026-11-19',
    dataStore: { '2026-11-19': [{ no: '1', name: '환자' }] },
    activeCell: null,
    crossDateSelection: null,
    selectedRowRange: null,
    elSheetContainer: sheet,
    elTableBody: { querySelector: sel => sel === '[data-row="0"][data-col="no"]' ? fallbackCell : null },
    selectCell(r, c, el, edit) { selected = { r, c, el, edit }; app.activeCell = { rowIdx: r, colKey: c }; },
    ensureCurrentCellVisible() {},
  });

  // 1. ArrowDown with activeCell === null recovers selection instead of dead keyboard
  app.handleGlobalKeyDown({ key: 'ArrowDown', code: 'ArrowDown', target: sheet, preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(selected, { r: 0, c: 'no', el: fallbackCell, edit: false });

  // 2. Detached/committed .cell-input-element target does not trap ArrowRight in handleGlobalKeyDown
  let removed = false;
  const staleInput = {
    tagName: 'INPUT',
    isConnected: true,
    dataset: { committed: 'true' },
    matches: sel => sel === '.cell-input-element',
    remove() { removed = true; this.isConnected = false; },
  };
  const genderCell = { dataset: { row: '0', col: 'gender' } };
  app.elTableBody.querySelector = sel => sel === '[data-row="0"][data-col="gender"]' ? genderCell : fallbackCell;
  app.handleGlobalKeyDown({ key: 'ArrowRight', code: 'ArrowRight', target: staleInput, preventDefault() {}, stopPropagation() {} });
  assert.equal(removed, true);
  assert.deepEqual(app.activeCell, { rowIdx: 0, colKey: 'gender' });

  // 3. Highlight brush exits on Korean IME Escape (Process + code Escape / keyCode 27)
  app.initHighlightBrush();
  app.highlightBrushColor = '#ffff00';
  for (const fn of docListeners.get('keydown') || []) {
    fn({ key: 'Process', code: 'Escape', keyCode: 27, preventDefault() {}, stopImmediatePropagation() {} });
  }
  assert.equal(app.highlightBrushColor, null);

  // 4. setDate cleans up open searchNotFoundModal, gender picker, brush, and pointer drag
  let notFoundClosed = false, genderClosed = false, pointerCancelled = false, brushCleared = false;
  app.elSearchNotFoundModal = { style: { display: 'flex' } };
  app.elSearchPromptModal = { style: { display: 'none' } };
  app.elDatePicker = { value: '' };
  app.elDateLabel = { textContent: '' };
  app.elSidebarDateTag = { textContent: '' };
  app.elSheetTabTitle = { textContent: '' };
  app.highlightBrushColor = '#ffff00';
  app.setHighlightBrush = c => { if (c === null) brushCleared = true; };
  app.closeSearchNotFoundModal = () => { notFoundClosed = true; };
  app.closeGenderDropdown = () => { genderClosed = true; };
  app.cancelSheetPointerInteraction = () => { pointerCancelled = true; };
  for (const fn of ['closeAutocompleteMenu', 'hideContextMenu', 'closeFontColorMenu', 'closeDateCalendar', 'clearHeaderSelections', 'refreshCalendarHolidayAppearance', 'loadCalendarHolidays', 'renderTable', 'updateHistoryButtons', 'updateSidebarStats', 'focusDateEntryCell']) {
    app[fn] = () => {};
  }
  app.setDate('2026-11-20');
  assert.equal(notFoundClosed, true);
  assert.equal(genderClosed, true);
  assert.equal(pointerCancelled, true);
  assert.equal(brushCleared, true);
});

test('live cell editor clears stuck composing state when compositionend was omitted by OS IME and allows Arrow/Enter exit', () => {
  const doc = { activeElement: null, hasFocus: () => true, querySelectorAll: () => [], getElementById: () => null };
  doc.documentElement = makeElement('html', doc);
  doc.body = makeElement('body', doc);
  doc.body.isConnected = true;
  doc.createElement = tag => makeElement(tag, doc);

  const context = vm.createContext({
    window: { addEventListener() {} },
    document: doc,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout: () => 0,
    clearTimeout() {},
    Date,
    Event: class Event { constructor(type) { this.type = type; } },
  });
  vm.runInContext(source + '\nglobalThis.App = PTApp;', context);
  const app = Object.create(context.App.prototype);
  const rows = [{ name: '', part: '' }, { name: '', part: '' }];
  const sheet = makeElement('div', doc);
  sheet.isConnected = true;
  const cells = {
    '0:name': makeElement('td', doc),
    '1:name': makeElement('td', doc),
    '0:part': makeElement('td', doc),
  };
  for (const [key, cell] of Object.entries(cells)) {
    const [r, c] = key.split(':');
    cell.dataset = { row: r, col: c };
    sheet.appendChild(cell);
  }
  sheet.querySelector = sel => {
    const m = sel.match(/\[data-row="(\d+)"\]\[data-col="(\w+)"\]/);
    return m ? cells[`${m[1]}:${m[2]}`] || null : null;
  };

  let selected = null;
  Object.assign(app, {
    currentDate: '2026-11-25',
    dataStore: { '2026-11-25': rows },
    activeCell: { rowIdx: 0, colKey: 'name' },
    elTableBody: sheet,
    elSheetContainer: sheet,
    elFormulaInput: { value: '' },
    getCurrentRows: () => rows,
    usesNativeCellInput: () => true,
    getCellInputLanguage: () => 'kor',
    isKoreanPreferredColumn: () => true,
    isCellAutocompleteEnabled: () => false,
    isAutocompleteOpen: () => false,
    initMemoInput() {},
    closeAutocompleteMenu() {},
    loadSearchHistory: async () => {},
    saveDataStore() {},
    debounceSaveDataStore() {},
    applyCellFormatting() {},
    renderColoredText(el, r, k) { el.textContent = r[k] || ''; },
    getEffectiveCellRichText: () => null,
    normalizeCellEditorValue: (_i, v) => v,
    assembleCellEditorText: (_i, v) => v,
    endNativeCellEditing(inp) { inp.dataset.composing = 'false'; inp.dataset.nativeComposing = 'false'; },
    applyCompoundPatientInput: () => false,
    applyAutocompleteColor() {},
    refreshNewPatientRows() {},
    getCellEditorValue: inp => inp.value,
    isHangulToggleKeyEvent: () => false,
    toggleCellInputLanguage: () => false,
    clearKoreanKeyBuffer() {},
    releaseNavigationInputGuard() {},
    blockInheritedNavigationInput: () => false,
    handleClipboardArrowHandoff: () => false,
    handleForcedCorrectionDelete: () => false,
    handleForcedCorrectionShortcut: () => false,
    handleCellRowSelectShortcut: () => false,
    handleHistoryShortcut: () => false,
    handleRowDeleteShortcut: () => false,
    rememberPatientSearchDraft() {},
    updateForcedCorrection() {},
    refreshNativeLanguagePreview() {},
    isSearchShortcut: () => false,
    selectCell(r, c, el, edit) { selected = { r, c, el, edit }; app.activeCell = { rowIdx: r, colKey: c }; },
    focusSelectedCellEditor() {},
  });

  app.startInlineEdit(0, 'name', cells['0:name'], false);
  const input = cells['0:name'].querySelector('input');
  assert.ok(input);
  // Start Korean composition, type syllable, then OS omits compositionend before user presses ArrowDown
  input.dispatchEvent({ type: 'compositionstart' });
  input.value = '신';
  input.setSelectionRange(1, 1);
  input.dispatchEvent({ type: 'input', inputType: 'insertCompositionText', isComposing: true, data: '신' });
  assert.equal(input.dataset.composing, 'true');
  assert.equal(input.dataset.nativeComposing, 'true');

  const arrowEv = input.dispatchEvent({ type: 'keydown', key: 'ArrowDown', code: 'ArrowDown', isComposing: false, keyCode: 40 });
  assert.equal(arrowEv.defaultPrevented, true, 'ArrowDown must not be swallowed by stale composing state');
  assert.equal(rows[0].name, '신', 'typed syllable committed cleanly');
  assert.deepEqual(selected, { r: 1, c: 'name', el: cells['1:name'], edit: false });
  assert.equal(app.isEditingCell(), false);
});

test('hidden modal input retaining focus, search load failure, and bounded search prompt guard never brick keyboard navigation', async () => {
  const doc = {
    activeElement: null,
    documentElement: { classList: { contains: () => false } },
    body: { tagName: 'BODY' },
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
  };
  const context = vm.createContext({
    window: { addEventListener() {} },
    document: doc,
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout: () => 0,
    clearTimeout() {},
    Date,
  });
  vm.runInContext(source + '\nglobalThis.App = PTApp;', context);
  const app = Object.create(context.App.prototype);

  const sheet = { focus() { doc.activeElement = sheet; }, classList: { remove() {} } };
  const promptModal = {
    style: { display: 'flex' },
    contains: el => el === promptInput,
    querySelector: () => null,
  };
  let promptBlurred = false;
  const promptInput = {
    tagName: 'INPUT',
    isConnected: true,
    value: '12345',
    dataset: {},
    style: {},
    matches: () => false,
    closest: sel => sel === '.modal-overlay' ? promptModal : null,
    blur() { promptBlurred = true; if (doc.activeElement === promptInput) doc.activeElement = doc.body; },
    focus() { doc.activeElement = promptInput; },
    select() {},
    setSelectionRange() {},
  };
  const cell0 = { dataset: { row: '0', col: 'no' }, querySelector: () => null };
  const cell1 = { dataset: { row: '0', col: 'gender' }, querySelector: () => null };
  let selected = null;
  let restoredModal = null;

  Object.assign(app, {
    currentDate: '2026-11-25',
    dataStore: { '2026-11-25': [{ no: '1', chartNo: '12345' }] },
    activeCell: { rowIdx: 0, colKey: 'no' },
    elSheetContainer: sheet,
    elSearchPromptModal: promptModal,
    elSearchPromptInput: promptInput,
    elTableBody: {
      querySelector: sel => sel === '[data-row="0"][data-col="gender"]' ? cell1 : cell0,
    },
    getCurrentRows: () => app.dataStore['2026-11-25'],
    selectCell(r, c, el, edit) { selected = { r, c, el, edit }; app.activeCell = { rowIdx: r, colKey: c }; },
    ensureCurrentCellVisible() {},
  });

  // 1. openSearchPromptModal bounds navigationInputGuard with navigationInputGuardUntil
  app.openSearchPromptModal(0, '12345');
  assert.equal(promptInput.dataset.navigationInputGuard, 'true');
  assert.ok(Number(promptInput.dataset.navigationInputGuardUntil) > Date.now(), 'search prompt guard must expire automatically');

  // 2. closeSearchPromptModal({ restoreFocus: false }) still blurs promptInput so hidden modal never keeps activeElement
  promptBlurred = false;
  doc.activeElement = promptInput;
  app.closeSearchPromptModal({ restoreFocus: false });
  assert.equal(promptModal.style.display, 'none');
  assert.equal(promptBlurred, true);

  // 3. Even if a browser dispatches keydown with target = input inside a hidden modal, handleGlobalKeyDown recovers and navigates
  promptBlurred = false;
  doc.activeElement = promptInput;
  app.handleGlobalKeyDown({ key: 'ArrowRight', code: 'ArrowRight', target: promptInput, preventDefault() {}, stopPropagation() {} });
  assert.equal(promptBlurred, true);
  assert.deepEqual(selected, { r: 0, c: 'gender', el: cell1, edit: false });

  // 4. Async searchPatientHistory network/cloud error restores focus instead of stranding keyboard
  app.supabaseClient = {};
  app.searchHistoryLoadError = new Error('network');
  app.preparePatientHistorySearch = async () => ({ searchStore: {}, exists: false });
  app.showSaveIndicator = () => {};
  app.restoreSheetFocusAfterModal = m => { restoredModal = m; };
  const ok = await app.searchPatientHistory('12345', 0);
  assert.equal(ok, false);
  assert.equal(restoredModal, promptModal);
});

test('active Korean IME composition (Process/229) allows ArrowUp/Down/Right/Tab cell exit without leaking text or losing focus, and blocks IME replay', () => {
  const doc = { activeElement: null, hasFocus: () => true, querySelectorAll: () => [], getElementById: () => null };
  doc.documentElement = makeElement('html', doc);
  doc.body = makeElement('body', doc);
  doc.body.isConnected = true;
  doc.createElement = tag => makeElement(tag, doc);

  const context = vm.createContext({
    window: { addEventListener() {} },
    document: doc,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout: () => 0,
    clearTimeout() {},
    Date,
    Event: class Event { constructor(type) { this.type = type; } },
  });
  vm.runInContext(source + '\nglobalThis.App = PTApp;', context);
  const app = Object.create(context.App.prototype);
  const rows = [
    { no: '', gender: '', chartNo: '', name: '', part: '', memo: '' },
    { no: '', gender: '', chartNo: '', name: '', part: '', memo: '' },
  ];
  const sheet = makeElement('div', doc);
  sheet.isConnected = true;
  const cells = {};
  for (const r of [0, 1]) {
    for (const c of ['name', 'part', 'memo']) {
      const td = makeElement('td', doc);
      td.dataset = { row: String(r), col: c };
      sheet.appendChild(td);
      cells[`${r}:${c}`] = td;
    }
  }
  sheet.querySelector = sel => {
    const m = sel.match(/\[data-row="(\d+)"\]\[data-col="(\w+)"\]( input)?/);
    if (!m) return null;
    const cell = cells[`${m[1]}:${m[2]}`] || null;
    return m[3] ? cell?.querySelector('input') || null : cell;
  };

  const selections = [];
  let navigatedCols = [];
  Object.assign(app, {
    currentDate: '2026-11-26',
    dataStore: { '2026-11-26': rows },
    activeCell: { rowIdx: 0, colKey: 'name' },
    elTableBody: sheet,
    elSheetContainer: sheet,
    elFormulaInput: { value: '' },
    getCurrentRows: () => rows,
    usesNativeCellInput: () => true,
    getCellInputLanguage: () => 'kor',
    isKoreanPreferredColumn: () => true,
    isCellAutocompleteEnabled: col => col !== 'name',
    isAutocompleteOpen: () => false,
    initMemoInput() {},
    closeAutocompleteMenu() {},
    loadSearchHistory: async () => {},
    saveDataStore() {},
    debounceSaveDataStore() {},
    applyCellFormatting() {},
    renderColoredText(el, r, k) { el.textContent = r[k] || ''; },
    getEffectiveCellRichText: () => null,
    normalizeCellEditorValue: (_i, v) => v,
    assembleCellEditorText: (_i, v) => v,
    endNativeCellEditing(inp) { inp.blur?.(); inp.dataset.composing = 'false'; inp.dataset.nativeComposing = 'false'; },
    applyCompoundPatientInput: () => false,
    applyAutocompleteColor() {},
    refreshNewPatientRows() {},
    getCellEditorValue: inp => inp.value,
    isHangulToggleKeyEvent: () => false,
    toggleCellInputLanguage: () => false,
    clearKoreanKeyBuffer() {},
    handleClipboardArrowHandoff: () => false,
    handleForcedCorrectionDelete: () => false,
    handleForcedCorrectionShortcut: () => false,
    handleCellRowSelectShortcut: () => false,
    handleHistoryShortcut: () => false,
    handleRowDeleteShortcut: () => false,
    rememberPatientSearchDraft() {},
    updateForcedCorrection() {},
    refreshNativeLanguagePreview() {},
    isSearchShortcut: () => false,
    navigateCol(r, col, dir) { navigatedCols.push({ r, col, dir }); },
    selectCell(r, c, el, edit) {
      selections.push({ r, c, edit });
      app.activeCell = { rowIdx: r, colKey: c };
      app.startInlineEdit(r, c, el, !edit);
    },
  });

  // 1. ArrowDown during active Korean IME composition (Process/229) commits '신' and moves to row 1 without double-jumping on IME replay
  app.startInlineEdit(0, 'name', cells['0:name'], false);
  const nameInput = cells['0:name'].querySelector('input');
  nameInput.dispatchEvent({ type: 'compositionstart' });
  nameInput.value = '신';
  nameInput.setSelectionRange(1, 1);
  nameInput.dispatchEvent({ type: 'input', inputType: 'insertCompositionText', isComposing: true, data: '신' });
  const downEv = nameInput.dispatchEvent({ type: 'keydown', key: 'Process', code: 'ArrowDown', isComposing: true, keyCode: 229 });
  assert.equal(downEv.defaultPrevented, true);
  assert.equal(rows[0].name, '신');
  assert.deepEqual(selections.at(-1), { r: 1, c: 'name', edit: false });
  const destInput = cells['1:name'].querySelector('input');
  assert.equal(destInput.dataset.navigationInputGuard, 'true', 'destination cell guarded against inherited IME syllable');
  // Replayed Process/229 ArrowDown from OS IME is consumed
  const replayDown = destInput.dispatchEvent({ type: 'keydown', key: 'Process', code: 'ArrowDown', isComposing: true, keyCode: 229 });
  assert.equal(replayDown.defaultPrevented, true);
  assert.equal(selections.length, 1, 'IME replay must not jump a second row');

  // 2. ArrowRight at caret end during active Korean IME composition commits '허리' and moves right
  app.startInlineEdit(0, 'part', cells['0:part'], false);
  const partInput = cells['0:part'].querySelector('input');
  partInput.dispatchEvent({ type: 'compositionstart' });
  partInput.value = '허리';
  partInput.setSelectionRange(2, 2);
  partInput.dispatchEvent({ type: 'input', inputType: 'insertCompositionText', isComposing: true, data: '허리' });
  const rightEv = partInput.dispatchEvent({ type: 'keydown', key: 'Process', code: 'ArrowRight', isComposing: true, keyCode: 229 });
  assert.equal(rightEv.defaultPrevented, true);
  assert.equal(rows[0].part, '허리');

  // 3. Tab during active Korean IME composition calls preventDefault (never leaks focus to toolbar) and navigates column
  app.startInlineEdit(0, 'memo', cells['0:memo'], false);
  const memoInput = cells['0:memo'].querySelector('input');
  memoInput.dispatchEvent({ type: 'compositionstart' });
  memoInput.value = '충완';
  memoInput.setSelectionRange(2, 2);
  memoInput.dispatchEvent({ type: 'input', inputType: 'insertCompositionText', isComposing: true, data: '충완' });
  const tabEv = memoInput.dispatchEvent({ type: 'keydown', key: 'Process', code: 'Tab', isComposing: true, keyCode: 229 });
  assert.equal(tabEv.defaultPrevented, true, 'Tab must prevent browser focus escape');
  assert.equal(rows[0].memo, '충완');
  assert.deepEqual(navigatedCols, [{ r: 0, col: 'memo', dir: 1 }]);
});

test('self-echoed clinic schedule count realtime updates and unchanged disk snapshots are skipped, while concurrent push edits schedule follow-up sync', async () => {
  const context = vm.createContext({
    window: { addEventListener() {} },
    document: { activeElement: null, getElementById: () => null, querySelectorAll: () => [] },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout,
    clearTimeout,
    Date,
  });
  vm.runInContext(source + '\nglobalThis.App = PTApp;', context);
  const app = Object.create(context.App.prototype);

  // 1. Self-echoed postgres_changes matching cloudRecordVersions does not trigger redundant pullFromCloud
  const client = {};
  let pulls = 0;
  app.supabaseClient = client;
  app.currentDate = '2026-11-26';
  app.pendingSyncDates = new Set();
  app.cloudRecordVersions = new Map([['2026-11-26', { client, version: '2026-11-26T02:00:00.000Z', snapshot: '[]' }]]);
  app.isCellInteractionActive = () => false;
  app.pullFromCloud = async () => { pulls++; };

  app.handleRealtimeCloudChange('2026-11-26', '2026-11-26T02:00:00.000Z');
  assert.equal(pulls, 0, 'own echoed postgres_changes update must not re-pull full daily rows');

  app.handleRealtimeCloudChange('2026-11-26', '2026-11-26T02:01:00.000Z');
  assert.equal(pulls, 1, 'newer remote revision must still trigger pullFromCloud');

  // 2. Deduplicated persistDataStore / persistSyncBaselines skip redundant IndexedDB writes for identical verified snapshots
  const disk = new Map();
  let diskWrites = 0;
  const app2 = Object.create(context.App.prototype);
  app2._recordsOnDisk = true;
  app2._baselinesOnDisk = true;
  app2.syncStateDisk = async (key, value) => {
    if (value !== undefined) { diskWrites++; disk.set(key, value); }
    return disk.get(key);
  };
  const records = { '2026-11-26': [{ name: '김환자' }] };
  await app2.persistDataStore(records);
  await app2.persistDataStore(records);
  assert.equal(diskWrites, 1, 'identical already-verified records snapshot skips redundant disk transaction');
  records['2026-11-26'][0].memo = '추가';
  await app2.persistDataStore(records);
  assert.equal(diskWrites, 2, 'modified records snapshot persists immediately');

  // 3. Closed summary sidebar in month/year mode updates header count without scanning historical dates until opened
  let scannedDates = 0;
  const headerCount = { textContent: '' };
  const closedSidebar = { classList: { contains: cls => cls === 'summary-closed', toggle() {} }, setAttribute() {} };
  const summaryDoc = {
    documentElement: { classList: { toggle() {} } },
    getElementById: id => id === 'summarySidebar' ? closedSidebar : id === 'headerTotalCount' ? headerCount : null,
    querySelector: () => null,
  };
  const summaryCtx = vm.createContext({ window: { addEventListener() {} }, document: summaryDoc, localStorage: { getItem: () => null, setItem() {} } });
  vm.runInContext(source + '\nglobalThis.App = PTApp;', summaryCtx);
  const app3 = Object.create(summaryCtx.App.prototype);
  app3.summaryPeriod = 'month';
  app3.currentDate = '2026-11-26';
  app3.getDailySummary = () => ({ total: 17 });
  app3.getSummaryDates = () => { scannedDates++; return []; };
  app3.renderSummaryAnalytics = () => {};
  app3.renderWriterSummaryList = () => {};
  app3.renderSummaryList = () => {};
  app3.appendSummaryAverages = () => {};
  app3.updateSidebarStats();
  assert.equal(headerCount.textContent, '17');
  assert.equal(scannedDates, 0, 'closed sidebar must not scan multi-date history on every cell save');
});

test('startup restore and device persistence notices render compactly to the left of btnClinicLock and keep retry interactive', () => {
  const path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const titleRightMatch = html.match(/<div class="title-right">([\s\S]*?)<\/header>/);
  assert.ok(titleRightMatch, 'title-right section exists inside excel-titlebar');
  const titleRightHtml = titleRightMatch[1];
  const devIdx = titleRightHtml.indexOf('id="devicePersistenceNotice"');
  const restoreIdx = titleRightHtml.indexOf('id="localRestoreNotice"');
  const lockIdx = titleRightHtml.indexOf('id="btnClinicLock"');
  assert.ok(devIdx >= 0 && restoreIdx >= 0 && lockIdx >= 0, 'both notices and lock button live inside title-right');
  assert.ok(devIdx < lockIdx && restoreIdx < lockIdx, 'both notices appear to the left of btnClinicLock');

  // Verify updateLocalRestoreUI hides retry while loading, shows retry on error, and never marks .excel-app inert when notice is inside it
  const msgEl = { textContent: '' };
  const retryBtn = { hidden: false, disabled: false, onclick: null };
  const panel = {
    hidden: true,
    title: '',
    classList: { toggle(cls, on) { if (cls === 'is-error') panel.isError = on; } },
    querySelector: sel => sel === '[data-restore-message]' ? msgEl : sel === 'button' ? retryBtn : null,
  };
  const ribbon = { inert: false };
  const workspace = { inert: false };
  const appShell = { inert: false, contains: el => el === panel };
  const doc = {
    getElementById: id => id === 'localRestoreNotice' ? panel : null,
    querySelector: sel => sel === '.excel-app' ? appShell : null,
    querySelectorAll: sel => sel.includes('.excel-workspace') ? [ribbon, workspace] : [],
  };
  const ctx = vm.createContext({ window: { addEventListener() {} }, document: doc, localStorage: { getItem: () => null, setItem() {} } });
  vm.runInContext(source + '\nglobalThis.App = PTApp;', ctx);
  const app = Object.create(ctx.App.prototype);
  app._recordsRestorePending = true;
  app.updateLocalRestoreUI('loading');
  assert.equal(panel.hidden, false);
  assert.equal(msgEl.textContent, '기록 불러오는 중');
  assert.equal(retryBtn.hidden, true, 'retry button hidden during normal loading');
  assert.equal(appShell.inert, false, 'titlebar container stays interactive');
  assert.equal(ribbon.inert, true);
  assert.equal(workspace.inert, true);

  app.updateLocalRestoreUI('records-error');
  assert.equal(msgEl.textContent, '기록 복원 실패');
  assert.equal(retryBtn.hidden, false, 'retry button visible on error');
  assert.equal(retryBtn.disabled, false);
  assert.equal(panel.isError, true);
});

test('exiting an active cell editor with arrow keys never skips the adjacent cell on plain IME replay, writer exit, gender landing, or compositionend race', () => {
  let now = 10000;
  const FakeDate = class extends Date {
    static now() { return now; }
  };
  class FakeKeyboardEvent {
    constructor(type, init = {}) {
      Object.assign(this, { type, defaultPrevented: false, cancelBubble: false }, init);
    }
    preventDefault() { this.defaultPrevented = true; }
    stopPropagation() { this.cancelBubble = true; }
    stopImmediatePropagation() { this.cancelBubble = true; this.immediateStopped = true; }
  }
  const doc = { activeElement: null, hasFocus: () => true, querySelectorAll: () => [], getElementById: () => null };
  doc.documentElement = makeElement('html', doc);
  doc.body = makeElement('body', doc);
  doc.body.isConnected = true;
  doc.createElement = tag => makeElement(tag, doc);

  const cols = ['no', 'gender', 'chartNo', 'name', 'part', 'prescription', 'extra', 'writer', 'memo', 'specialNote'];
  const rows = [0, 1, 2].map(() => Object.fromEntries(cols.map(k => [k, ''])));
  const sheet = makeElement('div', doc);
  sheet.isConnected = true;
  const cells = {};
  for (const r of [0, 1, 2]) {
    for (const c of cols) {
      const td = makeElement('td', doc);
      td.dataset = { row: String(r), col: c, colIdx: String(cols.indexOf(c)), colLetter: 'A', excelRow: String(r + 1) };
      sheet.appendChild(td);
      cells[`${r}:${c}`] = td;
    }
  }
  const lookup = sel => {
    const m = sel.match(/(?:\.excel-cell)?\[data-row="(\d+)"\]\[data-col="(\w+)"\]( input)?/);
    if (!m) return null;
    const cell = cells[`${m[1]}:${m[2]}`] || null;
    return m[3] ? cell?.querySelector('input') || null : cell;
  };
  sheet.querySelector = lookup;
  doc.querySelector = lookup;

  const context = vm.createContext({
    window: { addEventListener() {} },
    document: doc,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout: () => 0,
    clearTimeout() {},
    Date: FakeDate,
    Event: class Event { constructor(type) { this.type = type; } },
    KeyboardEvent: FakeKeyboardEvent,
  });
  vm.runInContext(source + '\nglobalThis.App = PTApp;', context);
  const app = Object.create(context.App.prototype);
  Object.assign(app, {
    currentDate: '2026-11-27',
    dataStore: { '2026-11-27': rows },
    activeCell: { rowIdx: 0, colKey: 'name' },
    elTableBody: sheet,
    elSheetContainer: sheet,
    elFormulaInput: { value: '' },
    elSearchInput: { value: '' },
    elCellAddress: { textContent: '' },
    elSelectedCellCoords: { textContent: '' },
    getCurrentRows: () => rows,
    usesNativeCellInput: () => true,
    getCellInputLanguage: () => 'kor',
    isKoreanPreferredColumn: col => !['writer', 'gender'].includes(col),
    isCellAutocompleteEnabled: () => false,
    isAutocompleteOpen: () => false,
    initMemoInput() {},
    closeAutocompleteMenu() {},
    closeGenderDropdown() {},
    hideContextMenu() {},
    clearHeaderSelections() {},
    updateActiveHeaders() {},
    highlightCell() {},
    updateHistoryDestinationHighlight() {},
    ensureCurrentCellVisible() {},
    updateFontColorIndicator() {},
    updateBackgroundColorIndicator() {},
    updateUnderlineIndicator() {},
    loadSearchHistory: async () => {},
    saveDataStore() {},
    debounceSaveDataStore() {},
    applyCellFormatting() {},
    renderColoredText(el, r, k) { if (!el.querySelector('input')) el.textContent = r[k] || ''; },
    getEffectiveCellRichText: () => null,
    normalizeCellEditorValue: (_i, v) => v,
    assembleCellEditorText: (_i, v) => v,
    endNativeCellEditing(inp) { inp.blur?.(); inp.dataset.composing = 'false'; inp.dataset.nativeComposing = 'false'; },
    applyCompoundPatientInput: () => false,
    applyAutocompleteColor() {},
    refreshNewPatientRows() {},
    getCellEditorValue: inp => inp.value,
    isHangulToggleKeyEvent: () => false,
    toggleCellInputLanguage: () => false,
    clearKoreanKeyBuffer() {},
    handleClipboardArrowHandoff: () => false,
    handleForcedCorrectionDelete: () => false,
    handleForcedCorrectionShortcut: () => false,
    handleCellRowSelectShortcut: () => false,
    handleHistoryShortcut: () => false,
    handleRowDeleteShortcut: () => false,
    rememberPatientSearchDraft() {},
    updateForcedCorrection() {},
    refreshNativeLanguagePreview() {},
    isSearchShortcut: () => false,
    isBlockingModalOpen: () => false,
  });
  sheet.addEventListener('keydown', e => app.handleGlobalKeyDown(e));

  // 1. Active Korean IME composition + plain ArrowRight replay (after keyup!) moves strictly 1 cell (name -> part, NOT prescription)
  app.selectCell(0, 'name', cells['0:name'], true);
  let nameInput = cells['0:name'].querySelector('input');
  nameInput.dispatchEvent({ type: 'compositionstart' });
  nameInput.value = '홍길동';
  nameInput.setSelectionRange(3, 3);
  nameInput.dispatchEvent({ type: 'input', inputType: 'insertCompositionText', isComposing: true, data: '동' });
  nameInput.dispatchEvent({ type: 'keydown', key: 'Process', code: 'ArrowRight', isComposing: true, keyCode: 229 });
  assert.equal(rows[0].name, '홍길동');
  assert.deepEqual({ ...app.activeCell }, { rowIdx: 0, colKey: 'part' });

  // Simulate OS keyup arriving first, then OS IME flushing a plain non-composing ArrowRight 15ms later
  now += 15;
  app.releaseEditorNavigationKey({ key: 'ArrowRight', code: 'ArrowRight' });
  const partArmed = cells['0:part'].querySelector('input');
  partArmed.dispatchEvent({ type: 'keydown', key: 'ArrowRight', code: 'ArrowRight', isComposing: false, repeat: false });
  assert.deepEqual({ ...app.activeCell }, { rowIdx: 0, colKey: 'part' }, 'plain IME replay must not skip part to prescription');

  // Deliberate second ArrowRight tap by the user immediately moves to prescription
  now += 30;
  partArmed.dispatchEvent({ type: 'keydown', key: 'ArrowRight', code: 'ArrowRight', isComposing: false, repeat: false });
  assert.deepEqual({ ...app.activeCell }, { rowIdx: 0, colKey: 'prescription' }, 'deliberate second arrow press navigates normally');

  // 2. ArrowDown during Korean IME composition + plain ArrowDown replay moves strictly 1 row (row 0 -> row 1, NOT row 2)
  now += 200;
  app.selectCell(0, 'part', cells['0:part'], true);
  const partInput = cells['0:part'].querySelector('input');
  partInput.dispatchEvent({ type: 'compositionstart' });
  partInput.value = '허리';
  partInput.setSelectionRange(2, 2);
  partInput.dispatchEvent({ type: 'input', inputType: 'insertCompositionText', isComposing: true, data: '리' });
  partInput.dispatchEvent({ type: 'keydown', key: 'Process', code: 'ArrowDown', isComposing: true, keyCode: 229 });
  assert.deepEqual({ ...app.activeCell }, { rowIdx: 1, colKey: 'part' });
  now += 10;
  const row1PartArmed = cells['1:part'].querySelector('input');
  row1PartArmed.dispatchEvent({ type: 'keydown', key: 'ArrowDown', code: 'ArrowDown', isComposing: false, repeat: false });
  assert.deepEqual({ ...app.activeCell }, { rowIdx: 1, colKey: 'part' }, 'pre-keyup plain ArrowDown replay must not skip row 1 to row 2');
  app.releaseEditorNavigationKey({ key: 'ArrowDown', code: 'ArrowDown' });

  // 3. Writer column Korean-mode initial entry + ArrowRight + plain IME replay lands on memo (never skips memo to specialNote)
  now += 200;
  app.selectCell(0, 'writer', cells['0:writer'], true);
  const writerInput = cells['0:writer'].querySelector('input');
  writerInput.dispatchEvent({ type: 'keydown', key: 'Process', code: 'KeyS', isComposing: true, keyCode: 229 });
  assert.equal(writerInput.value, 'S');
  writerInput.dispatchEvent({ type: 'keydown', key: 'Process', code: 'ArrowRight', isComposing: true, keyCode: 229 });
  assert.deepEqual({ ...app.activeCell }, { rowIdx: 0, colKey: 'memo' });
  now += 15;
  app.releaseEditorNavigationKey({ key: 'ArrowRight', code: 'ArrowRight' });
  const memoArmed = cells['0:memo'].querySelector('input');
  memoArmed.dispatchEvent({ type: 'keydown', key: 'ArrowRight', code: 'ArrowRight', isComposing: false, repeat: false });
  assert.deepEqual({ ...app.activeCell }, { rowIdx: 0, colKey: 'memo' }, 'writer ArrowRight exit must not skip memo to specialNote');

  // 4. Exiting "no" via ArrowRight onto "gender" (no <input>, #sheetContainer focused) + plain ArrowRight replay stays on gender
  now += 200;
  app.selectCell(0, 'no', cells['0:no'], true);
  const noInput = cells['0:no'].querySelector('input');
  noInput.value = '1';
  noInput.setSelectionRange(1, 1);
  noInput.dispatchEvent({ type: 'compositionend', data: '1' }); // compositionend racing right before keydown
  now += 5;
  noInput.dispatchEvent({ type: 'keydown', key: 'ArrowRight', code: 'ArrowRight', isComposing: false, repeat: false });
  assert.deepEqual({ ...app.activeCell }, { rowIdx: 0, colKey: 'gender' });
  now += 10;
  app.releaseEditorNavigationKey({ key: 'ArrowRight', code: 'ArrowRight' });
  app.handleGlobalKeyDown(new FakeKeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', target: sheet }));
  assert.deepEqual({ ...app.activeCell }, { rowIdx: 0, colKey: 'gender' }, 'ArrowRight landing on gender must not skip gender to chartNo');

  // 5. Name cell active editor exits immediately to chartNo on ArrowLeft (from any caret or IME composing state) without skipping chartNo to gender
  now += 200;
  rows[0].name = '';
  app.selectCell(0, 'name', cells['0:name'], true);
  nameInput = cells['0:name'].querySelector('input');
  nameInput.dispatchEvent({ type: 'compositionstart' });
  nameInput.value = '김철수';
  nameInput.setSelectionRange(3, 3);
  nameInput.dispatchEvent({ type: 'input', inputType: 'insertCompositionText', isComposing: true, data: '수' });
  nameInput.dispatchEvent({ type: 'keydown', key: 'Process', code: 'ArrowLeft', isComposing: true, keyCode: 229 });
  assert.equal(rows[0].name, '김철수', 'name cell text committed on ArrowLeft');
  assert.deepEqual({ ...app.activeCell }, { rowIdx: 0, colKey: 'chartNo' }, 'name ArrowLeft moves selection border to chartNo');
  now += 10;
  app.releaseEditorNavigationKey({ key: 'ArrowLeft', code: 'ArrowLeft' });
  const chartArmed = cells['0:chartNo'].querySelector('input');
  chartArmed.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', code: 'ArrowLeft', isComposing: false, repeat: false });
  assert.deepEqual({ ...app.activeCell }, { rowIdx: 0, colKey: 'chartNo' }, 'replayed ArrowLeft must not skip chartNo to gender');

  // 6. In-cell ArrowLeft on 1-syllable composing text in part (when autocomplete closed) moves caret to 0 and consumes IME replay
  now += 200;
  rows[0].part = '';
  app.selectCell(0, 'part', cells['0:part'], true);
  const partCaretInput = cells['0:part'].querySelector('input');
  partCaretInput.dispatchEvent({ type: 'compositionstart' });
  partCaretInput.value = '목';
  partCaretInput.setSelectionRange(1, 1);
  partCaretInput.dispatchEvent({ type: 'input', inputType: 'insertCompositionText', isComposing: true, data: '목' });
  partCaretInput.dispatchEvent({ type: 'keydown', key: 'Process', code: 'ArrowLeft', isComposing: true, keyCode: 229 });
  partCaretInput.setSelectionRange(0, 0);
  now += 10;
  const replayCaretLeft = partCaretInput.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', code: 'ArrowLeft', isComposing: false, repeat: false });
  assert.equal(replayCaretLeft.defaultPrevented, true, 'IME caret replay consumed inside active editor');
  assert.deepEqual({ ...app.activeCell }, { rowIdx: 0, colKey: 'part' });
});

test('autocomplete ArrowDown/ArrowUp in part, prescription, extra, writer, memo, specialNote moves strictly one item and never jumps 2 items or resets to top on IME replay or history refresh', () => {
  let now = 20000;
  const FakeDate = class extends Date {
    static now() { return now; }
  };
  let menuEl = null;
  const doc = {
    activeElement: null,
    hasFocus: () => true,
    querySelectorAll: () => [],
    getElementById: id => id === 'cellAutocompleteMenu' ? menuEl : null,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement = makeElement('html', doc);
  doc.body = makeElement('body', doc);
  doc.body.isConnected = true;
  const origAppend = doc.body.appendChild.bind(doc.body);
  doc.body.appendChild = child => {
    if (child.id === 'cellAutocompleteMenu') {
      child.remove = () => { if (menuEl === child) menuEl = null; };
      menuEl = child;
    }
    return origAppend(child);
  };
  doc.createElement = tag => {
    const el = makeElement(tag, doc);
    el.offsetWidth = 160;
    el.offsetHeight = 120;
    el.setAttribute = () => {};
    el.scrollIntoView = () => {};
    el.querySelectorAll = sel => sel === '.autocomplete-item' ? el.children : [];
    el.querySelector = sel => sel === '.autocomplete-hint-badge'
      ? (el.children.find(c => String(c.className).includes('autocomplete-hint-badge')) || null) : null;
    return el;
  };

  const cols = ['part', 'prescription', 'extra', 'writer', 'memo', 'specialNote'];
  const rows = [Object.fromEntries(cols.map(k => [k, '']))];
  const sheet = makeElement('div', doc);
  sheet.isConnected = true;
  const cells = {};
  for (const c of cols) {
    const td = makeElement('td', doc);
    td.dataset = { row: '0', col: c, colIdx: String(cols.indexOf(c)), colLetter: 'E', excelRow: '1' };
    td.getBoundingClientRect = () => ({ left: 100, top: 100, bottom: 128, width: 120 });
    sheet.appendChild(td);
    cells[c] = td;
  }
  sheet.querySelector = sel => {
    const m = sel.match(/\[data-row="0"\]\[data-col="(\w+)"\]( input)?/);
    if (!m) return null;
    const cell = cells[m[1]] || null;
    return m[2] ? cell?.querySelector('input') || null : cell;
  };

  const context = vm.createContext({
    window: { addEventListener() {}, removeEventListener() {}, innerWidth: 1200, innerHeight: 800 },
    document: doc,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    getComputedStyle: () => ({ font: '14px sans-serif', fontSize: '14px', paddingLeft: '6px', letterSpacing: 'normal', color: 'rgb(17, 17, 17)', textAlign: 'left' }),
    setTimeout: () => 0,
    clearTimeout() {},
    Date: FakeDate,
    Event: class Event { constructor(type) { this.type = type; } },
  });
  vm.runInContext(source + '\nglobalThis.App = PTApp;', context);
  const app = Object.create(context.App.prototype);
  Object.assign(app, {
    currentDate: '2026-11-27',
    dataStore: { '2026-11-27': rows },
    cloudSearchHistory: {},
    activeCell: { rowIdx: 0, colKey: 'part' },
    elTableBody: sheet,
    elSheetContainer: sheet,
    elFormulaInput: { value: '' },
    elSearchInput: { value: '' },
    elCellAddress: { textContent: '' },
    elSelectedCellCoords: { textContent: '' },
    getCurrentRows: () => rows,
    usesNativeCellInput: () => true,
    getCellInputLanguage: () => 'kor',
    isKoreanPreferredColumn: col => !['writer', 'gender'].includes(col),
    initMemoInput() {},
    closeGenderDropdown() {},
    hideContextMenu() {},
    clearHeaderSelections() {},
    updateActiveHeaders() {},
    highlightCell() {},
    updateHistoryDestinationHighlight() {},
    ensureCurrentCellVisible() {},
    updateFontColorIndicator() {},
    updateBackgroundColorIndicator() {},
    updateUnderlineIndicator() {},
    updateInlineAutocompletePreview() {},
    loadSearchHistory: async () => {},
    saveDataStore() {},
    debounceSaveDataStore() {},
    applyCellFormatting() {},
    renderColoredText(el, r, k) { el.textContent = r[k] || ''; },
    renderAutocompleteText(el, _col, cand) { el.textContent = String(cand); },
    getEffectiveCellRichText: () => null,
    refreshNativeLanguagePreview() {},
  });

  // 1. In part, extra, memo, specialNote (3-row menu: [typed, cand1(selected=1), cand2]),
  //    Korean IME ArrowDown + compositionend + plain ArrowDown replay moves 1 -> 2 (NEVER wraps 2 -> 0 top row!)
  for (const col of ['part', 'extra', 'memo', 'specialNote']) {
    now += 300;
    app.selectCell(0, col, cells[col], true);
    const input = cells[col].querySelector('input');
    input.dispatchEvent({ type: 'compositionstart' });
    input.value = '충';
    input.setSelectionRange(1, 1);
    input.dispatchEvent({ type: 'input', inputType: 'insertCompositionText', isComposing: true, data: '충' });
    app.showAutocompleteMenu(0, col, cells[col], input, ['충격파', '충격파 2회']);
    assert.equal(app.autocompleteState.selectedIndex, 1, `${col} starts on first suggestion (idx 1)`);

    // Single physical ArrowDown during Korean IME composition:
    // Event #1 (keyCode 229) -> compositionend -> Event #2 (plain ArrowDown replay)
    input.dispatchEvent({ type: 'keydown', key: 'ArrowDown', code: 'ArrowDown', isComposing: true, keyCode: 229 });
    assert.equal(app.autocompleteState.selectedIndex, 2, `${col} moves one item down to idx 2`);
    now += 3;
    input.dispatchEvent({ type: 'compositionend', data: '충' });
    app.showAutocompleteMenu(0, col, cells[col], input, ['충격파', '충격파 2회']);
    assert.equal(app.autocompleteState.selectedIndex, 2, `${col} compositionend refresh keeps idx 2`);
    now += 5;
    input.dispatchEvent({ type: 'keyup', key: 'ArrowDown', code: 'ArrowDown' });
    now += 5;
    const replay = input.dispatchEvent({ type: 'keydown', key: 'ArrowDown', code: 'ArrowDown', isComposing: false, repeat: false });
    assert.equal(replay.defaultPrevented, true);
    assert.equal(app.autocompleteState.selectedIndex, 2, `${col} plain IME replay must not wrap idx 2 back to top idx 0`);

    // Formatting metadata arriving from async loadSearchHistory preserves idx 2 instead of resetting to top
    const formattedSecond = app.makePresetCandidate('충격파 2회', { color: '#2563eb', fontWeight: 700, richText: null });
    app.showAutocompleteMenu(0, col, cells[col], input, ['충격파', formattedSecond]);
    assert.equal(app.autocompleteState.selectedIndex, 2, `${col} async formatting variant refresh keeps idx 2`);
    app.closeAutocompleteMenu();
  }

  // 2. In prescription & writer (where showTypedValue is false, starting at idx 0):
  //    4 items -> single ArrowDown + IME replay moves 0 -> 1 (NEVER 2 steps to idx 2!), then second deliberate ArrowDown moves 1 -> 2
  for (const [col, items] of [['prescription', ['척추', '사지', '한랭', '견인']], ['writer', ['S', 'J', 'K']]]) {
    now += 300;
    app.selectCell(0, col, cells[col], true);
    const input = cells[col].querySelector('input');
    input.dataset.presetPickerMode = 'true';
    app.showAutocompleteMenu(0, col, cells[col], input, items, { includeTypedValue: false, isPresetPicker: true });
    assert.equal(app.autocompleteState.selectedIndex, 0);

    input.dispatchEvent({ type: 'keydown', key: 'Process', code: 'ArrowDown', isComposing: true, keyCode: 229 });
    assert.equal(app.autocompleteState.selectedIndex, 1, `${col} moves 0 -> 1`);
    now += 10;
    input.dispatchEvent({ type: 'keydown', key: 'ArrowDown', code: 'ArrowDown', isComposing: false, repeat: false });
    assert.equal(app.autocompleteState.selectedIndex, 1, `${col} IME replay must not jump 2 items to idx 2`);
    input.dispatchEvent({ type: 'keyup', key: 'ArrowDown', code: 'ArrowDown' });

    // Deliberate next ArrowDown moves 1 -> 2
    now += 100;
    input.dispatchEvent({ type: 'keydown', key: 'ArrowDown', code: 'ArrowDown', isComposing: false, repeat: false });
    assert.equal(app.autocompleteState.selectedIndex, 2, `${col} deliberate second press moves 1 -> 2`);
    input.dispatchEvent({ type: 'keyup', key: 'ArrowDown', code: 'ArrowDown' });
    app.closeAutocompleteMenu();
  }
});

test('entering gender character always allows immediate ArrowLeft and ArrowRight navigation even when previous editor keyup was dropped or range drifted', () => {
  let now = 30000;
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }

  const doc = {
    activeElement: null,
    documentElement: { classList: { contains: () => false } },
    hasFocus: () => true,
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement = makeElement('html', doc);
  doc.body = makeElement('body', doc);
  doc.body.isConnected = true;
  doc.createElement = tag => {
    const el = makeElement(tag, doc);
    el.setAttribute = () => {};
    el.scrollIntoView = () => {};
    el.blur = () => {
      if (doc.activeElement === el) doc.activeElement = doc.body;
      el.dispatchEvent({ type: 'blur' });
    };
    return el;
  };

  const cols = ['no', 'gender', 'chartNo', 'name'];
  const rows = [
    { no: '', gender: '', chartNo: '', name: '' },
    { no: '', gender: '', chartNo: '', name: '' },
  ];
  const sheet = makeElement('div', doc);
  sheet.isConnected = true;
  const cells = [{}, {}];
  for (let r = 0; r < rows.length; r++) {
    const tr = makeElement('tr', doc);
    tr.dataset = { rowIdx: String(r) };
    sheet.appendChild(tr);
    for (let c = 0; c < cols.length; c++) {
      const col = cols[c];
      const td = makeElement('td', doc);
      td.className = 'excel-cell';
      td.dataset = { row: String(r), col, colIdx: String(c), colLetter: ['A', 'B', 'C', 'D'][c], excelRow: String(r + 1) };
      td.scrollIntoView = () => {};
      td.closest = sel => sel === 'tr' ? tr : (sel === '.excel-cell' ? td : null);
      tr.appendChild(td);
      cells[r][col] = td;
    }
  }
  sheet.querySelector = sel => {
    const m = sel.match(/\[data-row="(\d+)"\]\[data-col="(\w+)"\]( input)?/);
    if (!m) return null;
    const cell = cells[Number(m[1])]?.[m[2]] || null;
    return m[3] ? cell?.querySelector('input') || null : cell;
  };
  doc.querySelector = sel => {
    const m = sel.match(/\.excel-cell\[data-row="(\d+)"\]\[data-col="(\w+)"\]/);
    if (m) return cells[Number(m[1])]?.[m[2]] || null;
    return null;
  };

  const context = vm.createContext({
    window: { addEventListener() {}, removeEventListener() {}, getSelection: () => ({ removeAllRanges() {} }), innerWidth: 1200, innerHeight: 800 },
    document: doc,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    getComputedStyle: () => ({ font: '14px sans-serif', fontSize: '14px', paddingLeft: '6px', letterSpacing: 'normal', color: 'rgb(17, 17, 17)', textAlign: 'left' }),
    setTimeout: () => 0,
    clearTimeout() {},
    Date: FakeDate,
    KeyboardEvent: class KeyboardEvent {
      constructor(type, init = {}) { Object.assign(this, { type, defaultPrevented: false }, init); }
      preventDefault() { this.defaultPrevented = true; }
      stopPropagation() {}
      stopImmediatePropagation() {}
    },
    Event: class Event { constructor(type, init = {}) { Object.assign(this, { type }, init); } },
  });
  vm.runInContext(source + '\nglobalThis.App = PTApp;', context);
  const app = Object.create(context.App.prototype);
  Object.assign(app, {
    currentDate: '2026-12-03',
    dataStore: { '2026-12-03': rows },
    cloudSearchHistory: {},
    activeCell: { rowIdx: 0, colKey: 'no' },
    elTableBody: sheet,
    elSheetContainer: sheet,
    elFormulaInput: { value: '' },
    elSearchInput: { value: '' },
    elCellAddress: { textContent: '' },
    elSelectedCellCoords: { textContent: '' },
    getCurrentRows: () => rows,
    usesNativeCellInput: () => true,
    getCellInputLanguage: () => 'kor',
    initMemoInput() {},
    hideContextMenu() {},
    updateHistoryDestinationHighlight() {},
    ensureCurrentCellVisible() {},
    updateFontColorIndicator() {},
    updateBackgroundColorIndicator() {},
    updateUnderlineIndicator() {},
    loadSearchHistory: async () => {},
    saveDataStore() {},
    debounceSaveDataStore() {},
    applyCellFormatting() {},
    renderColoredText(el, r, k) { el.textContent = r[k] || ''; },
    refreshNewPatientRows() {},
    cancelSheetPointerInteraction() { this.isSelectingRange = false; },
  });

  const fireGlobalKey = (props) => {
    const ev = {
      target: doc.activeElement || sheet,
      key: '',
      code: '',
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      repeat: false,
      isComposing: false,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
      stopImmediatePropagation() {},
      ...props,
    };
    app.handleGlobalKeyDown(ev);
    return ev;
  };

  // Case 1: Enter '1' in `no` -> press ArrowRight (detached <input> drops keyup on document!)
  // -> immediately type 'f' ('ㄹ') on `gender` within 40ms -> press ArrowRight within 40ms
  app.selectCell(0, 'no', cells[0].no, true);
  const noInput = cells[0].no.querySelector('input');
  noInput.value = '1';
  noInput.setSelectionRange(1, 1);
  noInput._lastCompositionEndAt = now - 20;
  noInput.dispatchEvent({ type: 'keydown', key: 'ArrowRight', code: 'ArrowRight', isComposing: false });
  assert.deepEqual({ ...app.activeCell }, { rowIdx: 0, colKey: 'gender' });
  // Simulate dropped keyup on document; user types 'ㄹ' 40ms later and ArrowRight 40ms after that
  now += 40;
  fireGlobalKey({ key: 'ㄹ', code: 'KeyF' });
  assert.equal(rows[0].gender, 'F');
  now += 40;
  fireGlobalKey({ key: 'ArrowRight', code: 'ArrowRight' });
  assert.deepEqual({ ...app.activeCell }, { rowIdx: 0, colKey: 'chartNo' },
    'ArrowRight must immediately move from gender to chartNo after entering F');

  // Case 2: Enter '102' in `chartNo` -> press ArrowLeft (detached <input> drops keyup, leaving presetLeftKeyHeld!)
  // -> type 'm' on `gender` -> press ArrowLeft even 50ms or 1500ms later
  now += 300;
  app.selectCell(0, 'chartNo', cells[0].chartNo, true);
  const chartInput = cells[0].chartNo.querySelector('input');
  chartInput.value = '102';
  chartInput.setSelectionRange(3, 3);
  chartInput.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', code: 'ArrowLeft', isComposing: false });
  assert.deepEqual({ ...app.activeCell }, { rowIdx: 0, colKey: 'gender' });
  assert.equal(app.presetLeftKeyHeld, true, 'presetLeftKeyHeld was armed by ArrowLeft editor exit');
  // Without any ArrowLeft keyup on document, type 'm' in gender cell
  now += 50;
  fireGlobalKey({ key: 'm', code: 'KeyM' });
  assert.equal(rows[0].gender, 'M');
  assert.equal(app.presetLeftKeyHeld, false, 'typing in gender must clear stuck presetLeftKeyHeld');
  now += 50;
  fireGlobalKey({ key: 'ArrowLeft', code: 'ArrowLeft' });
  assert.deepEqual({ ...app.activeCell }, { rowIdx: 0, colKey: 'no' },
    'ArrowLeft must immediately move from gender to no after entering M');

  // Case 3: Even without typing in gender, if ArrowLeft keyup was dropped on editor exit,
  // a fresh non-repeat ArrowLeft after 250ms must not stay permanently stuck
  now += 300;
  app.selectCell(0, 'chartNo', cells[0].chartNo, true);
  const chartInput2 = cells[0].chartNo.querySelector('input');
  chartInput2.value = '103';
  chartInput2.setSelectionRange(3, 3);
  chartInput2.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', code: 'ArrowLeft', isComposing: false });
  assert.deepEqual({ ...app.activeCell }, { rowIdx: 0, colKey: 'gender' });
  now += 250;
  fireGlobalKey({ key: 'ArrowLeft', code: 'ArrowLeft', repeat: false });
  assert.deepEqual({ ...app.activeCell }, { rowIdx: 0, colKey: 'no' },
    'expired presetLeftKeyHeld must not block deliberate non-repeat ArrowLeft');

  // Case 4: Accidental 2-column selectedRange when clicking gender (brushing no or chartNo)
  // -> typing 'f' collapses selectedRange to gender so first ArrowRight / ArrowLeft moves to adjacent cell
  app.selectCell(0, 'gender', cells[0].gender, false);
  app.selectedRange = { minRow: 0, maxRow: 0, minCol: 0, maxCol: 1 };
  app.isSelectingRange = true;
  fireGlobalKey({ key: 'f', code: 'KeyF' });
  assert.equal(app.isSelectingRange, false);
  assert.deepEqual({ ...app.selectedRange }, { minRow: 0, maxRow: 0, minCol: 1, maxCol: 1 });
  fireGlobalKey({ key: 'ArrowRight', code: 'ArrowRight' });
  assert.deepEqual({ ...app.activeCell }, { rowIdx: 0, colKey: 'chartNo' },
    'ArrowRight must move to chartNo instead of collapsing onto gender');

  app.selectCell(0, 'gender', cells[0].gender, false);
  app.selectedRange = { minRow: 0, maxRow: 0, minCol: 1, maxCol: 2 };
  fireGlobalKey({ key: 'ㅡ', code: 'KeyM' });
  assert.equal(rows[0].gender, 'M');
  fireGlobalKey({ key: 'ArrowLeft', code: 'ArrowLeft' });
  assert.deepEqual({ ...app.activeCell }, { rowIdx: 0, colKey: 'no' },
    'ArrowLeft must move to no instead of collapsing onto gender');
});

test('search dialog opening, Korean IME Escape/Arrow/Enter, focus drift, dropped Cmd+F keyup, and paste never brick the app', async () => {
  let now = 50000;
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const timers = [];
  const docListeners = [];
  const doc = {
    activeElement: null,
    visibilityState: 'visible',
    documentElement: null,
    hasFocus: () => true,
    querySelector: () => null,
    querySelectorAll: sel => sel.includes('.modal-overlay')
      ? [promptModal, notFoundModal].filter(m => m.style.display === 'flex')
      : [],
    getElementById: id => {
      if (id === 'searchPromptModal') return promptModal;
      if (id === 'searchPromptInput') return promptInput;
      if (id === 'searchNotFoundModal') return notFoundModal;
      if (id === 'btnCloseSearchNotFound') return btnCloseNotFound;
      if (id === 'searchIncludeCurrentDate') return includeCheckbox;
      if (id === 'btnPatientSearch') return btnPatientSearch;
      if (id === 'searchPromptAutocompleteMenu') return acMenuEl;
      return null;
    },
    addEventListener(type, fn, cap) { docListeners.push({ type, fn, cap: Boolean(cap) }); },
    removeEventListener(type, fn, cap) {
      const idx = docListeners.findIndex(l => l.type === type && l.fn === fn && l.cap === Boolean(cap));
      if (idx >= 0) docListeners.splice(idx, 1);
    },
  };
  doc.documentElement = makeElement('html', doc);
  doc.body = makeElement('body', doc);
  doc.body.isConnected = true;
  let acMenuEl = null;
  const origBodyAppend = doc.body.appendChild.bind(doc.body);
  doc.body.appendChild = child => {
    if (child.id === 'searchPromptAutocompleteMenu') {
      child.remove = () => { if (acMenuEl === child) acMenuEl = null; };
      acMenuEl = child;
    }
    return origBodyAppend(child);
  };
  doc.createElement = tag => {
    const el = makeElement(tag, doc);
    el.setAttribute = () => {};
    el.removeAttribute = () => {};
    el.scrollIntoView = () => {};
    el.querySelectorAll = sel => sel === '[role="option"]' ? el.children : [];
    el.blur = () => {
      if (doc.activeElement === el) doc.activeElement = doc.body;
      el.dispatchEvent({ type: 'blur' });
    };
    return el;
  };

  const promptModal = makeElement('div', doc);
  promptModal.id = 'searchPromptModal';
  promptModal.isConnected = true;
  promptModal.style.display = 'none';
  const promptCard = makeElement('div', doc);
  promptCard.className = 'modal-card search-prompt-card';
  promptCard.getBoundingClientRect = () => ({ left: 300, top: 200, width: 260, height: 120 });
  const promptHeader = makeElement('div', doc);
  promptHeader.className = 'modal-header';
  promptHeader.setPointerCapture = () => {};
  promptCard.appendChild(promptHeader);
  promptCard.querySelector = sel => sel === '.modal-header' ? promptHeader : null;
  promptModal.appendChild(promptCard);
  promptModal.querySelector = sel => sel === '.search-prompt-card' ? promptCard : null;

  const promptInput = doc.createElement('input');
  promptInput.id = 'searchPromptInput';
  promptInput.isConnected = true;
  promptInput.getBoundingClientRect = () => ({ left: 314, top: 260, bottom: 294, width: 180 });
  promptInput.select = () => { promptInput.selectionStart = 0; promptInput.selectionEnd = promptInput.value.length; };
  promptInput.matches = sel => sel.includes('input') && !sel.includes('.cell-input-element');
  promptInput.closest = sel => sel === '.modal-overlay' ? promptModal : null;

  const includeCheckbox = doc.createElement('input');
  includeCheckbox.id = 'searchIncludeCurrentDate';
  includeCheckbox.type = 'checkbox';
  includeCheckbox.isConnected = true;
  includeCheckbox.matches = sel => sel.includes('input') && !sel.includes('.cell-input-element');
  includeCheckbox.closest = sel => sel === '.modal-overlay' ? promptModal : (sel.includes('input') ? includeCheckbox : null);

  const btnSubmit = doc.createElement('button');
  btnSubmit.id = 'btnSearchPromptSubmit';
  btnSubmit.innerHTML = '검색 <span>Enter</span>';
  btnSubmit.isConnected = true;

  const btnClosePrompt = doc.createElement('button');
  btnClosePrompt.id = 'btnCloseSearchPrompt';
  btnClosePrompt.isConnected = true;

  promptModal.contains = el => [promptModal, promptCard, promptHeader, promptInput, includeCheckbox, btnSubmit, btnClosePrompt].includes(el);

  const notFoundModal = makeElement('div', doc);
  notFoundModal.id = 'searchNotFoundModal';
  notFoundModal.isConnected = true;
  notFoundModal.style.display = 'none';
  const btnCloseNotFound = doc.createElement('button');
  btnCloseNotFound.id = 'btnCloseSearchNotFound';
  btnCloseNotFound.isConnected = true;
  notFoundModal.contains = el => el === notFoundModal || el === btnCloseNotFound;

  const btnPatientSearch = doc.createElement('button');
  btnPatientSearch.id = 'btnPatientSearch';
  btnPatientSearch.isConnected = true;

  const sheet = makeElement('div', doc);
  sheet.isConnected = true;
  const rows = [
    { no: '1', gender: 'F', chartNo: '101', name: '김철수', part: '허리' },
    { no: '2', gender: '', chartNo: '', name: '', part: '' },
  ];
  const cols = ['no', 'gender', 'chartNo', 'name', 'part'];
  const cells = [{}, {}];
  for (let r = 0; r < rows.length; r++) {
    const tr = makeElement('tr', doc);
    tr.dataset = { rowIdx: String(r) };
    sheet.appendChild(tr);
    for (let c = 0; c < cols.length; c++) {
      const col = cols[c];
      const td = makeElement('td', doc);
      td.className = 'excel-cell';
      td.dataset = { row: String(r), col, colIdx: String(c), colLetter: 'ABCDE'[c], excelRow: String(r + 1) };
      td.scrollIntoView = () => {};
      td.closest = sel => sel === 'tr' ? tr : (sel === '.excel-cell' ? td : null);
      tr.appendChild(td);
      cells[r][col] = td;
    }
  }
  sheet.querySelector = sel => {
    const m = sel.match(/\[data-row="(\d+)"\]\[data-col="(\w+)"\]( input)?/);
    if (!m) return null;
    const cell = cells[Number(m[1])]?.[m[2]] || null;
    return m[3] ? cell?.querySelector('input') || null : cell;
  };
  doc.querySelector = sel => {
    const m = sel.match(/\.excel-cell\[data-row="(\d+)"\]\[data-col="(\w+)"\]/);
    return m ? cells[Number(m[1])]?.[m[2]] || null : null;
  };

  const context = vm.createContext({
    window: { addEventListener() {}, removeEventListener() {}, getSelection: () => ({ removeAllRanges() {} }), innerWidth: 1200, innerHeight: 800 },
    document: doc,
    navigator: { platform: 'MacIntel' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    getComputedStyle: () => ({ display: 'flex', font: '14px sans-serif', fontSize: '14px', paddingLeft: '6px', letterSpacing: 'normal', color: 'rgb(17, 17, 17)', textAlign: 'left' }),
    setTimeout: fn => { timers.push(fn); return timers.length; },
    clearTimeout() {},
    Date: FakeDate,
    Event: class Event { constructor(type, init = {}) { Object.assign(this, { type }, init); } },
  });
  vm.runInContext(source + '\nglobalThis.App = PTApp;', context);
  const app = Object.create(context.App.prototype);
  let pastedToSheet = 0;
  Object.assign(app, {
    currentDate: '2026-12-09',
    dataStore: {
      '2026-12-09': rows,
      '2026-11-10': [
        { chartNo: '101', name: '김철수', part: '허리' },
        { chartNo: '102', name: '김영희', part: '목' },
        { chartNo: '103', name: '류현진', part: '어깨' },
      ],
    },
    cloudSearchHistory: {},
    activeCell: { rowIdx: 0, colKey: 'part' },
    elTableBody: sheet,
    elSheetContainer: sheet,
    elFormulaInput: { value: '' },
    elSearchInput: { value: '', addEventListener() {} },
    elBtnClearSearch: { style: {}, addEventListener() {} },
    elCellAddress: { textContent: '' },
    elSelectedCellCoords: { textContent: '' },
    elSearchPromptModal: promptModal,
    elSearchPromptInput: promptInput,
    elBtnSearchPromptSubmit: btnSubmit,
    elBtnCloseSearchPrompt: btnClosePrompt,
    elSearchNotFoundModal: notFoundModal,
    elBtnCloseSearchNotFound: btnCloseNotFound,
    getCurrentRows: () => rows,
    usesNativeCellInput: () => true,
    getCellInputLanguage: () => 'kor',
    initMemoInput() {},
    hideContextMenu() {},
    updateHistoryDestinationHighlight() {},
    ensureCurrentCellVisible() {},
    updateFontColorIndicator() {},
    updateBackgroundColorIndicator() {},
    updateUnderlineIndicator() {},
    loadSearchHistory: async () => false,
    saveDataStore() {},
    debounceSaveDataStore() {},
    applyCellFormatting() {},
    renderColoredText(el, r, k) { el.textContent = r[k] || ''; },
    refreshNewPatientRows() {},
    cancelSheetPointerInteraction() { this.isSelectingRange = false; },
    pasteSelection() { pastedToSheet++; },
    setIncludeCurrentDateSearch(v) { this.includeCurrentDateSearch = v; },
    readDevicePanelState: () => ({ enabled: false, updatedAt: 0 }),
  });

  // 1. Korean IME Escape inside #searchPromptInput (both macOS Escape+isComposing and Windows Process+code:Escape+229) closes immediately
  for (const escVariant of [
    { key: 'Escape', code: 'Escape', keyCode: 27, isComposing: true },
    { key: 'Process', code: 'Escape', keyCode: 229, isComposing: true },
  ]) {
    app.openSearchPromptModal(0, '');
    assert.equal(promptModal.style.display, 'flex');
    promptInput.value = '김';
    promptInput.dataset.nativeComposing = 'true';
    app.handleSearchPromptKeyDown({ ...escVariant, preventDefault() {}, stopPropagation() {} });
    assert.equal(promptModal.style.display, 'none', 'Escape during Korean IME composition must close search prompt immediately');
  }

  // 2. Search prompt autocomplete dropdown is hidden by default while typing; when explicitly enabled, IME ArrowDown moves strictly 1 step
  app.openSearchPromptModal(0, '');
  promptInput.value = '김';
  app.queueSearchPromptAutocomplete();
  app.updateSearchPromptAutocomplete();
  assert.equal(app.isSearchPromptAutocompleteEnabled(), false, 'search prompt related-name dropdown is hidden by default');
  assert.equal(app._searchPromptACMenu, null, 'typing in search prompt must not render #searchPromptAutocompleteMenu below input');
  assert.equal(doc.getElementById('searchPromptAutocompleteMenu'), null);

  app.isSearchPromptAutocompleteEnabled = () => true;
  app.updateSearchPromptAutocomplete();
  assert.equal(app._searchPromptACIndex, 0);
  app.handleSearchPromptKeyDown({ key: 'Process', code: 'ArrowDown', keyCode: 229, isComposing: true, preventDefault() {}, stopPropagation() {} });
  assert.equal(app._searchPromptACIndex, 1, 'IME ArrowDown moves search prompt suggestion 0 -> 1');
  now += 10;
  app.handleSearchPromptKeyDown({ key: 'ArrowDown', code: 'ArrowDown', isComposing: false, repeat: false, preventDefault() {}, stopPropagation() {} });
  assert.equal(app._searchPromptACIndex, 1, 'plain IME replay must not jump 2 items in search prompt');
  delete app.isSearchPromptAutocompleteEnabled;
  app.closeSearchPromptAutocomplete();

  // 3. IME Enter when composition resolves to empty query keeps focus on #searchPromptInput instead of stranding document.body
  timers.length = 0;
  promptInput.value = '';
  app.handleSearchPromptKeyDown({ key: 'Process', code: 'Enter', keyCode: 229, isComposing: true, preventDefault() {}, stopPropagation() {} });
  while (timers.length) timers.shift()();
  assert.equal(promptModal.style.display, 'flex');
  assert.equal(doc.activeElement, promptInput, 'empty IME Enter must not drop focus to document.body while search modal stays open');

  // 4. Clicking submit button disables button during slow cloud lookup AND keeps focus on #searchPromptInput;
  //    pressing Ctrl+F or Escape while focus drifted to checkbox / body unsticks immediately without wiping active search
  let resolveLookup;
  app.supabaseClient = {};
  app.loadSearchHistory = () => new Promise(r => { resolveLookup = r; });
  promptInput.value = '없는환자';
  doc.activeElement = btnSubmit; // simulate button taking focus on click before becoming disabled
  const pendingSubmit = app.submitSearchPrompt();
  assert.equal(btnSubmit.disabled, true);
  assert.equal(doc.activeElement, promptInput, 'disabling submit button must immediately anchor focus back on #searchPromptInput');

  // Pressing Cmd+F while submission is stuck cancels in-flight submission and re-focuses/selects #searchPromptInput
  doc.activeElement = doc.body;
  app.handleGlobalKeyDown({ key: 'f', code: 'KeyF', metaKey: true, target: doc.body, preventDefault() {}, stopPropagation() {} });
  assert.equal(app.searchPromptSubmitting, false, 'Cmd+F while search prompt is open cancels stuck submission');
  assert.equal(btnSubmit.disabled, false);
  assert.equal(doc.activeElement, promptInput);
  resolveLookup?.(false);
  await pendingSubmit;

  // Focus on #searchIncludeCurrentDate checkbox + Escape closes #searchPromptModal without wiping active elSearchInput.value
  app.elSearchInput.value = '김철수';
  doc.activeElement = includeCheckbox;
  app.handleGlobalKeyDown({ key: 'Escape', code: 'Escape', keyCode: 27, target: includeCheckbox, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} });
  assert.equal(promptModal.style.display, 'none');
  assert.equal(app.elSearchInput.value, '김철수', 'closing search prompt from checkbox must not wipe active background search');
  app.elSearchInput.value = '';

  // 5. Window return (Alt+Tab back from EMR) while #searchPromptModal is open restores focus to #searchPromptInput
  app.openSearchPromptModal(0, '');
  doc.activeElement = doc.body;
  app.restoreCellWindowInput();
  assert.equal(doc.activeElement, promptInput, 'returning to window with search prompt open restores focus to #searchPromptInput');
  app.closeSearchPromptModal();

  // 6. Dropped keyup on macOS Cmd+F / Windows ControlRight (HanjaMode) never permanently locks openSearchPromptModal or typing 'ㄹ' (KeyF)
  app.selectCell(0, 'name', cells[0].name, true);
  const nameEditor = cells[0].name.querySelector('input');
  nameEditor.closest = sel => sel === '.excel-cell' ? cells[0].name : null;
  nameEditor.value = '김철수';
  app.searchPatientHistory = async () => true;
  app.handlePatientEditorSearchShortcut({ key: 'f', code: 'KeyF', metaKey: true, target: nameEditor, preventDefault() {}, stopPropagation() {} });
  assert.equal(app.directHistorySearchKeyHeld, true);

  // Windows Korean IME ControlRight keyup with key='HanjaMode' releases directHistorySearchKeyHeld
  app.releaseHistorySearchKey({ key: 'HanjaMode', code: 'ControlRight' });
  assert.equal(app.directHistorySearchKeyHeld, false);

  // Even if NO keyup ever fired (macOS Meta held / dropped keyup), after 300ms a fresh Cmd+F opens #searchPromptModal and allows typing 'ㄹ' ('류')
  app.directHistorySearchKeyHeld = true;
  app.directHistorySearchKeyHeldUntil = now + 260;
  app.historyApplyBlockedKey = 'f';
  app.historySearchKeyAt = now;
  now += 300;
  app.openSearchPromptModal(0, '');
  assert.equal(promptModal.style.display, 'flex', 'expired directHistorySearchKeyHeld must not block opening search prompt');
  app.handleSearchPromptKeyDown({ key: 'r', code: 'KeyF', keyCode: 70, repeat: false, preventDefault() {}, stopPropagation() {} });
  // Wait: 'f' in handleSearchPromptKoreanKey maps KeyF -> 'ㄹ'
  promptInput.value = '';
  app.handleSearchPromptKeyDown({ key: 'f', code: 'KeyF', keyCode: 70, repeat: false, preventDefault() {}, stopPropagation() {} });
  assert.equal(promptInput.value, 'ㄹ', 'expired historyApplyBlockedKey must never block typing Korean initial ㄹ in search prompt');
  app.closeSearchPromptModal();

  // 7. Pressing Cmd+F while #searchNotFoundModal is open closes it and opens #searchPromptModal cleanly
  app.showSearchNotFoundModal('일치하는 환자 내역이 없습니다.', { query: '999', targetRowIdx: 0 });
  assert.equal(notFoundModal.style.display, 'flex');
  let defaultPrevented = false;
  app.handleGlobalKeyDown({
    key: 'f', code: 'KeyF', metaKey: true, target: btnCloseNotFound,
    preventDefault() { defaultPrevented = true; }, stopPropagation() {}, stopImmediatePropagation() {},
  });
  assert.equal(defaultPrevented, true);
  assert.equal(notFoundModal.style.display, 'none');
  assert.equal(promptModal.style.display, 'flex', 'Cmd+F on searchNotFoundModal transitions directly to searchPromptModal');

  // 8. Pasting while crossDateSelection is active and #searchPromptModal is open pastes into #searchPromptInput instead of background history
  app.crossDateSelection = { minRow: 0, maxRow: 0, minCol: 9, maxCol: 9, endRow: 0, endCol: 9 };
  promptInput.value = '';
  promptInput.setSelectionRange(0, 0);
  const origGet = doc.getElementById;
  doc.getElementById = k => origGet(k) || doc.createElement('button');
  app.elSummaryPeriodTabs = [];
  for (const prop of ['elDateLabel', 'elDatePicker', 'elBtnPrevDay', 'elBtnNextDay', 'elBtnGoToday', 'elFormulaInput', 'elBtnPreview', 'elBtnClosePreview', 'elBtnPrintConfirm', 'elBtnExportCsv', 'elBtnCloseBackup', 'elBtnDownloadBackup', 'elFileRestore', 'elBtnClearAllData']) {
    app[prop] = doc.createElement('input');
  }
  app.initSummaryToggle = () => {};
  app.initToolbarActionsToggle = () => {};
  app.initCellWindowFocus = () => {};
  app.initHighlightBrush = () => {};
  app.renderQuickChips = () => {};
  app.persistDevicePanelCookie = () => {};
  app.getSearchPeriod = () => '6months';
  app.bindEvents();
  const pasteListeners = docListeners.filter(l => l.type === 'paste').map(l => l.fn);
  for (const fn of pasteListeners) {
    fn({
      target: doc.body,
      clipboardData: { getData: t => t === 'text/plain' ? '103' : '' },
      preventDefault() {},
    });
  }
  assert.equal(pastedToSheet, 0, 'paste while search prompt is open must never mutate background sheet or history');
  assert.equal(promptInput.value, '103', 'paste on modal body routes text directly into #searchPromptInput');
  app.closeSearchPromptModal();
});

test('selected cell row background (.active-row) persists after clearing cell contents and after idle background renderTable refreshes', () => {
  const doc = {
    activeElement: null,
    visibilityState: 'visible',
    documentElement: null,
    hasFocus: () => true,
    querySelector: sel => {
      for (const tr of tbody.children) {
        if (sel === `tr[data-row-idx="${tr.dataset?.rowIdx}"]`) return tr;
        for (const td of tr.children) {
          if (sel === `.excel-cell[data-row="${td.dataset?.row}"][data-col="${td.dataset?.col}"]`) return td;
        }
      }
      return null;
    },
    querySelectorAll: sel => {
      const results = [];
      for (const tr of tbody.children) {
        if (sel.includes('.active-row') && tr.classList.contains('active-row')) results.push(tr);
        if (sel.includes('.row-selected') && tr.classList.contains('row-selected')) results.push(tr);
        for (const child of tr.children) {
          if (sel.includes('.cell-focused') && child.classList.contains('cell-focused')) results.push(child);
          if (sel.includes('.header-active') && child.classList.contains('header-active')) results.push(child);
          if (sel.includes('.range-selected') && child.classList.contains('range-selected')) results.push(child);
          if (sel.includes('.selected') && child.classList.contains('selected')) results.push(child);
          for (const grand of child.children || []) {
            if (sel.includes('.cell-fill-handle') && grand.classList?.contains('cell-fill-handle')) results.push(grand);
          }
        }
      }
      return results;
    },
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
    createDocumentFragment() {
      const frag = { children: [], appendChild(c) { this.children.push(c); return c; } };
      return frag;
    },
  };
  doc.documentElement = makeElement('html', doc);
  doc.body = makeElement('body', doc);
  doc.body.isConnected = true;
  doc.createElement = tag => {
    const el = makeElement(tag, doc);
    el.setAttribute = () => {};
    el.removeAttribute = () => {};
    el.scrollIntoView = () => {};
    el.blur = () => {
      if (doc.activeElement === el) doc.activeElement = doc.body;
      el.dispatchEvent({ type: 'blur' });
    };
    el.closest = sel => {
      let cur = el;
      while (cur) {
        if (sel === 'tr' && cur.tagName === 'TR') return cur;
        if (sel === '.excel-cell' && cur.classList?.contains('excel-cell')) return cur;
        cur = cur.parentElement;
      }
      return null;
    };
    const origQuerySelector = el.querySelector.bind(el);
    el.querySelector = sel => {
      if (sel === '.row-num') return el.children.find(c => c.classList?.contains('row-num')) || null;
      if (sel === '.gender-dropdown-btn') return el.children.find(c => c.classList?.contains('gender-dropdown-btn')) || null;
      if (sel === '.cell-gender-text') return el.children.find(c => c.classList?.contains('cell-gender-text')) || null;
      return origQuerySelector(sel);
    };
    return el;
  };

  const tbody = makeElement('tbody', doc);
  tbody.isConnected = true;
  Object.defineProperty(tbody, 'innerHTML', {
    get: () => '',
    set: () => { tbody.children = []; },
  });
  const origTbodyAppend = tbody.appendChild.bind(tbody);
  tbody.appendChild = node => {
    if (node.children && !node.tagName) {
      for (const tr of node.children) {
        origTbodyAppend(tr);
        for (const td of tr.children) td.isConnected = true;
      }
      return node;
    }
    return origTbodyAppend(node);
  };
  tbody.querySelector = sel => {
    for (const tr of tbody.children) {
      if (sel === `tr[data-row-idx="${tr.dataset?.rowIdx}"]`) return tr;
      for (const td of tr.children) {
        const m = sel.match(/\[data-row="(\d+)"\]\[data-col="(\w+)"\]( input)?/);
        if (m && String(td.dataset?.row) === m[1] && td.dataset?.col === m[2]) {
          return m[3] ? td.querySelector('input') : td;
        }
      }
    }
    return null;
  };
  tbody.querySelectorAll = () => [];

  const sheet = makeElement('div', doc);
  sheet.isConnected = true;

  const context = vm.createContext({
    window: { addEventListener() {}, removeEventListener() {}, getSelection: () => ({ removeAllRanges() {} }), innerWidth: 1200, innerHeight: 800 },
    document: doc,
    navigator: { platform: 'MacIntel' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    getComputedStyle: () => ({ display: 'none', font: '14px sans-serif', fontSize: '14px', paddingLeft: '6px', letterSpacing: 'normal', color: 'rgb(17, 17, 17)', textAlign: 'left' }),
    setTimeout: () => 0,
    clearTimeout() {},
    Date,
    Event: class Event { constructor(type, init = {}) { Object.assign(this, { type }, init); } },
  });
  vm.runInContext(source + '\nglobalThis.App = PTApp;', context);
  const app = Object.create(context.App.prototype);
  const rows = [
    { no: '1', gender: 'F', chartNo: '101', name: '김철수', part: '허리', prescription: '척추', extra: '', writer: 'S', memo: '초진', specialNote: '' },
    { no: '2', gender: 'M', chartNo: '102', name: '박영수', part: '무릎', prescription: '사지', extra: '', writer: 'J', memo: '재진', specialNote: '' },
  ];
  Object.assign(app, {
    currentDate: '2026-12-11',
    dataStore: { '2026-12-11': rows },
    cloudSearchHistory: {},
    elTableBody: tbody,
    elSheetContainer: sheet,
    elFormulaInput: { value: '' },
    elSearchInput: { value: '' },
    elCellAddress: { textContent: '' },
    elSelectedCellCoords: { textContent: '' },
    getCurrentRows: () => rows,
    usesNativeCellInput: () => true,
    getCellInputLanguage: () => 'kor',
    initMemoInput() {},
    hideContextMenu() {},
    restoreCurrentTableHeader() {},
    updateHistoryDestinationHighlight() {},
    ensureCurrentCellVisible() {},
    updateFontColorIndicator() {},
    updateBackgroundColorIndicator() {},
    updateUnderlineIndicator() {},
    loadSearchHistory: async () => false,
    saveDataStore() {},
    debounceSaveDataStore() {},
    recordManualDateDeletion() {},
    showSaveIndicator() {},
    applyCellFormatting() {},
    renderColoredText(el, r, k) { el.textContent = r[k] || ''; },
    syncMainColumnWidths() {},
  });

  app.renderTable();

  // 1. Select cell (row 0, 'memo') -> row 0 has .active-row, then clearSelection() -> row 0 MUST KEEP .active-row!
  const memoCell0 = tbody.querySelector('[data-row="0"][data-col="memo"]');
  app.selectCell(0, 'memo', memoCell0, false);
  assert.equal(tbody.children[0].classList.contains('active-row'), true, 'selecting cell paints its row light green (.active-row)');
  assert.equal(tbody.children[1].classList.contains('active-row'), false);

  app.clearSelection();
  assert.equal(rows[0].memo, '', 'cell content cleared');
  const rebuiltMemoCell0 = tbody.querySelector('[data-row="0"][data-col="memo"]');
  assert.equal(rebuiltMemoCell0.classList.contains('cell-focused'), true, 'cleared cell keeps selection border');
  assert.equal(tbody.children[0].classList.contains('active-row'), true,
    'after clearing cell contents, the selected cell row MUST keep .active-row instead of turning white');
  assert.equal(tbody.children[0].querySelector('.row-num').classList.contains('header-active'), true,
    'row number header also keeps .header-active');
  assert.equal(tbody.children[1].classList.contains('active-row'), false);

  // 2. Move selection to row 1 ('part') and sit idle while background cloud/formatting sync triggers renderTable()
  const partCell1 = tbody.querySelector('[data-row="1"][data-col="part"]');
  app.selectCell(1, 'part', partCell1, false);
  assert.equal(tbody.children[0].classList.contains('active-row'), false);
  assert.equal(tbody.children[1].classList.contains('active-row'), true);

  // Simulate background pullFromCloud / pushToCloud / acceptSharedColumnFormatting calling renderTable() while sitting idle
  app.renderTable();
  const rebuiltPartCell1 = tbody.querySelector('[data-row="1"][data-col="part"]');
  assert.equal(rebuiltPartCell1.classList.contains('cell-focused'), true);
  assert.equal(tbody.children[1].classList.contains('active-row'), true,
    'after background renderTable() while idle on a selected cell, its row MUST keep .active-row instead of turning white');
  assert.equal(tbody.children[0].classList.contains('active-row'), false);

  // 3. Also verify on gender cell when sitting idle across renderTable()
  const genderCell1 = tbody.querySelector('[data-row="1"][data-col="gender"]');
  app.selectCell(1, 'gender', genderCell1, false);
  app.renderTable();
  assert.equal(tbody.querySelector('[data-row="1"][data-col="gender"]').classList.contains('cell-focused'), true);
  assert.equal(tbody.children[1].classList.contains('active-row'), true,
    'gender cell row also retains .active-row across idle renderTable()');
});

test('Ctrl+F preserves every leading Korean consonant across modifier overlap, missing keyup, mixed software/native IME, and consecutive Ctrl+F -> name -> Enter -> Ctrl+F cycles', async () => {
  let now = 10_000;
  const origDateNow = Date.now;
  Date.now = () => now;
  try {
    const timers = [];
    const rafs = [];
    const docListeners = [];
    const doc = {
      activeElement: null,
      visibilityState: 'visible',
      documentElement: { classList: { contains: () => false } },
      body: { tagName: 'BODY', matches: () => false, closest: () => null, blur() {} },
      hasFocus: () => true,
      querySelector: () => null,
      querySelectorAll: sel => sel.includes('.modal-overlay')
        ? [promptModal, notFoundModal].filter(m => m.style.display === 'flex')
        : [],
      getElementById: id => {
        if (id === 'searchPromptModal') return promptModal;
        if (id === 'searchPromptInput') return promptInput;
        if (id === 'searchNotFoundModal') return notFoundModal;
        if (id === 'btnCloseSearchNotFound') return btnCloseNotFound;
        if (id === 'searchIncludeCurrentDate') return includeCheckbox;
        return null;
      },
      addEventListener(type, fn, cap) { docListeners.push({ type, fn, cap: Boolean(cap) }); },
      removeEventListener(type, fn, cap) {
        const idx = docListeners.findIndex(l => l.type === type && l.fn === fn && l.cap === Boolean(cap));
        if (idx >= 0) docListeners.splice(idx, 1);
      },
      createElement(tag) {
        const classSet = new Set();
        const el = {
          tagName: tag.toUpperCase(),
          dataset: {},
          style: {},
          value: '',
          disabled: false,
          readOnly: false,
          isConnected: true,
          children: [],
          selectionStart: 0,
          selectionEnd: 0,
          classList: {
            add(...ns) { ns.forEach(n => classSet.add(n)); },
            remove(...ns) { ns.forEach(n => classSet.delete(n)); },
            contains: n => classSet.has(n),
            toggle(n, f) {
              const on = f === undefined ? !classSet.has(n) : Boolean(f);
              if (on) classSet.add(n); else classSet.delete(n);
              return on;
            },
          },
          setAttribute(k, v) { this[k] = v; },
          removeAttribute(k) { delete this[k]; },
          appendChild(c) { this.children.push(c); c.parentElement = this; return c; },
          append(...cs) { cs.forEach(c => this.appendChild(c)); },
          querySelector: () => null,
          querySelectorAll: () => [],
          addEventListener() {},
          removeEventListener() {},
          matches(sel) {
            if (sel.includes('.cell-input-element')) {
              if (!classSet.has('cell-input-element')) return false;
              if (sel.includes(':not(.is-armed)') && classSet.has('is-armed')) return false;
              return true;
            }
            return sel.split(',').some(part => part.trim().toUpperCase() === this.tagName);
          },
          closest(sel) {
            let cur = this;
            while (cur) {
              if (sel.includes('.modal-overlay') && (cur === promptModal || cur === notFoundModal)) return cur;
              if (sel.includes('.excel-cell') && cur.classList?.contains?.('excel-cell')) return cur;
              cur = cur.parentElement;
            }
            return null;
          },
          focus() { if (!this.disabled) doc.activeElement = this; },
          blur() { if (doc.activeElement === this) doc.activeElement = doc.body; },
          select() { this.selectionStart = 0; this.selectionEnd = String(this.value || '').length; },
          setSelectionRange(s, e) { this.selectionStart = s; this.selectionEnd = e; },
          scrollIntoView() {},
          remove() { this.isConnected = false; },
        };
        return el;
      },
    };

    const context = vm.createContext({
      console,
      Date,
      window: { innerWidth: 1200, innerHeight: 800, addEventListener() {}, getComputedStyle: () => ({ display: 'none' }) },
      document: doc,
      navigator: { platform: 'Win32', userAgent: 'Windows NT 10.0' },
      localStorage: { getItem: () => null, setItem() {} },
      requestAnimationFrame: fn => { rafs.push(fn); return rafs.length; },
      setTimeout: fn => { timers.push(fn); return timers.length; },
      clearTimeout() {},
    });
    vm.runInContext(`${source}\nglobalThis.PTApp = PTApp;`, context);
    const app = Object.create(context.PTApp.prototype);

    const sheet = doc.createElement('div');
    sheet.id = 'sheetContainer';
    const formulaInput = doc.createElement('input');
    formulaInput.id = 'formulaInput';
    const searchInput = doc.createElement('input');
    const btnClearSearch = doc.createElement('button');

    const promptModal = doc.createElement('div');
    promptModal.style.display = 'none';
    const promptInput = doc.createElement('input');
    const includeCheckbox = doc.createElement('input');
    const btnSubmit = doc.createElement('button');
    const btnClosePrompt = doc.createElement('button');
    promptModal.contains = el => [promptModal, promptInput, includeCheckbox, btnSubmit, btnClosePrompt].includes(el);

    const notFoundModal = doc.createElement('div');
    notFoundModal.style.display = 'none';
    const btnCloseNotFound = doc.createElement('button');
    notFoundModal.contains = el => [notFoundModal, btnCloseNotFound].includes(el);

    const cellNo = doc.createElement('td');
    cellNo.classList.add('excel-cell');
    cellNo.dataset = { row: '0', col: 'no', colIdx: '0', colLetter: 'A', excelRow: '3' };
    const armedInput = doc.createElement('input');
    armedInput.classList.add('cell-input-element', 'is-armed');
    cellNo.appendChild(armedInput);
    cellNo.querySelector = sel => sel.includes('input') ? armedInput : null;

    const crossCell = doc.createElement('td');
    crossCell.classList.add('excel-cell', 'cross-date-cell');
    crossCell.dataset = { crossIdx: '0', crossCol: 'specialNote', crossColIdx: '9' };
    const crossTr = doc.createElement('tr');
    crossTr.classList.add('excel-row', 'cross-date-row');
    crossTr.dataset = { crossIdx: '0' };
    crossTr.appendChild(crossCell);

    const tbody = {
      querySelector: sel => {
        if (sel.includes('data-row="0"') && sel.includes('data-col="no"')) {
          return sel.endsWith('input') ? armedInput : cellNo;
        }
        if (sel.includes('data-cross-idx="0"')) return sel.includes('.cross-date-row') ? crossTr : crossCell;
        return null;
      },
      querySelectorAll: sel => {
        if (sel.includes('.cross-date-cell')) return [crossCell];
        if (sel.includes('.cross-date-row')) return [crossTr];
        return [];
      },
    };

    const todayRows = [{ no: '1', gender: '', chartNo: '', name: '', part: '', prescription: '', extra: '', writer: '', memo: '', specialNote: '' }];
    const historyStore = {
      '2026-11-20': [
        { gender: 'M', chartNo: '101', name: '김철수', part: '허리', prescription: '기본' },
        { gender: 'F', chartNo: '102', name: '박영희', part: '목', prescription: '기본' },
        { gender: 'M', chartNo: '103', name: '류현진', part: '어깨', prescription: '기본' },
        { gender: 'F', chartNo: '104', name: '최수진', part: '무릎', prescription: '기본' },
      ],
      '2026-12-16': todayRows,
    };

    Object.assign(app, {
      currentDate: '2026-12-16',
      dataStore: historyStore,
      activeCell: { rowIdx: 0, colKey: 'no' },
      selectedRowIdx: 0,
      selectedColKey: 'no',
      includeCurrentDateSearch: false,
      elSheetContainer: sheet,
      elTableBody: tbody,
      elFormulaInput: formulaInput,
      elSearchInput: searchInput,
      elBtnClearSearch: btnClearSearch,
      elCellAddress: { textContent: '' },
      elSelectedCellCoords: { textContent: '' },
      elSearchPromptModal: promptModal,
      elSearchPromptInput: promptInput,
      elBtnSearchPromptSubmit: btnSubmit,
      elBtnCloseSearchPrompt: btnClosePrompt,
      elSearchNotFoundModal: notFoundModal,
      elBtnCloseSearchNotFound: btnCloseNotFound,
      getCurrentRows: () => todayRows,
      getSearchDataStore: () => historyStore,
      getSearchCutoffDate: () => null,
      getSearchPromptSuggestions: () => [],
      loadSearchHistory: async () => false,
      clearHeaderSelections() {},
      restoreCurrentTableHeader() {},
      syncMainColumnWidths() {},
      ensureCurrentCellVisible() {},
      highlightCell() {},
      startHistoryNoteEdit() {},
      showSaveIndicator() {},
      renderCrossDateSection({ selectLatestHistory } = {}) {
        app.crossDateResults = [...(app.allCrossDateMatchedRows || [])];
        if (selectLatestHistory && app.crossDateResults.length) {
          app.selectCrossDateRow(app.crossDateResults.length - 1);
        }
      },
    });

    const mkKey = (key, opts = {}) => ({
      type: 'keydown',
      key,
      code: /^[a-zA-Z]$/.test(key) ? 'Key' + key.toUpperCase() : (opts.code || key),
      keyCode: opts.keyCode ?? 0,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      repeat: false,
      isComposing: false,
      defaultPrevented: false,
      target: opts.target || doc.activeElement || sheet,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
      stopImmediatePropagation() {},
      ...opts,
    });

    // 1. All leading Korean initial consonants survive opening Ctrl/Cmd overlap AND modifier repeat
    const consonantCases = [
      ['r', 'KeyR', 'ㄱ', 'la', '김'],
      ['q', 'KeyQ', 'ㅂ', 'kr', '박'],
      ['d', 'KeyD', 'ㅇ', 'l', '이'],
      ['w', 'KeyW', 'ㅈ', 'jd', '정'],
      ['t', 'KeyT', 'ㅅ', 'ls', '신'],
      ['g', 'KeyG', 'ㅎ', 'ks', '한'],
      ['s', 'KeyS', 'ㄴ', 'ka', '남'],
      ['e', 'KeyE', 'ㄷ', 'h', '도'],
      ['a', 'KeyA', 'ㅁ', 'ns', '문'],
      ['c', 'KeyC', 'ㅊ', 'hl', '최'],
      ['z', 'KeyZ', 'ㅋ', 'h', '코'],
      ['x', 'KeyX', 'ㅌ', 'o', '태'],
    ];
    for (const modifier of ['ctrlKey', 'metaKey']) {
      for (const [latin, code, jamo, rest, expected] of consonantCases) {
        // Variant A: Latin key event while modifier is still held, preceded by modifier repeat
        app.handleGlobalKeyDown(mkKey('f', { code: 'KeyF', [modifier]: true, target: sheet }));
        assert.equal(promptModal.style.display, 'flex');
        app.releaseHistorySearchKey({ key: 'f', code: 'KeyF', [modifier]: true });
        // Modifier repeat must NOT wipe searchPromptModifierHeld
        app.handleSearchPromptKeyDown(mkKey(modifier === 'ctrlKey' ? 'Control' : 'Meta', {
          code: modifier === 'ctrlKey' ? 'ControlLeft' : 'MetaLeft',
          [modifier]: true,
          repeat: true,
          target: promptInput,
        }));
        app.handleSearchPromptKeyDown(mkKey(latin, { code, [modifier]: true, target: promptInput }));
        assert.equal(promptInput.value, jamo, `leading ${jamo} (${code}) must not drop on ${modifier} overlap`);
        app.releaseHistorySearchKey({ key: modifier === 'ctrlKey' ? 'Control' : 'Meta' });
        for (const ch of rest) app.handleSearchPromptKeyDown(mkKey(ch, { target: promptInput }));
        assert.equal(promptInput.value, expected);
        app.closeSearchPromptModal();

        // Variant B: Windows IME Process/229 on initial consonant overlapping modifier, followed by native IME vowel/final
        app.handleGlobalKeyDown(mkKey('f', { code: 'KeyF', [modifier]: true, target: sheet }));
        app.handleSearchPromptKeyDown(mkKey('Process', { code, keyCode: 229, [modifier]: true, target: promptInput }));
        assert.equal(promptInput.value, jamo, `Windows Process/229 leading ${jamo} must not drop on ${modifier} overlap`);
        app.releaseHistorySearchKey({ key: modifier === 'ctrlKey' ? 'Control' : 'Meta' });
        const vowelPart = app.convertEngToHangul(rest);
        app.handleSearchPromptCompositionStart({ type: 'compositionstart', data: '' });
        promptInput.value = jamo + vowelPart;
        app.handleSearchPromptInput({ type: 'input', inputType: 'insertCompositionText', data: vowelPart, isComposing: true });
        // Even before compositionend, autocomplete items must assemble mixed jamo + vowel cleanly
        assert.equal(app.getSearchPromptAutocompleteItems(promptInput.value)[0]?.value, expected);
        app.handleSearchPromptInput({ type: 'compositionend', data: vowelPart });
        assert.equal(promptInput.value, expected, `mixed software ${jamo} + native IME ${vowelPart} must assemble to ${expected}`);
        app.closeSearchPromptModal();
      }

      // Ctrl/Cmd+V paste on empty prompt must NOT be hijacked as Korean 'ㅍ'
      app.handleGlobalKeyDown(mkKey('f', { code: 'KeyF', [modifier]: true, target: sheet }));
      const pasteKey = mkKey('v', { code: 'KeyV', [modifier]: true, target: promptInput });
      app.handleSearchPromptKeyDown(pasteKey);
      assert.equal(pasteKey.defaultPrevented, false, 'Ctrl/Cmd+V paste must remain native paste');
      assert.equal(promptInput.value, '');
      app.closeSearchPromptModal();
    }

    // 2. Immediate native Korean IME input right after Cmd+F (even when macOS swallowed KeyF keyup and Meta keyup has not arrived yet)
    app.handleGlobalKeyDown(mkKey('f', { code: 'KeyF', metaKey: true, target: sheet }));
    assert.equal(promptInput.dataset.navigationInputGuard, 'true');
    app.handleSearchPromptCompositionStart({ type: 'compositionstart', data: '' });
    promptInput.value = 'ㄱ';
    app.handleSearchPromptBeforeInput({ type: 'beforeinput', inputType: 'insertCompositionText', data: 'ㄱ', isComposing: true });
    app.handleSearchPromptInput({ type: 'input', inputType: 'insertCompositionText', data: 'ㄱ', isComposing: true });
    assert.equal(promptInput.value, 'ㄱ', 'fresh native Korean initial consonant must never be wiped when no cell was composing');
    promptInput.value = '김';
    app.handleSearchPromptInput({ type: 'compositionend', data: '김' });
    assert.equal(promptInput.value, '김');
    app.closeSearchPromptModal();

    // Typing initial 'ㄹ' ('류') 100ms after Cmd+F when macOS dropped KeyF keyup works without dropping 'ㄹ'
    app.handleGlobalKeyDown(mkKey('f', { code: 'KeyF', metaKey: true, target: sheet }));
    now += 100;
    app.handleSearchPromptKeyDown(mkKey('f', { code: 'KeyF', keyCode: 70, target: promptInput }));
    app.handleSearchPromptKeyDown(mkKey('b', { code: 'KeyB', target: promptInput }));
    assert.equal(promptInput.value, '류', 'initial ㄹ in 류 must not be swallowed when typing after Cmd+F');
    app.closeSearchPromptModal();

    // 3. Consecutive Ctrl+F cycles: Ctrl+F -> Korean name -> IME Enter -> consecutive Ctrl+F (found, background refresh, not found, pending, and drifted focus)
    // Cycle 3A: Round 1 finds '김철수' via IME Enter -> sets crossDateSelection & formulaInput.readOnly = true -> consecutive Ctrl+F
    app.handleGlobalKeyDown(mkKey('f', { code: 'KeyF', ctrlKey: true, target: sheet }));
    app.releaseHistorySearchKey({ key: 'Control', code: 'ControlLeft' });
    promptInput.value = '김철수';
    promptInput.dataset.nativeComposing = 'true';
    timers.length = 0;
    app.handleSearchPromptKeyDown(mkKey('Process', { code: 'Enter', keyCode: 229, isComposing: true, target: promptInput }));
    while (timers.length) timers.shift()();
    assert.equal(promptModal.style.display, 'none');
    assert.equal(searchInput.value, '김철수');
    assert.ok(app.crossDateSelection, 'first search selects matching history row');
    assert.equal(formulaInput.readOnly, true);

    // Consecutive Ctrl+F right after Enter!
    now += 40;
    const secondOpen = mkKey('f', { code: 'KeyF', ctrlKey: true, target: sheet });
    app.handleSearchModalGlobalKeyDown(secondOpen) || app.handleGlobalKeyDown(secondOpen);
    assert.equal(promptModal.style.display, 'flex', 'consecutive Ctrl+F opens search prompt modal');
    assert.equal(doc.activeElement, promptInput, 'consecutive Ctrl+F focuses searchPromptInput');
    assert.equal(promptInput.value, '', 'consecutive Ctrl+F from history row starts empty for next patient');

    // Background searchAllDates / selectCrossDateCell completing while 2nd search prompt is open MUST NOT steal focus!
    app.searchAllDates('김철수', undefined, { preserveCurrentSelection: true });
    assert.equal(doc.activeElement, promptInput, 'background searchAllDates refresh must never steal focus from open search prompt');

    // Even if focus transiently drifted to readOnly formulaInput or armed cell input, first Korean key (Windows Process/229 or macOS Hangul) routes cleanly into searchPromptInput!
    doc.activeElement = formulaInput;
    const driftedKey = mkKey('Process', { code: 'KeyQ', keyCode: 229, target: formulaInput });
    assert.equal(app.handleSearchModalGlobalKeyDown(driftedKey), true);
    assert.equal(doc.activeElement, promptInput);
    assert.equal(promptInput.value, 'ㅂ', 'first Korean consonant typed while focus was on readOnly formulaInput is recovered into promptInput');
    app.releaseHistorySearchKey({ key: 'Control', code: 'ControlLeft' });
    for (const ch of 'krdudgml') app.handleSearchPromptKeyDown(mkKey(ch, { target: promptInput }));
    assert.equal(promptInput.value, '박영희');

    // Submit Round 2 ('박영희') via IME Enter, then Round 3 searches a non-existent name ('없는환자') -> consecutive Ctrl+F directly on #searchNotFoundModal!
    timers.length = 0;
    app.handleSearchPromptKeyDown(mkKey('Process', { code: 'Enter', keyCode: 229, isComposing: true, target: promptInput }));
    while (timers.length) timers.shift()();
    assert.equal(promptModal.style.display, 'none');
    assert.equal(searchInput.value, '박영희');

    now += 30;
    const thirdOpen = mkKey('f', { code: 'KeyF', ctrlKey: true, target: sheet });
    app.handleSearchModalGlobalKeyDown(thirdOpen) || app.handleGlobalKeyDown(thirdOpen);
    app.releaseHistorySearchKey({ key: 'Control', code: 'ControlLeft' });
    promptInput.value = '없는환자';
    await app.submitSearchPrompt();
    assert.equal(notFoundModal.style.display, 'flex');

    // Consecutive Ctrl+F while #searchNotFoundModal is open, immediately followed by overlapping Ctrl + 'ㅊ' ('최수진')
    now += 30;
    const fourthOpen = mkKey('f', { code: 'KeyF', ctrlKey: true, target: btnCloseNotFound });
    assert.equal(app.handleSearchModalGlobalKeyDown(fourthOpen), true);
    assert.equal(notFoundModal.style.display, 'none');
    assert.equal(promptModal.style.display, 'flex');
    assert.equal(doc.activeElement, promptInput);
    assert.equal(app.searchPromptModifierHeld, true, 'Ctrl+F from searchNotFoundModal preserves searchPromptModifierHeld');
    app.handleSearchPromptKeyDown(mkKey('c', { code: 'KeyC', ctrlKey: true, target: promptInput }));
    app.releaseHistorySearchKey({ key: 'Control', code: 'ControlLeft' });
    for (const ch of 'hltnwls') app.handleSearchPromptKeyDown(mkKey(ch, { target: promptInput }));
    assert.equal(promptInput.value, '최수진');

    // Cycle 3B: Consecutive Ctrl+F while IME Enter timer (searchPromptEnterPending) is still queued cancels pending Enter and accepts new input
    timers.length = 0;
    app.handleSearchPromptKeyDown(mkKey('Process', { code: 'Enter', keyCode: 229, isComposing: true, target: promptInput }));
    assert.equal(app.searchPromptEnterPending, true);
    now += 20;
    const fifthOpen = mkKey('f', { code: 'KeyF', ctrlKey: true, target: promptInput });
    assert.equal(app.handleSearchModalGlobalKeyDown(fifthOpen), true);
    assert.equal(app.searchPromptEnterPending, false, 'consecutive Ctrl+F cancels pending IME Enter timer');
    while (timers.length) timers.shift()();
    assert.equal(promptModal.style.display, 'flex', 'cancelled Enter timer must not close reopened prompt');
    promptInput.value = '';
    app.handleSearchPromptKeyDown(mkKey('r', { code: 'KeyR', ctrlKey: true, target: promptInput }));
    app.releaseHistorySearchKey({ key: 'Control', code: 'ControlLeft' });
    for (const ch of 'lacjftn') app.handleSearchPromptKeyDown(mkKey(ch, { target: promptInput }));
    assert.equal(promptInput.value, '김철수');
  } finally {
    Date.now = origDateNow;
  }
});

test('opening and closing search dialog (Escape, close button, transparent backdrop click on cell, or search-not-found) never bricks cell clicking, typing, or arrow navigation', () => {
  let now = 50_000;
  const origDateNow = Date.now;
  Date.now = () => now;
  try {
    let hitTarget = null;
    const docListeners = [];
    const timers = [];
    const doc = {
      activeElement: null,
      visibilityState: 'visible',
      documentElement: { classList: { contains: () => false } },
      body: null,
      hasFocus: () => true,
      elementFromPoint: () => hitTarget,
      querySelector: sel => {
        if (sel === '.excel-app') return appShell;
        for (const tr of tbody.children) {
          if (sel === `tr[data-row-idx="${tr.dataset?.rowIdx}"]`) return tr;
          for (const td of tr.children) {
            if (sel === `.excel-cell[data-row="${td.dataset?.row}"][data-col="${td.dataset?.col}"]`) return td;
            if (sel === `.excel-cell[data-row="${td.dataset?.row}"][data-col-idx="${td.dataset?.colIdx}"]`) return td;
          }
        }
        return null;
      },
      querySelectorAll: sel => {
        if (sel.includes('.modal-overlay')) {
          return [promptModal, notFoundModal, fcModal].filter(m => m.style.display === 'flex');
        }
        if (sel.includes('.excel-ribbon')) return [workspaceSection];
        const out = [];
        for (const tr of tbody.children) {
          if (sel.includes('.active-row') && tr.classList.contains('active-row')) out.push(tr);
          for (const ch of tr.children) {
            if (sel.includes('.cell-focused') && ch.classList.contains('cell-focused')) out.push(ch);
            if (sel.includes('.header-active') && ch.classList.contains('header-active')) out.push(ch);
            if (sel.includes('.range-selected') && ch.classList.contains('range-selected')) out.push(ch);
            if (sel.includes('.cell-fill-handle')) {
              for (const sub of ch.children) if (sub.classList?.contains?.('cell-fill-handle')) out.push(sub);
            }
          }
        }
        return out;
      },
      getElementById: id => {
        if (id === 'searchPromptModal') return promptModal;
        if (id === 'searchPromptInput') return promptInput;
        if (id === 'searchNotFoundModal') return notFoundModal;
        if (id === 'btnCloseSearchNotFound') return btnCloseNotFound;
        if (id === 'forcedCorrectionModal') return fcModal;
        if (id === 'searchIncludeCurrentDate') return includeCheckbox;
        if (id === 'btnFontSize') return makeElement('button', doc);
        return null;
      },
      addEventListener(type, fn, cap) { docListeners.push({ type, fn, cap: Boolean(cap) }); },
      removeEventListener(type, fn, cap) {
        const idx = docListeners.findIndex(l => l.type === type && l.fn === fn && l.cap === Boolean(cap));
        if (idx >= 0) docListeners.splice(idx, 1);
      },
      createElement: tag => {
        const el = makeElement(tag, doc);
        el.setAttribute ||= (k, v) => { el[k] = v; };
        el.removeAttribute ||= k => { delete el[k]; };
        el.hasAttribute ||= k => k in el;
        el.closest = sel => {
          let cur = el;
          while (cur) {
            if (sel === 'tr' && cur.tagName === 'TR') return cur;
            if (sel.includes('td.cross-date-cell') && cur.tagName === 'TD' && cur.classList?.contains?.('cross-date-cell')) return cur;
            if (sel.includes('td.excel-cell') && cur.tagName === 'TD' && cur.classList?.contains?.('excel-cell')) return cur;
            if (sel.includes('.excel-cell') && cur.classList?.contains?.('excel-cell')) return cur;
            if (sel.includes('#forcedCorrectionModal') && cur === fcModal) return cur;
            if (sel.includes('.modal-overlay') && [promptModal, notFoundModal, fcModal].includes(cur)) return cur;
            if (sel.split(',').some(part => part.trim().toUpperCase() === cur.tagName)) return cur;
            cur = cur.parentElement;
          }
          return null;
        };
        return el;
      },
      createDocumentFragment: () => makeElement('fragment', doc),
    };
    doc.body = makeElement('body', doc);

    const context = vm.createContext({
      console,
      Date,
      Event: class { constructor(type, opts = {}) { Object.assign(this, { type }, opts); } },
      KeyboardEvent: class { constructor(type, opts = {}) { Object.assign(this, { type }, opts); } },
      window: {
        innerWidth: 1200,
        innerHeight: 800,
        addEventListener() {},
        getComputedStyle: () => ({ display: 'none', paddingLeft: '0', paddingRight: '0', textAlign: 'left', font: '14px sans-serif', fontSize: '14px' }),
        getSelection: () => ({ removeAllRanges() {} }),
      },
      document: doc,
      navigator: { platform: 'Win32', userAgent: 'Windows NT 10.0' },
      localStorage: { getItem: () => null, setItem() {} },
      setTimeout: fn => { timers.push(fn); return timers.length; },
      clearTimeout() {},
    });
    vm.runInContext(`${source}\nglobalThis.PTApp = PTApp;`, context);
    const app = Object.create(context.PTApp.prototype);

    const appShell = makeElement('div', doc);
    appShell.inert = true;
    const workspaceSection = makeElement('div', doc);
    workspaceSection.inert = true;
    const sheet = makeElement('div', doc);
    sheet.isConnected = true;
    const tbody = makeElement('tbody', doc);
    tbody.isConnected = true;
    const origAppendChild = tbody.appendChild.bind(tbody);
    tbody.appendChild = child => {
      if (child?.tagName === 'FRAGMENT') {
        for (const row of [...child.children]) origAppendChild(row);
        return child;
      }
      return origAppendChild(child);
    };
    Object.defineProperty(tbody, 'innerHTML', {
      set(v) { if (v === '') tbody.children.length = 0; },
      get() { return ''; },
    });
    sheet.appendChild(tbody);

    tbody.querySelector = sel => {
      const m = sel.match(/\[data-row="(\d+)"\]\[data-col="(\w+)"\](?:\s+input)?/);
      if (m) {
        for (const tr of tbody.children) {
          for (const td of tr.children) {
            if (String(td.dataset?.row) === m[1] && td.dataset?.col === m[2]) {
              if (sel.endsWith('input')) return td.children.find(c => c.tagName === 'INPUT') || null;
              return td;
            }
          }
        }
      }
      const trMatch = sel.match(/tr\[data-row-idx="(\d+)"\]/);
      if (trMatch) return tbody.children.find(tr => String(tr.dataset?.rowIdx) === trMatch[1]) || null;
      return null;
    };
    tbody.querySelectorAll = sel => {
      if (sel.includes('.excel-row')) return [...tbody.children];
      return [];
    };

    const promptModal = makeElement('div', doc);
    promptModal.id = 'searchPromptModal';
    promptModal.isConnected = true;
    promptModal.style.display = 'none';
    const promptCard = makeElement('div', doc);
    const promptHeader = makeElement('div', doc);
    let releasedPointerId = null;
    promptHeader.setPointerCapture = () => {};
    promptHeader.releasePointerCapture = id => { releasedPointerId = id; };
    promptHeader.closest = () => null;
    promptCard.querySelector = sel => sel === '.modal-header' ? promptHeader : null;
    promptCard.getBoundingClientRect = () => ({ left: 300, top: 200, width: 250, height: 110 });
    promptModal.querySelector = sel => sel === '.search-prompt-card' ? promptCard : null;

    const promptInput = makeElement('input', doc);
    promptInput.isConnected = true;
    const includeCheckbox = makeElement('input', doc);
    const btnSubmit = makeElement('button', doc);
    const btnClosePrompt = makeElement('button', doc);
    promptModal.contains = el => [promptModal, promptCard, promptHeader, promptInput, includeCheckbox, btnSubmit, btnClosePrompt].includes(el);

    const notFoundModal = makeElement('div', doc);
    notFoundModal.id = 'searchNotFoundModal';
    notFoundModal.isConnected = true;
    notFoundModal.style.display = 'none';
    const btnCloseNotFound = makeElement('button', doc);
    btnCloseNotFound.isConnected = true;
    notFoundModal.contains = el => [notFoundModal, btnCloseNotFound].includes(el);

    const fcModal = makeElement('div', doc);
    fcModal.id = 'forcedCorrectionModal';
    fcModal.style.display = 'none';
    const fcInput = makeElement('input', doc);
    fcInput.closest = sel => sel.includes('#forcedCorrectionModal') ? fcModal : null;

    const rows = [
      { no: '1', gender: 'M', chartNo: '101', name: '김환자', part: '허리', prescription: '기본', extra: '', writer: 'A', memo: '', specialNote: '' },
      { no: '2', gender: '', chartNo: '', name: '', part: '', prescription: '', extra: '', writer: '', memo: '', specialNote: '' },
    ];

    let deferredPullCount = 0;
    Object.assign(app, {
      currentDate: '2026-12-17',
      dataStore: { '2026-12-17': rows },
      pendingSyncDates: new Set(),
      activeCell: { rowIdx: 0, colKey: 'no' },
      selectedRowIdx: 0,
      selectedColKey: 'no',
      elSheetContainer: sheet,
      elTableBody: tbody,
      elFormulaInput: makeElement('input', doc),
      elSearchInput: makeElement('input', doc),
      elBtnClearSearch: makeElement('button', doc),
      elCellAddress: { textContent: '' },
      elSelectedCellCoords: { textContent: '' },
      elSearchPromptModal: promptModal,
      elSearchPromptInput: promptInput,
      elBtnSearchPromptSubmit: btnSubmit,
      elBtnCloseSearchPrompt: btnClosePrompt,
      elSearchNotFoundModal: notFoundModal,
      elBtnCloseSearchNotFound: btnCloseNotFound,
      elSummaryPeriodTabs: [],
      getCurrentRows: () => rows,
      getNewPatientRowFlags: rs => rs.map(() => false),
      usesNativeCellInput: () => true,
      getCellInputLanguage: () => 'kor',
      initMemoInput() {},
      hideContextMenu() {},
      restoreCurrentTableHeader() {},
      updateHistoryDestinationHighlight() {},
      ensureCurrentCellVisible() {},
      updateFontColorIndicator() {},
      updateBackgroundColorIndicator() {},
      updateTextHighlightIndicator() {},
      updateUnderlineIndicator() {},
      updateAlignmentIndicator() {},
      getFormattingStatus: () => ({ value: '14', label: '14' }),
      loadSearchHistory: async () => false,
      pullFromCloud: async () => { deferredPullCount++; },
      saveDataStore() {},
      debounceSaveDataStore() {},
      applyCellFormatting() {},
      renderColoredText(el, r, k) {
        for (const c of [...el.children]) {
          if (c.tagName !== 'INPUT' && !c.classList?.contains?.('cell-fill-handle')) {
            el.children.splice(el.children.indexOf(c), 1);
          }
        }
        el.textContent = r[k] || '';
      },
      refreshNewPatientRows() {},
      syncMainColumnWidths() {},
      initSummaryToggle() {},
      initToolbarActionsToggle() {},
      initCellWindowFocus() {},
      initHighlightBrush() {},
      renderQuickChips() {},
      persistDevicePanelCookie() {},
      getSearchPeriod: () => '6months',
    });
    for (const prop of ['elDateLabel', 'elDatePicker', 'elBtnPrevDay', 'elBtnNextDay', 'elBtnGoToday', 'elBtnPreview', 'elBtnClosePreview', 'elBtnPrintConfirm', 'elBtnExportCsv', 'elBtnCloseBackup', 'elBtnDownloadBackup', 'elFileRestore', 'elBtnClearAllData']) {
      app[prop] = makeElement('button', doc);
    }
    const origGetById = doc.getElementById;
    doc.getElementById = id => origGetById(id) || makeElement('button', doc);

    app.bindEvents();
    app.renderTable();

    const getCell = (r, col) => {
      const cell = tbody.querySelector(`[data-row="${r}"][data-col="${col}"]`);
      cell.isConnected = true;
      for (const ch of cell.children) ch.isConnected = true;
      cell.querySelector = sel => {
        if (sel.includes('input')) {
          const inp = cell.children.find(c => c.tagName === 'INPUT' && (!sel.includes(':not([data-committed="true"])') || c.dataset?.committed !== 'true'));
          if (inp) inp.isConnected = true;
          return inp || null;
        }
        if (sel.includes('.gender-dropdown-btn')) return cell.children.find(c => c.classList?.contains?.('gender-dropdown-btn')) || null;
        return null;
      };
      cell.querySelectorAll = sel => {
        if (sel.includes('input[data-committed="true"]')) {
          return cell.children.filter(c => c.tagName === 'INPUT' && c.dataset?.committed === 'true');
        }
        return [];
      };
      cell.closest = s => s === 'tr' ? tbody.children[r] : (s.includes('.excel-cell') ? cell : null);
      return cell;
    };

    const fireDoc = (type, event) => {
      for (const l of [...docListeners]) {
        if (l.type === type && l.cap) l.fn(event);
      }
      for (const l of [...docListeners]) {
        if (l.type === type && !l.cap) l.fn(event);
      }
    };

    // 1. Clicking directly on a cell while transparent #searchPromptModal is open closes the modal AND selects/focuses that clicked cell immediately
    const noCell0 = getCell(0, 'no');
    const partCell1 = getCell(1, 'part');
    app.selectCell(0, 'no', noCell0, false);
    app.openSearchPromptModal(0, '');
    assert.equal(promptModal.style.display, 'flex');

    // Start dragging header then close via transparent backdrop click over partCell1 -> releases pointer capture, clears inert, selects partCell1
    promptHeader.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 7, clientX: 320, clientY: 210, target: promptHeader, preventDefault() {} });
    app.cloudPullDeferred = true;
    app.guardNextCellInput = true;
    hitTarget = partCell1;
    let backdropDefaultPrevented = false;
    const downOnBackdrop = {
      type: 'mousedown',
      button: 0,
      clientX: 450,
      clientY: 360,
      target: promptModal,
      preventDefault() { backdropDefaultPrevented = true; },
    };
    fireDoc('mousedown', downOnBackdrop);
    promptModal.dispatchEvent(downOnBackdrop);
    assert.equal(backdropDefaultPrevented, true, 'backdrop mousedown over a cell prevents default blur so cell input retains focus');
    assert.equal(promptModal.style.display, 'none', 'transparent search prompt closes immediately when clicking a cell');
    assert.equal(releasedPointerId, 7, 'closing search prompt releases active header pointer capture');
    assert.equal(appShell.inert, false);
    assert.equal(workspaceSection.inert, false);
    assert.deepEqual({ ...app.activeCell }, { rowIdx: 1, colKey: 'part' }, 'clicked cell under transparent backdrop becomes activeCell immediately');
    const partInput1 = getCell(1, 'part').querySelector('input');
    assert.ok(partInput1, 'clicked cell has a ready input editor');
    assert.equal(doc.activeElement, partInput1, 'clicked cell editor owns focus immediately for typing');
    assert.equal(partInput1.dataset.navigationInputGuard, undefined, 'mousedown clears stale guardNextCellInput so first character is never swallowed');

    // 2. Active mouse press (mousedown -> mouseup) marks isCellInteractionActive() true so deferred cloud pull cannot wipe tbody mid-click
    const memoCell0 = getCell(0, 'memo');
    fireDoc('mousedown', { type: 'mousedown', button: 0, target: memoCell0, preventDefault() {} });
    memoCell0.dispatchEvent({ type: 'mousedown', button: 0, target: memoCell0, preventDefault() {} });
    assert.equal(app.isSelectingRange, true);
    assert.equal(app.isCellInteractionActive(), true, 'mid-click range selection defers background table rebuilds');
    fireDoc('mouseup', { type: 'mouseup', button: 0, target: memoCell0 });
    memoCell0.dispatchEvent({ type: 'click', button: 0, target: memoCell0 });
    assert.equal(app.isSelectingRange, false);
    assert.deepEqual({ ...app.activeCell }, { rowIdx: 0, colKey: 'memo' });

    // 3. Closing #searchNotFoundModal activates unarmed editor on next empty name cell; clicking that cell keeps editor live & visible (never turns it into invisible .is-armed zombie)
    app.showSearchNotFoundModal('일치하는 환자 내역이 없습니다.', { query: '없는이름', targetRowIdx: 0 });
    assert.equal(notFoundModal.style.display, 'flex');
    getCell(1, 'name');
    app.closeSearchNotFoundModal();
    assert.equal(notFoundModal.style.display, 'none');
    assert.equal(app.isSearchDialogOpen(), false);
    const nameCell1 = getCell(1, 'name');
    const liveNameEditor = nameCell1.querySelector('input');
    assert.ok(liveNameEditor);
    assert.equal(liveNameEditor.classList.contains('is-armed'), false, 'closeSearchNotFoundModal activates live unarmed name editor');
    assert.equal(doc.activeElement, liveNameEditor);

    // Clicking padding of nameCell1 while liveNameEditor is focused must NOT slap .is-armed onto liveNameEditor!
    nameCell1.dispatchEvent({ type: 'mousedown', button: 0, target: nameCell1, preventDefault() {} });
    fireDoc('mouseup', { type: 'mouseup', button: 0, target: nameCell1 });
    nameCell1.dispatchEvent({ type: 'click', button: 0, target: nameCell1 });
    assert.equal(liveNameEditor.classList.contains('is-armed'), false, 'clicking cell with focused live editor must never hide it as .is-armed');
    assert.equal(doc.activeElement, liveNameEditor);

    // 4. Stale unfocused unarmed editor inside a cell (or hidden #forcedCorrectionModal element) never blocks clicking that cell to select & edit it
    liveNameEditor.value = '새환자';
    doc.activeElement = fcInput; // hidden #forcedCorrectionModal input erroneously holding activeElement
    app.activeCell = { rowIdx: 0, colKey: 'no' }; // activeCell desynchronized from nameCell1
    nameCell1.dispatchEvent({ type: 'mousedown', button: 0, target: liveNameEditor, preventDefault() {} });
    fireDoc('mouseup', { type: 'mouseup', button: 0, target: nameCell1 });
    nameCell1.dispatchEvent({ type: 'click', button: 0, target: liveNameEditor });
    assert.equal(rows[1].name, '새환자', 'stale unfocused editor commits its text cleanly before re-arming');
    assert.deepEqual({ ...app.activeCell }, { rowIdx: 1, colKey: 'name' }, 'clicking unfocused unarmed input still selects its cell');
    const freshArmedEditor = nameCell1.querySelector('input');
    assert.ok(freshArmedEditor && freshArmedEditor !== liveNameEditor, 'fresh armed editor replaces committed stale editor');
    assert.equal(doc.activeElement, freshArmedEditor, 'hidden forcedCorrectionModal never blocks focusing clicked cell editor');
    while (timers.length) timers.shift()();
    assert.ok(deferredPullCount >= 1, 'deferred cloud pull flushes safely after search dialog closes');
  } finally {
    Date.now = origDateNow;
  }
});

test('consecutive copy/paste under Korean IME, dropped native paste, stalled clipboard API, and empty paste never brick the sheet', async () => {
  const timers = new Map();
  let nextTimerId = 1;
  const docListeners = [];
  let activeEl = null;

  const doc = {
    body: { tagName: 'BODY', focus() { activeEl = this; }, blur() {} },
    documentElement: { classList: { contains: () => false, add() {}, remove() {}, toggle() {} } },
    get activeElement() { return activeEl; },
    set activeElement(v) { activeEl = v; },
    addEventListener(type, fn, capture) { docListeners.push({ type, fn, capture: Boolean(capture) }); },
    createElement(tag) {
      const el = makeElement(tag, doc);
      el.isConnected = true;
      el.setAttribute ||= (k, v) => { el[k] = v; };
      el.removeAttribute ||= k => { delete el[k]; };
      el.hasAttribute ||= k => k in el;
      el.blur ||= () => {
        if (doc.activeElement === el) doc.activeElement = doc.body;
        el.dispatchEvent({ type: 'blur', target: el });
      };
      el.scrollIntoView ||= () => {};
      return el;
    },
    createDocumentFragment() {
      const f = makeElement('fragment', doc);
      f.tagName = 'FRAGMENT';
      return f;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    hasFocus: () => true,
  };
  activeEl = doc.body;

  const fireDoc = (type, event) => {
    for (const l of docListeners.filter(x => x.type === type)) l.fn(event);
  };

  let now = 10000;
  const origDateNow = Date.now;
  Date.now = () => now;
  try {
    const context = vm.createContext({
      console,
      Date,
      Math,
      Number,
      String,
      Array,
      Object,
      Map,
      Set,
      WeakMap,
      Promise,
      JSON,
      RegExp,
      Error,
      KeyboardEvent: function KeyboardEvent(type, init = {}) {
        return {
          type,
          key: init.key || '',
          code: init.code || '',
          ctrlKey: Boolean(init.ctrlKey),
          metaKey: Boolean(init.metaKey),
          shiftKey: Boolean(init.shiftKey),
          altKey: Boolean(init.altKey),
          repeat: Boolean(init.repeat),
          isComposing: Boolean(init.isComposing),
          keyCode: init.keyCode || 0,
          defaultPrevented: false,
          preventDefault() { this.defaultPrevented = true; },
          stopPropagation() {},
          stopImmediatePropagation() {},
        };
      },
      Event: function Event(type, init = {}) { return { type, bubbles: Boolean(init.bubbles) }; },
      window: {
        innerWidth: 1200,
        innerHeight: 800,
        addEventListener() {},
        getComputedStyle: () => ({ display: 'none', paddingLeft: '0', paddingRight: '0', textAlign: 'left', font: '14px sans-serif', fontSize: '14px' }),
        getSelection: () => ({ removeAllRanges() {} }),
      },
      document: doc,
      navigator: {
        platform: 'MacIntel',
        userAgent: 'Mozilla/5.0 (Macintosh)',
        clipboard: {
          writeText: async () => {},
          // Intentionally never resolves to simulate browser permission prompt hang
          read: () => new Promise(() => {}),
          readText: () => new Promise(() => {}),
        },
      },
      localStorage: { getItem: () => null, setItem() {} },
      setTimeout: (fn, ms) => { const id = nextTimerId++; timers.set(id, { fn, ms }); return id; },
      clearTimeout: id => { timers.delete(id); },
    });
    vm.runInContext(`${source}\nglobalThis.PTApp = PTApp;`, context);
    const app = Object.create(context.PTApp.prototype);

    const sheet = makeElement('div', doc);
    sheet.id = 'sheetContainer';
    sheet.isConnected = true;
    const origSheetDispatch = sheet.dispatchEvent.bind(sheet);
    sheet.dispatchEvent = ev => {
      ev.target ||= sheet;
      origSheetDispatch(ev);
      if (ev.type === 'keydown' && !ev.defaultPrevented) {
        app.handleGlobalKeyDown(ev);
      }
      return true;
    };

    const tbody = makeElement('tbody', doc);
    tbody.isConnected = true;
    const origAppendChild = tbody.appendChild.bind(tbody);
    tbody.appendChild = child => {
      if (child?.tagName === 'FRAGMENT') {
        for (const row of [...child.children]) origAppendChild(row);
        return child;
      }
      return origAppendChild(child);
    };
    Object.defineProperty(tbody, 'innerHTML', {
      set(v) { if (v === '') tbody.children.length = 0; },
      get() { return ''; },
    });
    sheet.appendChild(tbody);

    tbody.querySelector = sel => {
      const m = sel.match(/\[data-row="(\d+)"\]\[data-col="(\w+)"\](?:\s+input)?/);
      if (m) {
        for (const tr of tbody.children) {
          for (const td of tr.children) {
            if (String(td.dataset?.row) === m[1] && td.dataset?.col === m[2]) {
              if (sel.endsWith('input')) return td.children.find(c => c.tagName === 'INPUT') || null;
              return td;
            }
          }
        }
      }
      return null;
    };
    tbody.querySelectorAll = sel => (sel.includes('.excel-row') ? [...tbody.children] : []);

    const rows = Array.from({ length: 10 }, (_, i) => ({
      no: String(i + 1), gender: '', chartNo: '', name: '',
      part: i === 0 ? '허리' : '', prescription: i === 0 ? '기본' : '',
      extra: '', writer: '', memo: '', specialNote: '', visitTime: '',
    }));

    let saveCount = 0;
    Object.assign(app, {
      currentDate: '2026-12-17',
      dataStore: { '2026-12-17': rows },
      editHistory: new Map(),
      pendingSyncDates: new Set(),
      activePushes: new Map(),
      syncTimers: new Map(),
      columnFormatting: {},
      elSheetContainer: sheet,
      elTableBody: tbody,
      elFormulaInput: makeElement('input', doc),
      elCellAddress: makeElement('span', doc),
      elSelectedCellCoords: makeElement('span', doc),
      elSearchInput: makeElement('input', doc),
      getCurrentRows: () => rows,
      createDefaultEmptyRows: n => Array.from({ length: n }, () => ({ no: '', gender: '', chartNo: '', name: '', part: '', prescription: '', extra: '', writer: '', memo: '', specialNote: '', visitTime: '' })),
      saveDataStore: () => { saveCount++; return Promise.resolve(); },
      persistDataStore: () => Promise.resolve(),
      showSaveIndicator() {},
      updateSidebarStats() {},
      updateHistoryButtons() {},
      captureHistory() {},
      updateFontColorIndicator() {},
      updateBackgroundColorIndicator() {},
      updateUnderlineIndicator() {},
      updateActiveHeaders() {},
      clearHeaderSelections() {},
      updateHistoryDestinationHighlight() {},
      ensureCurrentCellVisible() {},
      syncMainColumnWidths() {},
      applyCellFormatting() {},
      renderColoredText(td, row, key) { td.textContent = row?.[key] || ''; },
      captureCellFormatting: () => null,
      getNewPatientRowFlags: list => list.map(() => false),
      restoreCurrentTableHeader() {},
      captureSearchPromptFocus: () => null,
      captureHistorySearchSelection: () => null,
      restoreSearchPromptFocus() {},
      clearCrossDateSelection() { this.crossDateSelection = null; },
      paintCellSet() {},
      renderClipboardSelection() {},
      closeAutocompleteMenu() {},
      closeGenderDropdown() {},
      hideContextMenu() {},
      cancelFillDrag() {},
      getHistoryNoteRange: () => null,
      isBlockingModalOpen: () => false,
      isSearchDialogOpen: () => false,
      usesNativeCellInput: () => true,
      getCellInputLanguage: () => 'kor',
      loadSearchHistory: async () => {},
      syncHistoryRowHeaderPosition() {},
      initCellWindowFocus() {},
      initSummaryToggle() {},
      elBtnPreview: makeElement('button', doc),
      elBtnClosePreview: makeElement('button', doc),
      elBtnPrintConfirm: makeElement('button', doc),
      elBtnExportCsv: makeElement('button', doc),
      elBtnCloseBackup: makeElement('button', doc),
      elBtnDownloadBackup: makeElement('button', doc),
      elFileRestore: makeElement('input', doc),
      elBtnClearAllData: makeElement('button', doc),
    });

    // Attach document paste/copy/cut listeners via bindEvents subset
    doc.addEventListener('paste', event => {
      if (app._recordsRestorePending) return;
      if (app._pasteFallbackTimer) {
        clearTimeout(app._pasteFallbackTimer);
        app._pasteFallbackTimer = null;
      }
      const target = event.target;
      if (target?.matches?.("input, textarea, [contenteditable='true']") &&
          !target.matches('.cell-input-element') &&
          !app.isInactiveTextControl?.(target)) return;
      if (!app.activeCell && !app.selectedRange && app.selectedRowIdx === null) return;
      const text = event.clipboardData?.getData('text/plain');
      const html = event.clipboardData?.getData('text/html') || '';
      if (text == null) return;
      event.preventDefault();
      if (target?.matches?.('.cell-input-element')) target.blur();
      void app.pasteSelection(text, html);
    });

    app.renderTable();
    const cell0 = tbody.querySelector('[data-row="0"][data-col="part"]');
    app.selectCell(0, 'part', cell0, false);
    const armed0 = cell0.querySelector('input');
    assert.ok(armed0 && armed0.classList.contains('is-armed'), 'selected cell arms input');
    assert.equal(doc.activeElement, armed0);

    // 1. Korean IME Ctrl+C (key='ㅊ', code='KeyC', isComposing=true) on armed input copies cleanly!
    const korCopy = {
      type: 'keydown', key: 'ㅊ', code: 'KeyC', ctrlKey: true, metaKey: false,
      altKey: false, shiftKey: false, isComposing: true, keyCode: 229, target: armed0,
      defaultPrevented: false, preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {}, stopImmediatePropagation() {},
    };
    armed0.dispatchEvent(korCopy);
    assert.equal(app.clipboardBuffer, '허리', 'Korean IME Ctrl+C on armed input must copy cell text');
    assert.equal(doc.activeElement, sheet, 'copySelection focuses sheet container');

    // 2. Move down and press Korean IME Ctrl+V (key='ㅍ', code='KeyV') on armed input:
    //    must NOT preventDefault (so native paste can fire)!
    const cell1 = tbody.querySelector('[data-row="1"][data-col="part"]');
    app.selectCell(1, 'part', cell1, false);
    const armed1 = cell1.querySelector('input');
    const korPasteKey = {
      type: 'keydown', key: 'ㅍ', code: 'KeyV', ctrlKey: true, metaKey: false,
      altKey: false, shiftKey: false, isComposing: false, keyCode: 86, target: armed1,
      defaultPrevented: false, preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {}, stopImmediatePropagation() {},
    };
    armed1.dispatchEvent(korPasteKey);
    assert.equal(korPasteKey.defaultPrevented, false, 'Korean IME Ctrl+V on armed input must never preventDefault native paste');
    assert.ok(app._pasteFallbackTimer != null, 'paste fallback timer scheduled in case native paste drops');

    // Native paste arrives immediately -> cancels fallback and pastes synchronously!
    now += 5;
    fireDoc('paste', {
      target: armed1,
      clipboardData: { getData: t => (t === 'text/plain' ? '허리' : '') },
      preventDefault() {},
    });
    assert.equal(app._pasteFallbackTimer, null, 'native paste cancels fallback timer so no double paste occurs');
    assert.equal(rows[1].part, '허리', 'paste with suppliedText applies synchronously');
    assert.equal(app._isPasting, false);

    // 3. Rapid consecutive paste x 6 rows (ArrowDown -> native paste repeatedly) without awaiting!
    for (let r = 2; r <= 7; r++) {
      now += 10;
      const targetCell = tbody.querySelector(`[data-row="${r}"][data-col="part"]`);
      app.selectCell(r, 'part', targetCell, false);
      fireDoc('paste', {
        target: targetCell.querySelector('input'),
        clipboardData: { getData: t => (t === 'text/plain' ? '허리' : '') },
        preventDefault() {},
      });
      assert.equal(rows[r].part, '허리', `rapid consecutive paste row ${r} applied synchronously`);
      assert.equal(app._isPasting, false, `row ${r} never leaves _isPasting stuck`);
      assert.equal(doc.activeElement, sheet, `row ${r} keeps focus on sheet container`);
    }

    // 4. Dropped native paste on non-editable elSheetContainer + stalled navigator.clipboard API:
    //    fallback triggers, times out stalled clipboard.read/readText, and pastes clipboardBuffer!
    const cell8 = tbody.querySelector('[data-row="8"][data-col="part"]');
    app.selectCell(8, 'part', cell8, false);
    sheet.focus();
    now += 10;
    const droppedPasteKey = {
      type: 'keydown', key: 'v', code: 'KeyV', ctrlKey: true, metaKey: false,
      altKey: false, shiftKey: false, target: sheet,
      defaultPrevented: false, preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {}, stopImmediatePropagation() {},
    };
    app.handleGlobalKeyDown(droppedPasteKey);
    assert.ok(timers.size >= 1, 'fallback timer queued when Ctrl+V hits non-editable sheetContainer');
    // Fire fallback timer (no native paste arrived), then fire clipboard read timeout timers
    for (let step = 0; step < 5; step++) {
      const batch = [...timers.entries()];
      timers.clear();
      for (const [, t] of batch) t.fn();
      await Promise.resolve();
      await Promise.resolve();
    }
    assert.equal(rows[8].part, '허리', 'dropped native paste recovers via fallback even when navigator.clipboard hangs');
    assert.equal(app._isPasting, false);
    assert.equal(app._pendingClipboardRead, null);

    // 5. Empty clipboard paste restores focus to sheetContainer instead of document.body
    doc.activeElement = doc.body;
    await app.pasteSelection('');
    assert.equal(doc.activeElement, sheet, 'empty paste restores focus to sheetContainer');
  } finally {
    Date.now = origDateNow;
  }
});

test('consecutive gender cell paste never jumps back to the first pasted cell on overlapping Ctrl/Cmd+Arrow, Ctrl/Cmd+Click, or discrete multi-select paste', async () => {
  const docListeners = [];
  let activeEl = null;
  const doc = {
    body: { tagName: 'BODY', focus() { activeEl = this; }, blur() {} },
    documentElement: { classList: { contains: () => false, add() {}, remove() {}, toggle() {} } },
    get activeElement() { return activeEl; },
    set activeElement(v) { activeEl = v; },
    addEventListener(type, fn, capture) { docListeners.push({ type, fn, capture: Boolean(capture) }); },
    createElement(tag) {
      const el = makeElement(tag, doc);
      el.isConnected = true;
      el.setAttribute ||= (k, v) => { el[k] = v; };
      el.removeAttribute ||= k => { delete el[k]; };
      el.hasAttribute ||= k => k in el;
      el.blur ||= () => { if (doc.activeElement === el) doc.activeElement = doc.body; el.dispatchEvent({ type: 'blur', target: el }); };
      el.scrollIntoView ||= () => {};
      return el;
    },
    createDocumentFragment() {
      const f = makeElement('fragment', doc);
      f.tagName = 'FRAGMENT';
      return f;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    hasFocus: () => true,
  };
  activeEl = doc.body;

  const context = vm.createContext({
    console, Date, Math, Number, String, Array, Object, Map, Set, WeakMap, Promise, JSON, RegExp, Error,
    KeyboardEvent: function KeyboardEvent(type, init = {}) {
      return {
        type, key: init.key || '', code: init.code || '',
        ctrlKey: Boolean(init.ctrlKey), metaKey: Boolean(init.metaKey),
        shiftKey: Boolean(init.shiftKey), altKey: Boolean(init.altKey),
        repeat: Boolean(init.repeat), isComposing: Boolean(init.isComposing),
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() {}, stopImmediatePropagation() {},
      };
    },
    Event: function Event(type, init = {}) { return { type, bubbles: Boolean(init.bubbles) }; },
    window: { innerWidth: 1200, innerHeight: 800, addEventListener() {} },
    document: doc,
    navigator: { platform: 'Win32', userAgent: 'Windows NT 10.0', clipboard: { writeText: async () => {} } },
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout, clearTimeout,
  });
  vm.runInContext(`${source}\nglobalThis.PTApp = PTApp;`, context);
  const app = Object.create(context.PTApp.prototype);

  const sheet = makeElement('div', doc);
  sheet.id = 'sheetContainer';
  sheet.isConnected = true;
  sheet.blur = () => {};
  const origSheetDispatch = sheet.dispatchEvent.bind(sheet);
  sheet.dispatchEvent = ev => {
    ev.target ||= sheet;
    origSheetDispatch(ev);
    if (ev.type === 'keydown' && !ev.defaultPrevented) app.handleGlobalKeyDown(ev);
    return true;
  };
  const tbody = makeElement('tbody', doc);
  tbody.isConnected = true;
  const origAppendChild = tbody.appendChild.bind(tbody);
  tbody.appendChild = child => {
    if (child?.tagName === 'FRAGMENT') {
      for (const row of [...child.children]) origAppendChild(row);
      return child;
    }
    return origAppendChild(child);
  };
  Object.defineProperty(tbody, 'innerHTML', {
    set(v) { if (v === '') tbody.children.length = 0; },
    get() { return ''; },
  });
  sheet.appendChild(tbody);
  tbody.querySelector = sel => {
    const m = sel.match(/\[data-row="(\d+)"\]\[data-col="(\w+)"\]/);
    if (m) {
      for (const tr of tbody.children) {
        for (const td of tr.children) {
          if (String(td.dataset?.row) === m[1] && td.dataset?.col === m[2]) return td;
        }
      }
    }
    return null;
  };
  tbody.querySelectorAll = sel => {
    if (sel.includes('.excel-row')) return [...tbody.children];
    if (sel.includes('.excel-cell')) return tbody.children.flatMap(tr => tr.children.filter(c => c.classList?.contains?.('excel-cell')));
    return [];
  };

  // Row 0 & Row 1 have patients; rows 2..8 are blank gender targets
  const rows = Array.from({ length: 10 }, (_, i) => ({
    no: String(i + 1),
    gender: i === 0 ? 'F' : '',
    chartNo: i <= 1 ? String(100 + i) : '',
    name: i <= 1 ? `환자${i}` : '',
    part: '', prescription: '', extra: '', writer: '', memo: '', specialNote: '', visitTime: '',
  }));

  Object.assign(app, {
    currentDate: '2026-12-18',
    dataStore: { '2026-12-18': rows },
    editHistory: new Map(),
    pendingSyncDates: new Set(),
    activePushes: new Map(),
    syncTimers: new Map(),
    columnFormatting: {},
    elSheetContainer: sheet,
    elTableBody: tbody,
    elFormulaInput: makeElement('input', doc),
    elCellAddress: makeElement('span', doc),
    elSelectedCellCoords: makeElement('span', doc),
    elSearchInput: makeElement('input', doc),
    getCurrentRows: () => rows,
    createDefaultEmptyRows: n => Array.from({ length: n }, () => ({ no: '', gender: '', chartNo: '', name: '', part: '', prescription: '', extra: '', writer: '', memo: '', specialNote: '', visitTime: '' })),
    saveDataStore: () => Promise.resolve(),
    persistDataStore: () => Promise.resolve(),
    showSaveIndicator() {}, updateSidebarStats() {}, updateHistoryButtons() {},
    captureHistory() {}, updateFontColorIndicator() {}, updateBackgroundColorIndicator() {},
    updateUnderlineIndicator() {}, updateActiveHeaders() {},
    updateHistoryDestinationHighlight() {}, ensureCurrentCellVisible() {},
    syncMainColumnWidths() {}, applyCellFormatting() {},
    renderColoredText(td, row, key) { td.textContent = row?.[key] || ''; },
    captureCellFormatting: () => null,
    getNewPatientRowFlags: list => list.map(() => false),
    restoreCurrentTableHeader() {}, captureSearchPromptFocus: () => null,
    captureHistorySearchSelection: () => null, restoreSearchPromptFocus() {},
    clearCrossDateSelection() { this.crossDateSelection = null; },
    renderClipboardSelection() {}, closeAutocompleteMenu() {},
    closeGenderDropdown() {}, hideContextMenu() {}, cancelFillDrag() {},
    getHistoryNoteRange: () => null, isBlockingModalOpen: () => false,
    isSearchDialogOpen: () => false, usesNativeCellInput: () => true,
    getCellInputLanguage: () => 'kor', loadSearchHistory: async () => {},
  });

  app.renderTable();

  // Copy row 0 gender ('F')
  app.selectCell(0, 'gender', tbody.querySelector('[data-row="0"][data-col="gender"]'), false);
  app.copySelection();
  assert.equal(app.clipboardBuffer, 'F');

  // 1. Paste into row 2, then press ArrowDown while Ctrl is still held -> must move to row 3, NOT jump back to row 1 (last patient)!
  app.selectCell(2, 'gender', tbody.querySelector('[data-row="2"][data-col="gender"]'), false);
  await app.pasteSelection('F');
  assert.equal(rows[2].gender, 'F');
  assert.deepEqual({ ...app.activeCell }, { rowIdx: 2, colKey: 'gender' });

  const heldCtrlDown = {
    type: 'keydown', key: 'ArrowDown', code: 'ArrowDown', ctrlKey: true, metaKey: false,
    altKey: false, shiftKey: false, target: sheet,
    defaultPrevented: false, preventDefault() { this.defaultPrevented = true; },
    stopPropagation() {}, stopImmediatePropagation() {},
  };
  app.handleGlobalKeyDown(heldCtrlDown);
  assert.deepEqual({ ...app.activeCell }, { rowIdx: 3, colKey: 'gender' }, 'overlapping Ctrl+ArrowDown right after paste must advance 1 row, not jump to last patient');

  await app.pasteSelection('F');
  assert.equal(rows[3].gender, 'F');

  // 2. Clicking row 6 gender cell while Ctrl is STILL held from Ctrl+V must select row 6 directly,
  //    not merge with row 3 into a discrete selection whose minRow jumps back to row 3 on next Ctrl+V!
  const cell6 = tbody.querySelector('[data-row="6"][data-col="gender"]');
  cell6.dispatchEvent({
    type: 'mousedown', button: 0, ctrlKey: true, metaKey: false, shiftKey: false,
    target: cell6, preventDefault() {},
  });
  assert.deepEqual({ ...app.activeCell }, { rowIdx: 6, colKey: 'gender' }, 'overlapping Ctrl+Click after paste selects clicked cell directly');
  assert.equal(app.selectedCellSet, null, 'overlapping Ctrl+Click after paste must not create discrete multi-selection with previous pasted cell');

  await app.pasteSelection('F');
  assert.equal(rows[6].gender, 'F');
  assert.deepEqual({ ...app.activeCell }, { rowIdx: 6, colKey: 'gender' }, 'paste lands on row 6 and stays on row 6');

  // 3. After releasing Ctrl, deliberate Ctrl+Click of row 4 + row 8 + single-cell paste writes both and stays on last clicked cell (row 8)
  app.releaseHistorySearchKey({ key: 'Control', code: 'ControlLeft' });
  app.selectCell(4, 'gender', tbody.querySelector('[data-row="4"][data-col="gender"]'), false);
  const cell8 = tbody.querySelector('[data-row="8"][data-col="gender"]');
  cell8.dispatchEvent({
    type: 'mousedown', button: 0, ctrlKey: true, metaKey: false, shiftKey: false,
    target: cell8, preventDefault() {},
  });
  assert.equal(app.selectedCellSet?.size, 2, 'deliberate Ctrl+Click after releasing modifier still multi-selects');
  await app.pasteSelection('F');
  assert.equal(rows[4].gender, 'F', 'discrete multi-select single-cell paste fills first selected cell');
  assert.equal(rows[8].gender, 'F', 'discrete multi-select single-cell paste fills second selected cell');
  assert.deepEqual({ ...app.activeCell }, { rowIdx: 8, colKey: 'gender' }, 'focus stays on last clicked cell (row 8), never jumping back to first cell (row 4)');
});

test('v524: renderTable closes orphan autocomplete menu and restores sheet focus for row/gender selections', () => {
  const doc = {
    body: null,
    activeElement: null,
    documentElement: { classList: { contains: () => false } },
    elements: new Map(),
    createElement(tag) { return makeElement(tag, doc); },
    createDocumentFragment() {
      const frag = { children: [], appendChild(c) { frag.children.push(c); return c; } };
      return frag;
    },
    getElementById(id) { return doc.elements.get(id) || null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    removeEventListener() {},
    hasFocus: () => true,
    visibilityState: 'visible',
  };
  doc.body = makeElement('body', doc);
  doc.body.isConnected = true;
  doc.activeElement = doc.body;

  const sheet = makeElement('div', doc);
  sheet.isConnected = true;
  sheet.focus = () => { doc.activeElement = sheet; };
  const tbody = makeElement('tbody', doc);
  tbody.isConnected = true;
  tbody.appendChild = (node) => {
    const list = node.children || [];
    for (const child of list) {
      child.parentElement = tbody;
      child.isConnected = true;
      tbody.children.push(child);
    }
    return node;
  };
  tbody.querySelectorAll = (sel) => {
    const out = [];
    const walk = (el) => {
      if (!el?.children) return;
      for (const c of el.children) {
        if (sel === '.excel-row[data-row-idx]' && c.dataset?.rowIdx !== undefined) out.push(c);
        if (sel === '.excel-cell' && c.classList?.contains?.('excel-cell')) out.push(c);
        if (sel === '.cell-input-element' && c.classList?.contains?.('cell-input-element')) out.push(c);
        if (sel === '.excel-cell[data-col-idx]' && c.dataset?.colIdx !== undefined) out.push(c);
        walk(c);
      }
    };
    walk(tbody);
    return out;
  };
  tbody.querySelector = (sel) => {
    const rowMatch = sel.match(/\[data-row="(\d+)"\]\[data-col="([^"]+)"\]/);
    if (rowMatch) {
      const tr = tbody.children.find(r => String(r.dataset?.rowIdx) === rowMatch[1]);
      return tr?.children.find(td => td.dataset?.col === rowMatch[2]) || null;
    }
    return null;
  };
  Object.defineProperty(tbody, 'innerHTML', {
    get: () => '',
    set: () => {
      for (const tr of tbody.children) {
        for (const td of tr.children || []) {
          for (const c of td.children || []) {
            if (doc.activeElement === c) doc.activeElement = doc.body;
            c.isConnected = false;
          }
        }
      }
      tbody.children = [];
    },
  });

  const ctx = vm.createContext({
    document: doc,
    window: { addEventListener() {}, removeEventListener() {}, innerWidth: 1200, innerHeight: 800, getComputedStyle: () => ({ display: 'block' }) },
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0)', platform: 'Win32' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout, clearTimeout,
    requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
    console, Date, Math, Object, Array, String, Number, Boolean, Set, Map, JSON, RegExp, Error, Promise,
  });
  ctx.window.document = doc;
  vm.runInContext(source + '\nglobalThis.PTApp = PTApp;', ctx);
  const app = Object.create(ctx.PTApp.prototype);
  const rows = [{ no: '', gender: '', chartNo: '', name: '홍길동', part: '', prescription: '', extra: '', writer: '', memo: '', specialNote: '', visitTime: '' }];
  Object.assign(app, {
    currentDate: '2026-12-23',
    dataStore: { '2026-12-23': rows },
    elTableBody: tbody,
    elSheetContainer: sheet,
    elFormulaInput: makeElement('input', doc),
    elCellAddress: makeElement('div', doc),
    elSelectedCellCoords: makeElement('div', doc),
    elSearchInput: makeElement('input', doc),
    activeCell: null,
    selectedRowRange: { minRow: 0, maxRow: 0 },
    selectedRange: { minRow: 0, maxRow: 0, minCol: 0, maxCol: 9 },
    getDefaultRowCount: () => 1,
    normalizeRowAllocation() {},
    getNewPatientRowFlags: list => list.map(() => false),
    applyCellFormatting() {},
    renderColoredText() {},
    restoreCurrentTableHeader() {},
    captureSearchPromptFocus: () => null,
    captureHistorySearchSelection: () => null,
    restoreSearchPromptFocus() {},
    clearCrossDateSelection() {},
    renderClipboardSelection() {},
    paintCellSet() {},
    cancelFillDrag() {},
    updateFontColorIndicator() {},
    updateBackgroundColorIndicator() {},
    updateUnderlineIndicator() {},
    updateActiveHeaders() {},
    updateHistoryDestinationHighlight() {},
    syncMainColumnWidths() {},
    clearHeaderSelections() {},
    closeGenderDropdown() {},
    hideContextMenu() {},
    isBlockingModalOpen: () => false,
    isSearchDialogOpen: () => false,
  });

  // Simulate orphan autocomplete menu left attached on document.body
  const orphanMenu = makeElement('div', doc);
  orphanMenu.id = 'cellAutocompleteMenu';
  orphanMenu.isConnected = true;
  doc.elements.set('cellAutocompleteMenu', orphanMenu);
  doc.body.appendChild(orphanMenu);
  const oldInput = makeElement('input', doc);
  oldInput.isConnected = true;
  app.autocompleteState = { input: oldInput, rowIdx: 0, colKey: 'memo', candidates: ['가'], selectedIndex: 0 };
  app.closeAutocompleteMenu = () => {
    doc.elements.delete('cellAutocompleteMenu');
    app.autocompleteState = null;
  };

  doc.activeElement = doc.body;
  app.renderTable();

  assert.equal(app.autocompleteState, null, 'renderTable must close orphan autocomplete state before clearing table DOM');
  assert.equal(doc.getElementById('cellAutocompleteMenu'), null, 'renderTable must remove orphan autocomplete menu');
  assert.equal(doc.activeElement, sheet, 'renderTable must restore sheet focus when activeCell is null and focus fell to document.body');

  // Verify blur-triggered commitAndBlur restores focus to sheet when focus drops to body
  const app2 = Object.create(ctx.PTApp.prototype);
  const cell0 = makeElement('td', doc);
  cell0.dataset = { row: '0', col: 'memo', colIdx: '8' };
  cell0.isConnected = true;
  Object.assign(app2, {
    currentDate: '2026-12-23',
    dataStore: { '2026-12-23': rows },
    elTableBody: tbody,
    elSheetContainer: sheet,
    elFormulaInput: makeElement('input', doc),
    activeCell: { rowIdx: 0, colKey: 'memo' },
    getCurrentRows: () => rows,
    saveDataStore() {},
    debounceSaveDataStore() {},
    loadSearchHistory: async () => {},
    isKoreanPreferredColumn: () => true,
    usesNativeCellInput: () => true,
    getCellInputLanguage: () => 'kor',
    initMemoInput() {},
    refreshEditorTextColors() {},
    updateInlineAutocompletePreview() {},
    refreshNativeLanguagePreview() {},
    applyCellFormatting() {},
    renderColoredText() {},
    updateEditorTextColors() {},
    endNativeCellEditing() {},
    applyAutocompleteColor() {},
    applyCompoundPatientInput: () => false,
    closeAutocompleteMenu() {},
    isBlockingModalOpen: () => false,
    isSearchDialogOpen: () => false,
  });
  app2.startInlineEdit(0, 'memo', cell0, false);
  const editor = cell0.querySelector('input');
  assert.ok(editor);
  // Simulate browser dropping focus to document.body right before blur handler runs
  doc.activeElement = doc.body;
  editor.dispatchEvent({ type: 'blur' });
  assert.equal(doc.activeElement, sheet, 'blur-triggered commitAndBlur must restore focus to sheet container instead of leaving it on document.body');
});

test('v524: stale armed input in wrong cell is inactive, nativeComposing armed editor unlocks on edit, and redirectChartName marks committed', () => {
  const doc = {
    body: null,
    activeElement: null,
    documentElement: { classList: { contains: () => false } },
    createElement(tag) { return makeElement(tag, doc); },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
    hasFocus: () => true,
    visibilityState: 'visible',
  };
  doc.body = makeElement('body', doc);
  doc.activeElement = doc.body;
  const sheet = makeElement('div', doc);
  sheet.isConnected = true;
  sheet.focus = () => { doc.activeElement = sheet; };

  const ctx = vm.createContext({
    document: doc,
    window: { addEventListener() {}, removeEventListener() {}, getComputedStyle: () => ({ display: 'block' }) },
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0)', platform: 'Win32' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout, clearTimeout,
    requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
    console, Date, Math, Object, Array, String, Number, Boolean, Set, Map, JSON, RegExp, Error, Promise,
  });
  ctx.window.document = doc;
  vm.runInContext(source + '\nglobalThis.PTApp = PTApp;', ctx);
  const app = Object.create(ctx.PTApp.prototype);
  const rows = [{ no: '', gender: '', chartNo: '123', name: '', part: '', prescription: '', extra: '', writer: '', memo: '기존', specialNote: '' }];
  Object.assign(app, {
    currentDate: '2026-12-23',
    dataStore: { '2026-12-23': rows },
    elSheetContainer: sheet,
    elFormulaInput: makeElement('input', doc),
    elSearchInput: makeElement('input', doc),
    activeCell: { rowIdx: 2, colKey: 'name' },
    crossDateSelection: null,
    selectedRowRange: null,
    selectedColumnRange: null,
    getCurrentRows: () => rows,
    saveDataStore() {},
    debounceSaveDataStore() {},
    loadSearchHistory: async () => {},
    isKoreanPreferredColumn: () => true,
    usesNativeCellInput: () => true,
    getCellInputLanguage: () => 'kor',
    initMemoInput() {},
    refreshEditorTextColors() {},
    updateInlineAutocompletePreview() {},
    refreshNativeLanguagePreview() {},
    applyCellFormatting() {},
    renderColoredText() {},
    updateEditorTextColors() {},
    endNativeCellEditing() {},
    applyAutocompleteColor() {},
    applyCompoundPatientInput: () => false,
    closeAutocompleteMenu() {},
    isCellAutocompleteEnabled: () => false,
    refreshNewPatientRows() {},
    selectCell() {},
  });

  // 1. Stale armed input in row 0 while activeCell is row 2 must be considered inactive
  const staleCell = makeElement('td', doc);
  staleCell.dataset = { row: '0', col: 'memo' };
  const staleInput = makeElement('input', doc);
  staleInput.isConnected = true;
  staleInput.classList.add('cell-input-element', 'is-armed');
  staleInput.closest = (sel) => sel === '.excel-cell' ? staleCell : null;
  assert.equal(app.isInactiveTextControl(staleInput), true, 'armed input belonging to a non-active cell must be treated as inactive');

  // 2. Armed input stuck with nativeComposing="true" must still activate on Enter/F2/dblclick (armed=false)
  const cellMemo = makeElement('td', doc);
  cellMemo.dataset = { row: '0', col: 'memo' };
  cellMemo.isConnected = true;
  app.activeCell = { rowIdx: 0, colKey: 'memo' };
  app.startInlineEdit(0, 'memo', cellMemo, true);
  const stuckArmed = cellMemo.querySelector('input');
  stuckArmed.dataset.nativeComposing = 'true';
  stuckArmed.dataset.composing = 'true';
  app.startInlineEdit(0, 'memo', cellMemo, false);
  assert.equal(stuckArmed.classList.contains('is-armed'), false, 'startInlineEdit(armed=false) must activate an armed editor even if nativeComposing got stuck true');
  assert.equal(stuckArmed.dataset.nativeComposing, 'false', 'stuck nativeComposing must be cleared when activating armed editor');

  // 3. redirectChartName must mark the old chartNo input as committed and remove it
  const chartCell = makeElement('td', doc);
  chartCell.dataset = { row: '0', col: 'chartNo' };
  chartCell.isConnected = true;
  const nameCell = makeElement('td', doc);
  nameCell.dataset = { row: '0', col: 'name' };
  nameCell.isConnected = true;
  app.elTableBody = {
    querySelector: (sel) => sel.includes('col="name"') ? nameCell : null,
    querySelectorAll: () => [],
  };
  app.activeCell = { rowIdx: 0, colKey: 'chartNo' };
  app.startInlineEdit(0, 'chartNo', chartCell, false);
  const chartInput = chartCell.querySelector('input');
  chartInput.value = '123홍길동';
  chartInput.dispatchEvent({
    type: 'keydown', key: 'Enter', code: 'Enter', keyCode: 13,
    ctrlKey: false, metaKey: false, altKey: false, shiftKey: false,
  });
  assert.equal(chartInput.dataset.committed, 'true', 'redirectChartName must mark the retired chartNo input as committed');
  assert.equal(chartInput.isConnected, false, 'redirectChartName must remove the retired chartNo input from the cell');
});

test('v524: stale fillDrag, empty crossDateResults, and detached genderPickerMenu do not brick keyboard or sync', () => {
  const doc = {
    body: null,
    activeElement: null,
    documentElement: { classList: { contains: () => false } },
    elements: new Map(),
    createElement(tag) { return makeElement(tag, doc); },
    getElementById(id) { return doc.elements.get(id) || null; },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  doc.body = makeElement('body', doc);
  const sheet = makeElement('div', doc);
  sheet.isConnected = true;
  doc.activeElement = sheet;

  const ctx = vm.createContext({
    document: doc,
    window: { addEventListener() {}, removeEventListener() {} },
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0)', platform: 'Win32' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout, clearTimeout, console, Date, Math, Object, Array, String, Number, Boolean, Set, Map, JSON, RegExp, Error, Promise,
  });
  ctx.window.document = doc;
  vm.runInContext(source + '\nglobalThis.PTApp = PTApp;', ctx);
  const app = Object.create(ctx.PTApp.prototype);
  let navigated = false;
  Object.assign(app, {
    currentDate: '2026-12-23',
    dataStore: { '2026-12-23': [{ no: '' }, { no: '' }] },
    elSheetContainer: sheet,
    elTableBody: { querySelector: () => makeElement('td', doc), querySelectorAll: () => [] },
    elFormulaInput: makeElement('input', doc),
    elSearchInput: makeElement('input', doc),
    activeCell: { rowIdx: 0, colKey: 'no' },
    getCurrentRows: () => app.dataStore['2026-12-23'],
    cancelFillDrag() { app.fillDrag = null; },
    clearCrossDateSelection() { app.crossDateSelection = null; },
    closeGenderDropdown() { app.genderPickerState = null; },
    closeAutocompleteMenu() {},
    isBlockingModalOpen: () => false,
    isSearchDialogOpen: () => false,
    usesNativeCellInput: () => true,
    selectCell() { navigated = true; },
    ensureCurrentCellVisible() {},
  });

  // 1. Stale fillDrag from another date or missing is-fill-dragging class must self-cancel and allow arrows
  app.fillDrag = { date: '2026-12-23', rowIdx: 0, colKey: 'no', endRow: 0 };
  app.handleGlobalKeyDown({
    type: 'keydown', key: 'ArrowDown', code: 'ArrowDown', keyCode: 40,
    target: sheet, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false,
    preventDefault() {}, stopPropagation() {},
  });
  assert.equal(app.fillDrag, null, 'stale fillDrag without is-fill-dragging must cancel automatically');
  assert.equal(navigated, true, 'arrow navigation must continue after cancelling stale fillDrag');

  // 2. Empty crossDateResults with lingering crossDateSelection must not swallow sheet keys
  navigated = false;
  app.crossDateSelection = { minRow: 0, maxRow: 0, minCol: 0, maxCol: 0, startRow: 0, startCol: 0, endRow: 0, endCol: 0 };
  app.crossDateResults = [];
  app.handleGlobalKeyDown({
    type: 'keydown', key: 'ArrowDown', code: 'ArrowDown', keyCode: 40,
    target: sheet, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false,
    preventDefault() {}, stopPropagation() {},
  });
  assert.equal(app.crossDateSelection, null, 'lingering crossDateSelection with empty crossDateResults must clear');
  assert.equal(navigated, true, 'arrow navigation must work after clearing empty crossDateSelection');

  // 3. Detached genderPickerMenu must not keep isCellInteractionActive() true
  app.genderPickerState = { rowIdx: 0 };
  doc.elements.delete('genderPickerMenu');
  assert.equal(app.isCellInteractionActive(), false, 'orphan genderPickerState without connected #genderPickerMenu must not block interactions');
});

test('v524: Windows IME Process/229 control keys work on armed inputs and idle Enter commits active editors', () => {
  const doc = {
    body: null,
    activeElement: null,
    documentElement: { classList: { contains: () => false } },
    createElement(tag) { return makeElement(tag, doc); },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  doc.body = makeElement('body', doc);
  const sheet = makeElement('div', doc);
  sheet.isConnected = true;
  sheet.focus = () => { doc.activeElement = sheet; };

  const ctx = vm.createContext({
    document: doc,
    window: { addEventListener() {}, removeEventListener() {}, getComputedStyle: () => ({ display: 'block' }) },
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0)', platform: 'Win32' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout, clearTimeout,
    KeyboardEvent: class { constructor(type, init) { Object.assign(this, { type, ...init }); } },
    console, Date, Math, Object, Array, String, Number, Boolean, Set, Map, JSON, RegExp, Error, Promise,
  });
  ctx.window.document = doc;
  vm.runInContext(source + '\nglobalThis.PTApp = PTApp;', ctx);
  const app = Object.create(ctx.PTApp.prototype);
  const rows = [{ no: '', gender: '', chartNo: '', name: '', part: '', prescription: '', extra: '', writer: '', memo: '', specialNote: '' }];
  const sheetEvents = [];
  sheet.dispatchEvent = (ev) => { sheetEvents.push(ev); };

  const cellMemo = makeElement('td', doc);
  cellMemo.dataset = { row: '0', col: 'memo' };
  cellMemo.isConnected = true;
  Object.assign(app, {
    currentDate: '2026-12-23',
    dataStore: { '2026-12-23': rows },
    elTableBody: { querySelector: () => cellMemo, querySelectorAll: () => [] },
    elSheetContainer: sheet,
    elFormulaInput: makeElement('input', doc),
    elSearchInput: makeElement('input', doc),
    activeCell: { rowIdx: 0, colKey: 'memo' },
    getCurrentRows: () => rows,
    saveDataStore() {},
    debounceSaveDataStore() {},
    loadSearchHistory: async () => {},
    isKoreanPreferredColumn: () => true,
    usesNativeCellInput: () => true,
    getCellInputLanguage: () => 'kor',
    initMemoInput() {},
    refreshEditorTextColors() {},
    updateInlineAutocompletePreview() {},
    refreshNativeLanguagePreview() {},
    applyCellFormatting() {},
    renderColoredText() {},
    updateEditorTextColors() {},
    endNativeCellEditing() {},
    applyAutocompleteColor() {},
    applyCompoundPatientInput: () => false,
    closeAutocompleteMenu() {},
    isCellAutocompleteEnabled: () => false,
    selectAutocompleteAdjacentCell() {},
  });

  // 1. Armed cell receiving Process with empty code and keyCode=113 (F2) must activate edit mode
  app.startInlineEdit(0, 'memo', cellMemo, true);
  const armedInput = cellMemo.querySelector('input');
  armedInput.dispatchEvent({
    type: 'keydown', key: 'Process', code: '', keyCode: 113, which: 113,
    isComposing: true, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false,
  });
  assert.equal(armedInput.classList.contains('is-armed'), false, 'F2 via Process/113 must unlock armed editor');

  // 2. Armed cell receiving Process with empty code and keyCode=27 (Escape) must forward Escape to sheet
  armedInput.classList.add('is-armed');
  sheetEvents.length = 0;
  armedInput.dispatchEvent({
    type: 'keydown', key: 'Process', code: '', keyCode: 27, which: 27,
    isComposing: true, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false,
  });
  assert.equal(sheetEvents.at(-1)?.key, 'Escape', 'Escape via Process/27 must be forwarded from armed input');

  // 3. Active non-composing editor receiving Enter with keyCode=229 must commit instead of being swallowed
  app.startInlineEdit(0, 'memo', cellMemo, false);
  const activeInput = cellMemo.querySelector('input');
  activeInput.value = '테스트';
  activeInput.dataset.composing = 'false';
  activeInput.dataset.nativeComposing = 'false';
  activeInput.dispatchEvent({
    type: 'keydown', key: 'Enter', code: 'Enter', keyCode: 229, which: 229,
    isComposing: false, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false,
  });
  assert.equal(activeInput.dataset.committed, 'true', 'non-composing Enter with keyCode=229 must commit the active editor');
  assert.equal(rows[0].memo, '테스트');

  // 4. handleSelectedTextCellEnter recognizes Process + code Enter / keyCode 13
  app.activeCell = { rowIdx: 0, colKey: 'memo' };
  let opened = 0;
  app.startInlineEdit = () => { opened++; };
  assert.equal(app.handleSelectedTextCellEnter({
    key: 'Process', code: '', keyCode: 13, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false,
    preventDefault() {}, stopPropagation() {},
  }), true, 'handleSelectedTextCellEnter must recognize Process/keyCode 13');
  assert.equal(opened, 1);
});

test('v524: direct typing on focused sheet captures first char and arrow keys recover from toolbar button focus', () => {
  const doc = {
    body: null,
    activeElement: null,
    documentElement: { classList: { contains: () => false } },
    createElement(tag) { return makeElement(tag, doc); },
    getElementById: () => null,
    querySelector: (sel) => sel.includes('[data-row="0"][data-col="memo"]') ? cellMemo : null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  doc.body = makeElement('body', doc);
  const sheet = makeElement('div', doc);
  sheet.isConnected = true;
  sheet.focus = () => { doc.activeElement = sheet; };
  const cellMemo = makeElement('td', doc);
  cellMemo.dataset = { row: '0', col: 'memo', colIdx: '8' };
  cellMemo.isConnected = true;

  const ctx = vm.createContext({
    document: doc,
    window: { addEventListener() {}, removeEventListener() {}, getComputedStyle: () => ({ display: 'block' }) },
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0)', platform: 'Win32' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout, clearTimeout, Event: class { constructor(type, init) { Object.assign(this, { type, ...init }); } },
    console, Date, Math, Object, Array, String, Number, Boolean, Set, Map, JSON, RegExp, Error, Promise,
  });
  ctx.window.document = doc;
  vm.runInContext(source + '\nglobalThis.PTApp = PTApp;', ctx);
  const app = Object.create(ctx.PTApp.prototype);
  const rows = [{ no: '', gender: '', chartNo: '', name: '', part: '', prescription: '', extra: '', writer: '', memo: '이전값', specialNote: '' }];
  Object.assign(app, {
    currentDate: '2026-12-23',
    dataStore: { '2026-12-23': rows },
    elTableBody: { querySelector: (sel) => sel.includes('memo') || sel.includes('no') ? cellMemo : null, querySelectorAll: () => [] },
    elSheetContainer: sheet,
    elFormulaInput: makeElement('input', doc),
    elSearchInput: makeElement('input', doc),
    activeCell: { rowIdx: 0, colKey: 'memo' },
    getCurrentRows: () => rows,
    saveDataStore() {},
    debounceSaveDataStore() {},
    loadSearchHistory: async () => {},
    isKoreanPreferredColumn: () => true,
    usesNativeCellInput: () => true,
    getCellInputLanguage: () => 'kor',
    initMemoInput() {},
    refreshEditorTextColors() {},
    updateInlineAutocompletePreview() {},
    refreshNativeLanguagePreview() {},
    applyCellFormatting() {},
    renderColoredText() {},
    updateEditorTextColors() {},
    endNativeCellEditing() {},
    applyAutocompleteColor() {},
    applyCompoundPatientInput: () => false,
    closeAutocompleteMenu() {},
    isCellAutocompleteEnabled: () => false,
    isBlockingModalOpen: () => false,
    isSearchDialogOpen: () => false,
    ensureCurrentCellVisible() {},
  });

  // 1. Armed input exists without focus; typing 'a' on sheet must activate it and capture 'a'
  app.startInlineEdit(0, 'memo', cellMemo, true);
  doc.activeElement = sheet;
  app.handleGlobalKeyDown({
    type: 'keydown', key: 'a', code: 'KeyA', keyCode: 65,
    target: sheet, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false,
    isComposing: false, preventDefault() {}, stopPropagation() {},
  });
  const editor = cellMemo.querySelector('input');
  assert.equal(editor.classList.contains('is-armed'), false, 'direct typing on sheet must unlock an unfocused armed input');
  assert.equal(editor.value, 'a', 'direct typing on sheet must preserve the first typed character');

  // 2. activeCell is null and focus is on a toolbar button -> arrow key recovers to a fallback cell
  const toolbarBtn = makeElement('button', doc);
  toolbarBtn.matches = () => false;
  toolbarBtn.closest = () => null;
  doc.activeElement = toolbarBtn;
  app.activeCell = null;
  app.crossDateSelection = null;
  app.selectedRowRange = null;
  app.selectedRowIdx = 0;
  app.selectedColKey = 'memo';
  let recovered = null;
  app.selectCell = (r, c) => { recovered = { r, c }; };
  app.handleGlobalKeyDown({
    type: 'keydown', key: 'ArrowDown', code: 'ArrowDown', keyCode: 40,
    target: toolbarBtn, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false,
    preventDefault() {}, stopPropagation() {},
  });
  assert.deepEqual(recovered, { r: 0, c: 'memo' }, 'arrow key from toolbar button must recover sheet cell selection when activeCell is null');
});

test('name cell never overwrites 1 alternating Korean/English char when focus is stuck on body or forced-correction 1-jamo rules exist, and clears stale inert / highlight brush click blocks', () => {
  const docListeners = new Map();
  const sheetListeners = new Map();
  const workspace = { inert: true };
  const appShell = { inert: true, contains: () => false };
  const doc = {
    activeElement: null,
    hidden: false,
    visibilityState: 'visible',
    hasFocus: () => true,
    documentElement: { classList: { contains: () => false } },
    querySelector: (sel) => {
      if (sel === '.excel-app') return appShell;
      if (sel.includes('data-col="name"')) return cellName;
      if (sel.includes('data-col="part"')) return cellPart;
      return null;
    },
    querySelectorAll: (sel) => {
      if (sel.includes('.excel-workspace')) return [workspace];
      return [];
    },
    getElementById: () => null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener() {},
  };
  doc.body = makeElement('body', doc);
  doc.body.style = { cursor: '', userSelect: '' };
  doc.createElement = (tag) => {
    const el = makeElement(tag, doc);
    const origFocus = el.focus.bind(el);
    el.focus = (opts) => {
      // Simulate real Chromium inert behavior: focus() is a no-op while workspace.inert === true
      if (workspace.inert || appShell.inert) return;
      origFocus(opts);
    };
    return el;
  };

  const sheet = makeElement('div', doc);
  sheet.id = 'sheetContainer';
  sheet.contains = (target) => target === sheet || target === cellName || target === cellPart;
  sheet.addEventListener = (type, fn) => {
    if (!sheetListeners.has(type)) sheetListeners.set(type, []);
    sheetListeners.get(type).push(fn);
  };
  const origSheetFocus = sheet.focus.bind(sheet);
  sheet.focus = (opts) => {
    if (workspace.inert || appShell.inert) return;
    origSheetFocus(opts);
  };

  const makeCell = (row, col) => {
    const cell = makeElement('td', doc);
    cell.dataset.row = String(row);
    cell.dataset.col = col;
    cell.classList.add('excel-cell');
    cell.closest = (sel) => (sel.includes('.excel-cell') || sel.includes('td.excel-cell')) ? cell : (sel === '#sheetContainer' ? sheet : null);
    const origAppend = cell.appendChild.bind(cell);
    cell.appendChild = (child) => {
      const res = origAppend(child);
      child.parentElement = cell;
      child.isConnected = true;
      child.matches = (sel) => sel.includes('.cell-input-element') && (!sel.includes(':not(.is-armed)') || !child.classList.contains('is-armed'));
      child.closest = (sel) => sel.includes('.excel-cell') ? cell : (sel === '#sheetContainer' ? sheet : null);
      child.remove = () => {
        child.isConnected = false;
        const idx = cell.children.indexOf(child);
        if (idx >= 0) cell.children.splice(idx, 1);
      };
      return res;
    };
    cell.querySelector = (sel) => {
      if (sel.startsWith('input')) {
        return cell.children.find(c => {
          if (c.tagName !== 'INPUT') return false;
          if (sel.includes(':not(.is-armed)') && c.classList.contains('is-armed')) return false;
          if (sel.includes(':not([data-committed="true"])') && c.dataset.committed === 'true') return false;
          return true;
        }) || null;
      }
      return null;
    };
    cell.querySelectorAll = (sel) => {
      if (sel === 'input[data-committed="true"]') {
        return cell.children.filter(c => c.tagName === 'INPUT' && c.dataset.committed === 'true');
      }
      return [];
    };
    return cell;
  };
  const cellName = makeCell(0, 'name');
  const cellPart = makeCell(0, 'part');

  const storage = new Map();
  const ctx = vm.createContext({
    document: doc,
    window: { addEventListener() {}, removeEventListener() {}, getComputedStyle: () => ({ display: 'block', font: '13px sans-serif', letterSpacing: '0px', paddingLeft: '0', paddingRight: '0', textAlign: 'left' }) },
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0)', platform: 'Win32' },
    NodeFilter: { SHOW_TEXT: 4 },
    localStorage: {
      getItem: (k) => storage.has(k) ? storage.get(k) : null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout, clearTimeout, Event: class { constructor(type, init) { Object.assign(this, { type, ...init }); } },
    console, Date, Math, Object, Array, String, Number, Boolean, Set, Map, WeakMap, JSON, RegExp, Error, Promise,
    encodeURIComponent, decodeURIComponent, parseFloat, isNaN, isFinite,
  });
  ctx.window.document = doc;
  vm.runInContext(source + '\nglobalThis.PTApp = PTApp;', ctx);
  const app = Object.create(ctx.PTApp.prototype);
  const rows = [{ no: '1', gender: '', chartNo: '', name: '', part: '허리', prescription: '', extra: '', writer: '', memo: '', specialNote: '' }];
  Object.assign(app, {
    _recordsRestorePending: false,
    currentDate: '2026-12-23',
    dataStore: { '2026-12-23': rows },
    elTableBody: {
      contains: (el) => el === cellName || el === cellPart,
      querySelector: (sel) => sel.includes('name') ? cellName : (sel.includes('part') ? cellPart : null),
      querySelectorAll: () => [],
    },
    elSheetContainer: sheet,
    elFormulaInput: makeElement('input', doc),
    elSearchInput: makeElement('input', doc),
    activeCell: { rowIdx: 0, colKey: 'name' },
    getCurrentRows: () => rows,
    saveDataStore() {},
    debounceSaveDataStore() {},
    loadSearchHistory: async () => {},
    initMemoInput() {},
    refreshEditorTextColors() {},
    updateInlineAutocompletePreview() {},
    refreshNativeLanguagePreview() {},
    applyCellFormatting() {},
    renderColoredText() {},
    updateEditorTextColors() {},
    endNativeCellEditing() {},
    applyAutocompleteColor() {},
    applyCompoundPatientInput: () => false,
    closeAutocompleteMenu() {},
    isCellAutocompleteEnabled: () => false,
    isBlockingModalOpen: () => false,
    isSearchDialogOpen: () => false,
    ensureCurrentCellVisible() {},
    rememberPatientSearchDraft() {},
  });

  // Register global 1-jamo PT abbreviation rules (ㄱ -> R, ㅅ -> T, ㄹ -> L) that triggered 1-char Korean/English alternation
  app.setForcedCorrection('*', 'ㄱ', 'R');
  app.setForcedCorrection('*', 'ㅅ', 'T');
  app.setForcedCorrection('*', 'ㄹ', 'L');
  app.highlightBrushColor = '#ffff00';

  // Case A: Stale workspace.inert = true AND highlightBrushColor active when user starts typing '김수' (r l a t n) from document.body
  doc.activeElement = doc.body;
  for (const [key, code, keyCode] of [['r', 'KeyR', 82], ['l', 'KeyL', 76], ['a', 'KeyA', 65], ['t', 'KeyT', 84], ['n', 'KeyN', 78]]) {
    const target = doc.activeElement || doc.body;
    const ev = {
      type: 'keydown', key, code, keyCode,
      target, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false,
      isComposing: false, cancelable: true,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this._stopped = true; },
      stopImmediatePropagation() {},
    };
    if (target.tagName === 'INPUT') {
      target.dispatchEvent(ev);
      if (!ev._stopped) app.handleGlobalKeyDown(ev);
    } else {
      app.handleGlobalKeyDown(ev);
    }
  }
  const editor = cellName.querySelector('input');
  assert.equal(workspace.inert, false, 'typing must automatically clear stale workspace.inert when _recordsRestorePending is false');
  assert.equal(appShell.inert, false, 'typing must automatically clear stale .excel-app.inert');
  assert.equal(app.highlightBrushColor, null, 'typing must cancel highlight brush mode so cells are clickable again');
  assert.equal(editor.value, '김수', 'focused name typing with global 1-jamo rules must compose 김수 without alternating R/ㅣ/ㅁ/T/ㅜ');

  // Case B: Even if an OS/webview refuses focus() permanently (activeElement forced to remain document.body on every key),
  // consecutive keys in name cell must compose & append '홍길' (g h d r l f) instead of overwriting 1 character in place,
  // and Backspace must delete 1 jamo ('홍길' -> '홍기') instead of wiping the cell!
  editor.focus = () => {};
  const origCreate = doc.createElement;
  doc.createElement = (tag) => {
    const el = origCreate(tag);
    if (tag === 'input') el.focus = () => {};
    return el;
  };
  cellName.children.length = 0;
  rows[0].name = '이전이름';
  doc.activeElement = doc.body;
  for (const [key, code, keyCode] of [['g', 'KeyG', 71], ['h', 'KeyH', 72], ['d', 'KeyD', 68], ['r', 'KeyR', 82], ['l', 'KeyL', 76], ['f', 'KeyF', 70]]) {
    app.handleGlobalKeyDown({
      type: 'keydown', key, code, keyCode,
      target: doc.body, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false,
      isComposing: false, cancelable: true,
      preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {},
    });
  }
  const unfocusedEditor = cellName.querySelector('input');
  assert.equal(unfocusedEditor.value, '홍길', 'even when activeElement stays on document.body, consecutive keys must compose 홍길 instead of 1-char overwrite');
  app.handleGlobalKeyDown({
    type: 'keydown', key: 'Backspace', code: 'Backspace', keyCode: 8,
    target: doc.body, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false,
    isComposing: false, cancelable: true,
    preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {},
  });
  assert.equal(unfocusedEditor.value, '홍기', 'Backspace while editing with focus on body must edit the last jamo instead of clearing the whole cell');
  doc.createElement = origCreate;

  // Case C: Highlight brush mode must not trap clicks on empty cells or single clicks without drag
  app.initHighlightBrush();
  let selectedTarget = null;
  app.selectCell = (r, c) => { selectedTarget = { r, c }; };
  rows[0].name = '';
  app.setHighlightBrush('#ffff00');
  for (const fn of sheetListeners.get('pointerdown') || []) {
    fn({ type: 'pointerdown', button: 0, pointerId: 1, clientX: 20, target: cellName, preventDefault() {}, stopImmediatePropagation() {} });
  }
  assert.equal(app.highlightBrushColor, null, 'clicking an empty cell in highlight brush mode must exit brush mode instead of trapping clicks');
  assert.deepEqual(selectedTarget, { r: 0, c: 'name' }, 'clicking an empty cell in highlight brush mode must select that cell');
});

test('v526: prevent armed/gender/paste focus drops to body and avoid main-thread stalls', async () => {
  // 1. Gender dropdown prevents mousedown blur and closeGenderDropdown recovers focus from body
  const makeEl = (tag) => {
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      _className: '',
      get className() { return this._className; },
      set className(v) {
        this._className = String(v || '');
        this.classList._set = new Set(this._className.split(/\s+/).filter(Boolean));
      },
      textContent: '',
      style: {},
      dataset: {},
      children: [],
      listeners: new Map(),
      isConnected: true,
      classList: {
        _set: new Set(),
        add(...cs) { cs.forEach(c => this._set.add(c)); },
        remove(...cs) { cs.forEach(c => this._set.delete(c)); },
        contains(c) { return this._set.has(c); },
        toggle(c, f) { if (f === undefined) f = !this._set.has(c); if (f) this._set.add(c); else this._set.delete(c); return f; },
      },
      addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, []); this.listeners.get(t).push(fn); },
      removeEventListener(t, fn) { const arr = this.listeners.get(t); if (arr) this.listeners.set(t, arr.filter(x => x !== fn)); },
      dispatchEvent(ev) { for (const fn of this.listeners.get(ev.type) || []) fn(ev); },
      appendChild(c) { c.parentElement = this; this.children.push(c); return c; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      getBoundingClientRect: () => ({ left: 10, top: 10, right: 80, bottom: 30, width: 70, height: 20 }),
      getClientRects: () => [{ left: 10, top: 10, width: 70, height: 20 }],
      setAttribute() {},
      remove() { this.isConnected = false; if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(c => c !== this); },
      contains(target) { return target === this || this.children.some(c => c.contains?.(target)); },
      focus() { doc.activeElement = this; },
      blur() {
        const prev = doc.activeElement;
        if (prev === this) doc.activeElement = doc.body;
        this.dispatchEvent({ type: 'blur', target: this, relatedTarget: null });
      },
      setSelectionRange() {},
      matches(sel) {
        if (sel.includes('.cell-input-element')) return this.classList.contains('cell-input-element');
        return false;
      },
    };
    return el;
  };
  let menuNode = null;
  const doc = {
    body: makeEl('body'),
    documentElement: makeEl('html'),
    visibilityState: 'visible',
    hasFocus: () => true,
    activeElement: null,
    createElement: makeEl,
    addEventListener() {},
    removeEventListener() {},
    getElementById: (id) => id === 'genderPickerMenu' ? menuNode : null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  doc.activeElement = doc.body;
  doc.body.appendChild = (c) => { if (c.id === 'genderPickerMenu') menuNode = c; c.parentElement = doc.body; doc.body.children.push(c); return c; };
  const context = vm.createContext({
    document: doc,
    window: { innerWidth: 1024, innerHeight: 768, addEventListener() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout: (fn) => { return 1; },
    clearTimeout() {},
    navigator: { platform: 'Win32', userAgent: 'Windows NT', clipboard: { readText: () => new Promise(() => {}) } },
    Event: class { constructor(type, opts) { Object.assign(this, { type }, opts); } },
  });
  vm.runInContext(source + '\nglobalThis.App = PTApp;', context);
  const app = Object.create(context.App.prototype);
  app.currentDate = '2026-12-26';
  app.dataStore = { '2026-12-26': [{ gender: '', name: '' }] };
  app.elSheetContainer = makeEl('div');
  app.elFormulaInput = makeEl('input');
  app.elTableBody = makeEl('tbody');
  app.activeCell = { rowIdx: 0, colKey: 'gender' };
  app.isBlockingModalOpen = () => false;
  app.isSearchDialogOpen = () => false;
  app.getCurrentRows = () => app.dataStore[app.currentDate];
  const genderCell = makeEl('td');
  genderCell.dataset = { row: '0', col: 'gender' };
  app.openGenderDropdown(0, genderCell, genderCell);
  assert.ok(menuNode, 'gender picker menu should be mounted');
  let prevented = false;
  menuNode.dispatchEvent({ type: 'mousedown', preventDefault() { prevented = true; } });
  assert.equal(prevented, true, 'gender picker mousedown must preventDefault to keep sheet focus');
  doc.activeElement = doc.body;
  let focusedCalls = 0;
  app.focusSelectedCellEditor = () => { focusedCalls++; doc.activeElement = app.elSheetContainer; };
  app.closeGenderDropdown();
  assert.equal(focusedCalls, 1, 'closeGenderDropdown must restore focus when focus dropped to body');

  // 2. Armed input blur recovers sheet focus only when window is focused and no modal is open
  const nameCell = makeEl('td');
  nameCell.dataset = { row: '0', col: 'name' };
  app.elTableBody.querySelector = () => nameCell;
  app.activeCell = { rowIdx: 0, colKey: 'name' };
  app.isKoreanPreferredColumn = () => false;
  app.refreshEditorTextColors = () => {};
  app.updateInlineAutocompletePreview = () => {};
  app.refreshNativeLanguagePreview = () => {};
  app.startInlineEdit(0, 'name', nameCell, true);
  const armed = nameCell.children[0];
  assert.ok(armed.classList.contains('is-armed'));
  doc.activeElement = armed;
  armed.blur();
  assert.equal(doc.activeElement, app.elSheetContainer, 'armed blur with no relatedTarget must return focus to sheetContainer');

  app.startInlineEdit(0, 'name', nameCell, true);
  const armed2 = nameCell.children[0];
  doc.hasFocus = () => false;
  doc.activeElement = armed2;
  armed2.blur();
  assert.equal(doc.activeElement, doc.body, 'armed blur during window blur must NOT reclaim focus');
  doc.hasFocus = () => true;

  // 3. Async pasteSelection keeps focus on sheetContainer while waiting for clipboard
  app.getHistoryNoteRange = () => null;
  app.capturePasteTarget = () => ({});
  app.isPasteTargetCurrent = () => false;
  app.readClipboardForPaste = () => new Promise(() => {});
  const liveInput = makeEl('input');
  liveInput.classList.add('cell-input-element');
  doc.activeElement = liveInput;
  void app.pasteSelection(undefined);
  assert.equal(doc.activeElement, app.elSheetContainer, 'pasteSelection must focus sheetContainer while awaiting clipboard');

  // 4. serializeRecordStore caches unchanged past dates and reflects currentDate & dirty past date updates
  const store = {};
  for (let i = 1; i <= 8; i++) store[`2026-12-0${i}`] = [{ name: `환자${i}`, memo: `m${i}` }];
  app.dataStore = store;
  app.currentDate = '2026-12-08';
  app.pendingSyncDates = new Set();
  app.activePushes = new Map();
  assert.equal(app.serializeRecordStore(store), JSON.stringify(store));
  store['2026-12-08'][0].memo = 'updated-today';
  assert.equal(app.serializeRecordStore(store), JSON.stringify(store));
  store['2026-12-02'][0].memo = 'updated-past';
  app.markRecordStoreDateDirty('2026-12-02');
  assert.equal(app.serializeRecordStore(store), JSON.stringify(store));

  // 5. persistSyncBaselines skips stringify & disk write for unchanged Map reference entries
  let baselineWrites = 0;
  let stringifyCalls = 0;
  const origStringify = vm.runInContext('JSON.stringify', context);
  context._countStringify = () => { stringifyCalls++; };
  vm.runInContext('JSON.stringify = function(v) { globalThis._countStringify(); return globalThis._origStringify(v); };', Object.assign(context, { _origStringify: origStringify }));
  app.syncBaselines = new Map([['2026-12-08', [{ name: '김' }]]]);
  app._baselinesOnDisk = true;
  const baselineDisk = new Map();
  app.syncBaselineDisk = async (v) => { if (v !== undefined) { baselineWrites++; baselineDisk.set('b', v); } return baselineDisk.get('b'); };
  await app.persistSyncBaselines(app.syncBaselines);
  assert.equal(baselineWrites, 1);
  stringifyCalls = 0;
  await app.persistSyncBaselines(app.syncBaselines);
  assert.equal(baselineWrites, 1);
  assert.equal(stringifyCalls, 0, 'unchanged baselines Map must return early without JSON.stringify');
  vm.runInContext('JSON.stringify = globalThis._origStringify;', context);

  // 6. mergeCloudRows uses isSameCellValue equivalence without stringifying unchanged objects
  const baseRows = [{ name: '김', _textStyles: { name: { fontWeight: 700, underline: { style: 'single', color: '#000' } } } }];
  const localRows = [{ name: '김', _textStyles: { name: { underline: { color: '#000', style: 'single' }, fontWeight: 700 } } }];
  const remoteRows = [{ name: '김', memo: '원격추가', _textStyles: { name: { fontWeight: 700, underline: { style: 'single', color: '#000' } } } }];
  const merged = app.mergeCloudRows(baseRows, localRows, remoteRows, { readOnly: true });
  assert.equal(merged[0].memo, '원격추가');
  assert.equal(merged[0], remoteRows[0], 'readOnly mergeCloudRows must reuse remote row object when logically equal');

  // 7. App-level _autocompleteHistoryCache shares values/sources/formatVariants across new editors and clears on invalidateAutocompleteHistory
  app.cloudSearchHistory = { '2026-12-01': [{ name: '이전환자', part: '허리' }] };
  app.autocompleteHistoryGeneration = 0;
  const ed1 = makeEl('input');
  ed1.className = 'cell-input-element';
  doc.activeElement = ed1;
  const snap1 = app.getAutocompleteSearchSnapshot();
  const ed2 = makeEl('input');
  ed2.className = 'cell-input-element';
  doc.activeElement = ed2;
  const snap2 = app.getAutocompleteSearchSnapshot();
  assert.notEqual(snap1, snap2, 'each new editor still receives its own snapshot wrapper');
  assert.equal(snap1.values, snap2.values, 'past-date values cache must be shared across editors');
  assert.equal(snap1.sources, snap2.sources, 'past-date sources cache must be shared across editors');
  assert.equal(snap1.formatVariants, snap2.formatVariants, 'past-date formatVariants cache must be shared across editors');
  app.invalidateAutocompleteHistory();
  const snap3 = app.getAutocompleteSearchSnapshot();
  assert.notEqual(snap3.values, snap1.values, 'invalidateAutocompleteHistory must drop shared cache');
});










