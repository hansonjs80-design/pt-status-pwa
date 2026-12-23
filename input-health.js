// Only fixed labels, booleans and bounded numbers may cross the diagnostics boundary.
// Never serialize a DOM event, error message, stack, search term or record.
class PTInputHealth {
  static key = 'PT_INPUT_DIAGNOSTICS_V1';
  static limit = 30;
  static columns = ['no','gender','chartNo','name','part','prescription','extra','writer','memo','specialNote'];
  static reasons = {
    error:'화면 오류', rejection:'비동기 오류', slow:'화면 응답 지연', search:'검색 처리 오류',
    lost:'셀 포커스 이탈', restored:'셀 포커스 복구', manual:'수동 복구', storage:'기기 저장 오류'
  };

  static sanitize(item) {
    if (!item || !Object.hasOwn(this.reasons, item.reason) || typeof item.reason !== 'string' ||
        !Number.isSafeInteger(item.at) || item.at <= 0 || item.at > 8640000000000000) return null;
    const number = (n, max) => Number.isInteger(n) && n >= 0 && n <= max ? n : 0;
    return {
      at:item.at, reason:item.reason, version:number(item.version, 999999),
      row:number(item.row, 100000), col:this.columns.includes(item.col) ? item.col : '-',
      focus:['sheet','armed','editing','search','body','other'].includes(item.focus) ? item.focus : 'other',
      composing:item.composing === true, guarded:item.guarded === true, search:item.search === true,
      suggestions:item.suggestions === true, pulling:item.pulling === true, pushing:item.pushing === true,
      pending:item.pending === true, delay:number(item.delay, 60000),
      source:['cell-editor','app','sheet-keyboard','patient-search-dialog','cloud-sync','app-events','table-view','autocomplete','input-health'].includes(item.source) ? item.source : '-',
      line:number(item.line, 100000)
    };
  }

  constructor(app) {
    this.app = app;
    this.entries = [];
    this.temporary = false;
    try {
      const saved = sessionStorage.getItem(PTInputHealth.key);
      if (saved && saved.length < 32000) {
        const entries = JSON.parse(saved);
        if (Array.isArray(entries)) this.entries = entries.slice(-PTInputHealth.limit).map(x => PTInputHealth.sanitize(x)).filter(Boolean);
      }
    } catch (_) { this.temporary = true; }
  }

  persist() {
    try {
      if (this.entries.length) sessionStorage.setItem(PTInputHealth.key, JSON.stringify(this.entries));
      else sessionStorage.removeItem(PTInputHealth.key);
      this.temporary = false;
    } catch (_) { this.temporary = true; }
  }

  record(reason, delay = 0, source = '-', line = 0) {
    try {
      if (document.documentElement.classList.contains('clinic-locked')) return;
      const app = this.app, el = document.activeElement, at = Date.now();
      const last = this.entries.at(-1);
      if (last?.reason === reason && at - last.at < 1000 && at >= last.at) return;
      const cell = el?.matches?.('.cell-input-element');
      const entry = PTInputHealth.sanitize({
        at, reason, delay, source, line, version:Number(app.appVersion?.slice(1)),
        row:app.activeCell?.rowIdx + 1, col:app.activeCell?.colKey,
        focus:el === document.body ? 'body' : el === app.elSheetContainer ? 'sheet' :
          el === app.elSearchPromptInput ? 'search' : cell ? (el.classList.contains('is-armed') ? 'armed' : 'editing') : 'other',
        composing:el?.dataset?.nativeComposing === 'true' || el?.dataset?.composing === 'true',
        guarded:el?.dataset?.navigationInputGuard === 'true' || !!app.guardNextCellInput,
        search:app.isSearchDialogOpen?.(), suggestions:!!app.autocompleteState,
        pulling:app.activePulls?.has(app.currentDate), pushing:app.activePushes?.has(app.currentDate),
        pending:app.pendingSyncDates?.has(app.currentDate)
      });
      if (!entry) return;
      this.entries.push(entry);
      if (this.entries.length > PTInputHealth.limit) this.entries.shift();
      this.persist();
      this.remote?.enqueue(entry);
    } catch (_) { /* Diagnostics must never interfere with input. */ }
  }

  // Never replace an editor or interrupt an IME. Only recover the same single
  // selection if focus was lost to the page, not a later user action.
  recover(selected, date, manual = false) {
    const app = this.app, focused = document.activeElement;
    if (document.hidden || !document.hasFocus() || app._recordsRestorePending ||
        document.documentElement.classList.contains('clinic-locked') ||
        date !== app.currentDate || selected !== app.activeCell ||
        (focused !== document.body && focused !== app.elSheetContainer)) return false;
    app.clearStaleWorkspaceInert?.();
    if (manual && app.highlightBrushColor) app.setHighlightBrush?.(null);
    if (app.elSearchPromptModal?.style.display === 'flex') {
      const input = app.elSearchPromptInput;
      if (!input?.isConnected || !input.getClientRects().length || app.isBlockingModalOpen(app.elSearchPromptModal)) return false;
      input.focus({preventScroll:true});
      if (document.activeElement !== input) return false;
    } else {
      const hasMultiSelection = Boolean(
        app.selectedCellSet || app.crossDateSelection || app.selectedColumnRange || app.selectedRowRange ||
        (app.selectedRange && (app.selectedRange.minRow !== app.selectedRange.maxRow ||
          app.selectedRange.minCol !== app.selectedRange.maxCol))
      );
      if (hasMultiSelection) {
        if (!manual && focused === document.body && !app._isPasting &&
            !app.isCellInteractionActive() && !app.isBlockingModalOpen() &&
            !app.elTableBody.querySelector('.cell-input-element:not(.is-armed):not([data-committed="true"])')) {
          app.elSheetContainer?.focus?.({preventScroll:true});
          if (document.activeElement !== app.elSheetContainer) return false;
          this.record('restored');
          return true;
        }
        return false;
      }
      if (!selected || !PTInputHealth.columns.includes(selected.colKey) ||
          app._isPasting || app.isCellInteractionActive() || app.isBlockingModalOpen()) return false;
      const ownCell = app.elTableBody.querySelector(`[data-row="${selected.rowIdx}"][data-col="${selected.colKey}"]`);
      const ownActiveEditor = ownCell?.querySelector?.('.cell-input-element:not(.is-armed):not([data-committed="true"])') ||
        ownCell?.querySelector?.('input:not(.is-armed):not([data-committed="true"])');
      if (ownActiveEditor && ownActiveEditor.isConnected !== false &&
          !ownActiveEditor.classList?.contains?.('is-armed') &&
          ownActiveEditor.dataset?.committed !== 'true') {
        ownActiveEditor.focus({preventScroll:true});
        if (document.activeElement !== ownActiveEditor) return false;
        this.record(manual ? 'manual' : 'restored');
        return true;
      }
      if (app.elTableBody.querySelector('.cell-input-element:not(.is-armed):not([data-committed="true"])')) return false;
      if (app.autocompleteState && !app.autocompleteState.input?.isConnected) app.closeAutocompleteMenu();
      if (app.autocompleteState) return false;
      if (manual) {
        app.clearEditorNavigationHandoff();
        app.guardNextCellInput = false;
        app.directHistorySearchKeyHeld = false;
        app.historyApplyBlockedKey = null;
        app.cancelSheetPointerInteraction();
      }
      if (selected.colKey === 'gender') {
        app.elSheetContainer.focus({preventScroll:true});
        if (document.activeElement !== app.elSheetContainer) return false;
      } else {
        app.restoreSelectedCellInput({...selected, date, armed:true});
        const cell = document.activeElement?.closest?.('.excel-cell');
        if (!cell || cell.dataset.col !== selected.colKey || Number(cell.dataset.row) !== selected.rowIdx) return false;
      }
    }
    this.record(manual ? 'manual' : 'restored');
    return true;
  }

  checkFocus() {
    const app = this.app, selected = app.activeCell, date = app.currentDate;
    const prompt = app.isSearchDialogOpen(), request = app.searchPromptRequestId;
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      if (prompt !== app.isSearchDialogOpen() || request !== app.searchPromptRequestId ||
          selected !== app.activeCell || date !== app.currentDate ||
          document.hidden || !document.hasFocus() || document.activeElement !== document.body) return;
      const hasAnySelection = Boolean(selected || app.crossDateSelection || app.selectedRowRange ||
        app.selectedColumnRange || app.selectedRange || app.selectedCellSet);
      if (!prompt && (!hasAnySelection || app.isBlockingModalOpen())) return;
      this.record('lost');
      try { this.recover(selected, date); } catch (_) { this.record('error'); }
    });
  }

  start() {
    if (this.started) return;
    this.started = true;
    if (typeof PTRemoteDiagnostics !== 'undefined') {
      this.remote = new PTRemoteDiagnostics();
      this.remote.start();
    }
    // Armed inputs remove themselves on blur, before focusout can bubble.
    document.addEventListener('blur', event => {
      if (!event.relatedTarget && (event.target === this.app.elSearchPromptInput ||
          event.target?.matches?.('.cell-input-element'))) this.checkFocus();
    }, true);
    document.addEventListener('mouseup', () => {
      if (document.activeElement === document.body && !this.app.isBlockingModalOpen?.()) this.checkFocus();
    }, true);
    document.addEventListener('keydown', () => {
      if (document.activeElement === document.body && !this.app.isBlockingModalOpen?.()) this.checkFocus();
    }, true);
    document.addEventListener('close', event => {
      if (event.target?.tagName === 'DIALOG') this.checkFocus();
    }, true);
    window.addEventListener('error', event => {
      const file = String(event.filename || '').split('/').pop().split('?')[0].replace(/\.js$/, '');
      this.record('error', 0, file, event.lineno);
      this.checkFocus();
    });
    window.addEventListener('unhandledrejection', () => { this.record('rejection'); this.checkFocus(); });
    if (window.PerformanceObserver?.supportedEntryTypes?.includes('longtask')) {
      this.observer = new PerformanceObserver(list => {
        if (document.hidden) return;
        for (const task of list.getEntries()) {
          if (task.duration >= 500) this.record('slow', Math.min(60000, Math.round(task.duration)));
        }
      });
      this.observer.observe({type:'longtask'});
    }
  }

  bind(panel) {
    this.remote?.bind(panel);
    const area = panel.querySelector('[data-input-report]');
    const message = panel.querySelector('[data-input-message]');
    const refresh = () => {
      area.value = this.entries.slice().reverse().map(entry => {
        const {at,reason,...state} = entry;
        return new Date(at).toLocaleString('ko-KR') + ' ' + PTInputHealth.reasons[reason] + '\n' + JSON.stringify(state);
      }).join('\n\n');
      message.textContent = this.temporary ? '탭 저장소 접근 실패 · 현재 화면에서만 확인할 수 있습니다.' :
        this.entries.length ? '최근 ' + this.entries.length + '건' : '기록된 문제가 없습니다.';
    };
    panel.querySelector('[data-input-recover]').onclick = () => {
      const app = this.app, selected = app.activeCell, date = app.currentDate;
      if (!selected || app.crossDateSelection || app.selectedCellSet || app.selectedRowRange || app.selectedColumnRange ||
          (app.selectedRange && (app.selectedRange.minRow !== app.selectedRange.maxRow ||
            app.selectedRange.minCol !== app.selectedRange.maxCol))) {
        message.textContent = '먼저 표에서 입력할 셀 하나를 선택해 주세요.';
        return;
      }
      panel.closest('dialog').close();
      if (document.activeElement === window.ptLocalTools?.button) document.activeElement.blur();
      if (!this.recover(selected, date, true) && !app.isEditingCell()) {
        app.showSaveIndicator('입력할 셀을 다시 선택해 주세요.', true);
      }
    };
    panel.querySelector('[data-input-refresh]').onclick = refresh;
    panel.querySelector('[data-input-clear]').onclick = () => {
      this.entries.length = 0;
      this.persist();
      refresh();
      if (this.temporary) message.textContent = '탭 저장소에서 기록을 삭제하지 못했습니다.';
    };
    panel.querySelector('[data-input-copy]').onclick = async () => {
      refresh();
      if (!area.value) return;
      try { await navigator.clipboard.writeText(area.value); message.textContent = '입력 진단 기록을 복사했습니다.'; }
      catch (_) { area.focus(); area.select(); message.textContent = '선택한 진단 기록을 복사해 주세요.'; }
    };
    panel.querySelector('[data-input-details]').ontoggle = refresh;
    refresh();
  }
}
