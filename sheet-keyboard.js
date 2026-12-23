// Feature methods installed on PTApp before startup; state remains on the app instance.
class PTSheetKeyboard {
  // Resolve physical arrows only for sheet navigation, never for native caret movement.
  getSheetArrowKey(event) {
    const key = event.key;
    if (/^Arrow(Left|Up|Right|Down)$/.test(key)) return key;
    if (/^(Left|Up|Right|Down)$/.test(key)) return 'Arrow' + key;
    if (key && !['Process', 'Unidentified', 'Dead'].includes(key)) return null;
    if (/^Arrow(Left|Up|Right|Down)$/.test(event.code)) return event.code;
    return ['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'][(event.keyCode || event.which) - 37] || null;
  }

  handleNextNameCellShortcut(e) {
    if (this._recordsRestorePending || e.defaultPrevented || !(e.ctrlKey || e.metaKey) ||
        e.altKey || e.shiftKey || e.isComposing ||
        !(e.code === "KeyT" || String(e.key).toLowerCase() === "t")) return false;
    const target = e.target;
    if (target?.closest?.(".modal-overlay, dialog") || document.querySelector("dialog[open]") ||
        Array.from(document.querySelectorAll(".modal-overlay")).some(modal => modal.style.display && modal.style.display !== "none")) return false;
    if (target?.matches?.("input, textarea, select, [contenteditable='true']") &&
        !target.closest?.(".excel-cell") && target !== this.elFormulaInput && target !== this.elSearchInput) return false;
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return true;
    this.jumpToNextNameCell();
    return true;
  }

  jumpToNextNameCell() {
    // The shortcut and the corner toggle share the same commit, search exit,
    // selection and centered-scroll path.
    document.activeElement?.blur?.();
    if (this.elSearchInput?.value?.trim() || this.crossDateResults?.length) this.closeHistorySearch();
    this.closeAutocompleteMenu();
    this.hideContextMenu();
    const rows = this.getCurrentRows();
    const rowIdx = rows.findLastIndex(row => String(row?.name ?? "").trim()) + 1;
    const selector = `.excel-cell[data-row="${rowIdx}"][data-col="name"]`;
    let cell = this.elTableBody.querySelector(selector);
    if (!cell) {
      // getCurrentRows allocates trailing blank rows, including after a draft
      // fills the final rendered row. Materialize those rows before selecting.
      this.renderTable();
      cell = this.elTableBody.querySelector(selector);
    }
    if (!cell) return;
    cell.closest("tr").style.display = "";
    this.selectCell(rowIdx, "name", cell, false);
    this.elSheetContainer.focus({ preventScroll: true });
    this.ensureCurrentCellVisible(cell, { center: true });
  }

  getHorizontalContentEdge(row, startCol, direction, keys) {
    const filled = col => Boolean(String(row?.[keys[col]] ?? "").trim());
    let col = startCol;
    // Within a filled run, stop at its edge. From an edge/blank, find the next run.
    if (filled(col) && col + direction >= 0 && col + direction < keys.length && filled(col + direction)) {
      while (col + direction >= 0 && col + direction < keys.length && filled(col + direction)) col += direction;
    } else {
      do { col += direction; } while (col > 0 && col < keys.length - 1 && !filled(col));
    }
    return Math.max(0, Math.min(keys.length - 1, col));
  }

  jumpToHorizontalContentEdge(direction) {
    const keys = ["no", "gender", "chartNo", "name", "part", "prescription", "extra", "writer", "memo", "specialNote"];
    if (this.crossDateSelection) {
      const { endRow, endCol } = this.crossDateSelection;
      const col = this.isCrossDateRowSelected
        ? (direction < 0 ? 0 : 9)
        : this.getHorizontalContentEdge(this.crossDateResults[endRow], endCol, direction, keys.slice(0, 10));
      this.isCrossDateRowSelected = false;
      this.selectCrossDateCell(endRow, col, false);
      this.elTableBody.querySelector(`[data-cross-idx="${endRow}"][data-cross-col-idx="${col}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
      return true;
    }
    // Row-header/Ctrl+A selection has no activeCell. Collapse it to the
    // requested data edge, excluding visit time and action columns.
    if (this.selectedRowRange) {
      const rowIdx = this.rowRangeEnd ?? this.selectedRowRange.minRow;
      this.navigateCell(rowIdx, direction < 0 ? "no" : "specialNote");
      return true;
    }
    if (!this.activeCell) return false;
    const { rowIdx, colKey } = this.activeCell;
    const col = this.getHorizontalContentEdge(this.getCurrentRows()[rowIdx], keys.indexOf(colKey), direction, keys);
    this.navigateCell(rowIdx, keys[col]);
    return true;
  }

  selectVerticalContent(e) {
    const key = ["Process", "Unidentified"].includes(e.key) ? e.code : e.key;
    if (!(e.ctrlKey || e.metaKey) || !e.shiftKey || e.altKey ||
        !["ArrowUp", "ArrowDown"].includes(key)) return false;
    const history = this.crossDateSelection;
    if (history ? this.isCrossDateRowSelected : !this.activeCell) return false;
    if (this.selectedCellSet) return false;
    const keys = ["no", "gender", "chartNo", "name", "part", "prescription", "extra", "writer", "memo", "specialNote", "visitTime"];
    const col = history ? history.startCol : keys.indexOf(this.activeCell.colKey);
    const anchor = history ? history.startRow : this.activeCell.rowIdx;
    const rows = history ? this.crossDateResults : this.getCurrentRows();
    if (!keys[col] || !rows?.[anchor]) return false;

    e.preventDefault();
    e.stopPropagation();
    const step = key === "ArrowDown" ? 1 : -1;
    let end = anchor;
    // Use the stored value, not textContent (e.g. the gender dropdown arrow).
    while (String(rows[end + step]?.[keys[col]] ?? "").trim()) end += step;
    this.horizontalSelectionMode = null;
    if (history) {
      this.selectCrossDateCell(end, col, true);
      this.elTableBody.querySelector(`[data-cross-idx="${end}"][data-cross-col-idx="${col}"]`)
        ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    } else {
      this.extendCellSelection(end, col);
      this.ensureCurrentCellVisible(this.elTableBody.querySelector(`[data-row="${end}"][data-col="${keys[col]}"]`));
    }
    return true;
  }

  rememberHorizontalSelection() {
    const history = Boolean(this.crossDateSelection);
    const range = history ? this.crossDateSelection : this.selectedRange;
    this.horizontalSelectionMode = range ? { history, signature: JSON.stringify(range) } : null;
  }

  adjustHorizontalSelection(e) {
    const mode = this.horizontalSelectionMode;
    if (!mode || !(e.ctrlKey || e.metaKey) || !e.shiftKey || e.altKey ||
        !["ArrowLeft", "ArrowRight"].includes(e.key)) return false;
    const history = Boolean(this.crossDateSelection);
    const range = history ? this.crossDateSelection : this.selectedRange;
    if (mode.history !== history || mode.signature !== JSON.stringify(range)) {
      this.horizontalSelectionMode = null; return false;
    }
    const anchor = history ? range.startCol : this.rangeStart.colIdx;
    const endpoint = history ? range.endCol : this.rangeEnd.colIdx;
    const col = Math.max(anchor, Math.min(9, endpoint + (e.key === "ArrowRight" ? 1 : -1)));
    if (history) this.selectCrossDateCell(range.endRow, col, true);
    else this.extendCellSelection(this.rangeEnd.rowIdx, col);
    this.rememberHorizontalSelection();
    e.preventDefault(); e.stopPropagation();
    return true;
  }

  collapseSelectedRowToEdge(e) {
    const effectiveKey = ["Process", "Unidentified"].includes(e.key) && e.code ? e.code : e.key;
    const plainArrow = !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey;
    const returnLeft = (e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && effectiveKey === "ArrowLeft";
    if (!["ArrowLeft", "ArrowRight"].includes(effectiveKey) || (!plainArrow && !returnLeft)) return false;
    const history = Boolean(this.crossDateSelection);
    const range = history ? this.crossDateSelection : this.selectedRange;
    if (!range || range.minRow !== range.maxRow || range.minCol === range.maxCol) return false;
    const rowIdx = range.minRow;
    const colIdx = effectiveKey === "ArrowRight" ? range.maxCol : range.minCol;
    const keys = ["no", "gender", "chartNo", "name", "part", "prescription", "extra", "writer", "memo", "specialNote", "visitTime"];
    const cell = this.elTableBody.querySelector(history
      ? `[data-cross-idx="${rowIdx}"][data-cross-col-idx="${colIdx}"]`
      : `[data-row="${rowIdx}"][data-col="${keys[colIdx]}"]`);
    if (!cell) return false;
    e.preventDefault();
    e.stopPropagation();
    if (history) {
      this.isCrossDateRowSelected = false;
      this.elTableBody.querySelectorAll(".cross-date-row-selected").forEach(row => row.classList.remove("cross-date-row-selected"));
      this.elTableBody.querySelectorAll(".cross-date-num").forEach(header => header.classList.remove("selected", "header-active"));
      this.selectCrossDateCell(rowIdx, colIdx);
    } else {
      this.selectCell(rowIdx, keys[colIdx], cell, false);
    }
    cell.scrollIntoView({ block: "nearest", inline: "nearest" });
    return true;
  }

  releaseHistorySearchKey(e) {
    const key = String(e.key || "").toLowerCase();
    const isModifier = ["control", "meta"].includes(key) ||
      ["ControlLeft", "ControlRight", "MetaLeft", "MetaRight"].includes(e.code);
    if (isModifier) {
      this.clipboardArrowModifierHandoff = false;
      this.pasteArrowModifierHandoffDate = null;
      this.searchPromptModifierHeld = false;
    }
    if (isModifier || ["f", "ㄹ"].includes(key) || e.code === "KeyF" || e.keyCode === 70) {
      // An IME may deliver the new query directly, without a typing keydown.
      if (this.elSearchPromptModal?.style?.display === "flex") this.clearSearchPromptInputGuard();
      this.directHistorySearchKeyHeld = false;
      this.directHistorySearchKeyHeldUntil = 0;
      if (this.historyApplyBlockedKey === "f") this.historyApplyBlockedKey = null;
    }
    if (key === this.historyApplyBlockedKey) this.historyApplyBlockedKey = null;
  }

  handleHistoryApplyShortcut(e) {
    const isEnter = e.key === "Enter" || e.code === "Enter" || e.code === "NumpadEnter" || e.keyCode === 13;
    if (e.defaultPrevented || (this.historyApplyBlockedKey === "enter" &&
        Date.now() - (this.historySearchEnterAt || 0) < 250)) return false;
    if (!this.crossDateSelection || !isEnter || e.repeat || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return false;
    const target = e.target;
    if (target?.closest?.("#searchPromptModal, .modal-overlay")) return false;
    // A read-only history formula field still belongs to the history selection.
    if (target?.matches?.("input, textarea, [contenteditable='true']") && target !== this.elFormulaInput) return false;
    if (target?.closest?.("button") && !target.closest(".history-apply-btn")) return false;
    const selection = this.crossDateSelection;
    if (!this.isCrossDateRowSelected && selection.minRow === selection.maxRow &&
        selection.minCol === 9 && selection.maxCol === 9) {
      const cell = this.elTableBody.querySelector(`[data-cross-idx="${selection.minRow}"][data-cross-col="specialNote"]`);
      if (cell) { e.preventDefault(); e.stopPropagation(); this.startHistoryNoteEdit(selection.minRow, cell); return true; }
    }
    const rowIndex = this.crossDateSelection.minRow;
    const source = this.crossDateResults?.[rowIndex];
    if (!source) return false;
    e.preventDefault();
    e.stopPropagation();
    this.historyApplyBlockedKey = null;
    const button = this.elTableBody.querySelector(`.cross-date-row[data-cross-idx="${rowIndex}"] .history-apply-btn`);
    // Use the actual Apply button action so click and keyboard cannot diverge.
    if (button?.click) button.click();
    else this.applyHistoryRow(source, { focusAppliedRow: true });
    return true;
  }

  matchesCtrlShortcut(e, letter, hangulChar = "") {
    if (!(e?.ctrlKey || e?.metaKey) || e.altKey) return false;
    const keyLower = String(e.key || "").toLowerCase();
    const code = `Key${letter.toUpperCase()}`;
    return keyLower === letter || e.code === code || (Boolean(hangulChar) && e.key === hangulChar);
  }

  schedulePasteFallback() {
    if (typeof setTimeout !== "function") return;
    if (this._pasteFallbackTimer) {
      clearTimeout(this._pasteFallbackTimer);
      this._pasteFallbackTimer = null;
    }
    // Ctrl/Cmd can still be down when the next arrow arrives, even before
    // the browser delivers paste (or when only the fallback will fire).
    this.clipboardArrowModifierHandoff = true;
    this.pasteArrowModifierHandoffDate = this.currentDate;
    const target = this.capturePasteTarget();
    this._pendingClipboardRead = null;
    this._pasteShortcutTarget = target;
    this._pasteFallbackTimer = setTimeout(() => {
      if (this._pasteShortcutTarget !== target) return;
      this._pasteFallbackTimer = null;
      this._pasteShortcutTarget = null;
      if (this._recordsRestorePending || this.isBlockingModalOpen?.() || !this.isPasteTargetCurrent(target)) return;
      const active = typeof document !== "undefined" ? document.activeElement : null;
      if (active?.matches?.("input, textarea, [contenteditable='true']") &&
          !active.matches?.(".cell-input-element") &&
          !this.isInactiveTextControl?.(active)) return;
      if (active?.matches?.(".cell-input-element:not(.is-armed)") &&
          !this.isInactiveTextControl?.(active)) return;
      if (this.crossDateSelection && !this.getHistoryNoteRange()) return;
      if (!this.crossDateSelection && !this.activeCell && !this.selectedRange &&
          this.selectedRowIdx === null && this.selectedColKey === null) return;
      void this.pasteSelection();
    }, 50);
  }

  handleClipboardArrowHandoff(e) {
    // During a fast V → Arrow → V cycle the *next* Ctrl/Cmd can arrive
    // just before the arrow, even after the previous modifier was released.
    const recent = this.recentPasteNavigation;
    if (['Control','Meta'].includes(e.key)) {
      if (!e.repeat) {
        this.clipboardArrowModifierHandoff = false;
        this.pasteArrowModifierHandoffDate = null;
        if (recent) recent.modifierAt = Date.now();
      }
      return false;
    }
    this.recentPasteNavigation = null;
    const effectiveArrow = ["Process", "Unidentified"].includes(e.key) && e.code ? e.code : e.key;
    if (e.shiftKey || e.altKey || !(e.ctrlKey || e.metaKey) ||
        !['ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(effectiveArrow)) return false;
    if (e.target !== this.elSheetContainer && !e.target?.closest?.('#sheetContainer')) return false;
    const held = this.clipboardArrowModifierHandoff && (
      this.clipboardSelection?.date === this.currentDate ||
      this.pasteArrowModifierHandoffDate === this.currentDate
    );
    if (!held) {
      // Only the first overlapping key at the unchanged single-cell destination
      // qualifies. Holding Ctrl/Cmd deliberately still jumps to the data edge.
      const now = Date.now();
      if (!recent || recent.cell !== this.activeCell || recent.date !== this.currentDate ||
          recent.modifierAt == null || now - recent.modifierAt > 120 || now - recent.at > 500 ||
          this.crossDateSelection || this.selectedCellSet || this.isEditingCell?.()) return false;
      this.clipboardArrowModifierHandoff = true;
      this.pasteArrowModifierHandoffDate = this.currentDate;
    }
    e.preventDefault(); e.stopPropagation();
    this.elSheetContainer.dispatchEvent(new KeyboardEvent('keydown', {
      key: effectiveArrow, code: e.code || effectiveArrow, shiftKey: e.shiftKey, repeat: e.repeat,
      bubbles: true, cancelable: true,
    }));
    return true;
  }

  isInactiveTextControl(target) {
    if (!target) return false;
    if (target.isConnected === false || target.disabled === true || target.hidden === true || target.style?.display === "none") {
      return true;
    }
    if (target.matches?.(".cell-input-element") && target.dataset?.committed === "true") {
      return true;
    }
    if (target.matches?.(".cell-input-element.is-armed")) {
      const cell = target.closest?.(".excel-cell");
      if (cell?.dataset?.row !== undefined && cell?.dataset?.col) {
        if ((this.activeCell && (Number(cell.dataset.row) !== this.activeCell.rowIdx || cell.dataset.col !== this.activeCell.colKey)) ||
            Boolean(this.crossDateSelection || this.selectedRowRange || this.selectedColumnRange)) {
          return true;
        }
      }
    }
    const overlay = target.closest?.(".modal-overlay");
    if (overlay && (overlay.isConnected === false || overlay.hidden || overlay.style?.display === "none")) {
      return true;
    }
    const dialog = target.closest?.("dialog");
    if (dialog && (dialog.isConnected === false || dialog.hidden || dialog.open === false)) {
      return true;
    }
    return false;
  }

  handleGlobalKeyDown(e) {
    if (this._recordsRestorePending) return;
    if (typeof document !== "undefined" && document.documentElement?.classList?.contains?.("clinic-locked")) return;
    this.clearStaleWorkspaceInert?.();
    if (this.autocompleteState && (!this.autocompleteState.input?.isConnected ||
        (typeof document !== "undefined" && document.getElementById && !document.getElementById("cellAutocompleteMenu")))) {
      this.closeAutocompleteMenu?.();
    }
    if (this.genderPickerState && typeof document !== "undefined" && document.getElementById &&
        !document.getElementById("genderPickerMenu")?.isConnected) {
      this.closeGenderDropdown?.();
    }
    if ((this.directHistorySearchKeyHeld || this.historyApplyBlockedKey === "f") && !this.isSearchShortcut(e)) {
      const key = String(e.key || "").toLowerCase();
      if (!e.ctrlKey && !e.metaKey && e.code !== "KeyF" && e.keyCode !== 70 &&
           !["f", "ㄹ", "control", "meta"].includes(key) &&
           (Boolean(e.code && e.code !== "Unidentified") || !["process", "unidentified"].includes(key))) {
        this.directHistorySearchKeyHeld = false;
        this.directHistorySearchKeyHeldUntil = 0;
        if (this.historyApplyBlockedKey === "f") this.historyApplyBlockedKey = null;
      }
    }
    if (!e.repeat) {
      if (this.directHistorySearchKeyHeld && this.directHistorySearchKeyHeldUntil && Date.now() >= this.directHistorySearchKeyHeldUntil) {
        this.directHistorySearchKeyHeld = false;
        this.directHistorySearchKeyHeldUntil = 0;
      }
      if (this.historyApplyBlockedKey === "f" && this.historySearchKeyAt && Date.now() - this.historySearchKeyAt >= 260) {
        this.historyApplyBlockedKey = null;
      }
    }
    if (e.defaultPrevented) return;
    if (this.handleSearchModalGlobalKeyDown?.(e)) return;
    if (this.handleClipboardArrowHandoff(e)) return;
    if (this.handleNextNameCellShortcut(e)) return;
    if (this.usesNativeCellInput() && this.isHangulToggleKeyEvent(e)) {
      this._lastHangulToggleAt = Date.now();
      const cellInput = this.elTableBody?.querySelector(`[data-row="${this.activeCell?.rowIdx}"][data-col="${this.activeCell?.colKey}"] input`);
      if (cellInput) cellInput._lastHangulToggleAt = Date.now();
      return;
    }
    if (this.handleCellLanguageToggle(e)) return;
    this.releaseNonMatchingNavigationHandoff?.(e);
    if (this.consumePresetLeftRepeat(e)) return;
    if (this.handleForcedCorrectionShortcut(e)) return;
    if (this.handlePatientEditorSearchShortcut(e)) return;
    if (e.key === "Escape" && this.activeCell) {
      const editingCell = e.target?.closest?.(".excel-cell");
      const leavingSearch = Boolean(this.elSearchInput?.value?.trim());
      const inSheet = e.target === this.elSheetContainer || Boolean(e.target?.closest?.("#sheetContainer"));
      if (editingCell || (inSheet && !leavingSearch && !this.crossDateSelection)) {
        e.preventDefault(); e.stopPropagation();
        const { rowIdx, colKey } = this.activeCell;
        const cell = editingCell || this.elTableBody.querySelector(`[data-row="${rowIdx}"][data-col="${colKey}"]`);
        this.cancelSheetPointerInteraction?.();
        this.directHistorySearchKeyHeld = false;
        this.historyApplyBlockedKey = null;
        this.guardNextCellInput = false;
        this.presetLeftKeyHeld = false;
        this.leftEditHandoffUntil = 0;
        this.clearEditorNavigationHandoff?.();
        this.clipboardArrowModifierHandoff = false;
        this.pasteArrowModifierHandoffDate = null;
        if (editingCell) e.target.blur();
        this.closeAutocompleteMenu();
        this.closeGenderDropdown();
        this.hideContextMenu();
        this.clipboardSelection = null;
        this.pendingCut = null;
        this.renderClipboardSelection();
        if (cell) this.selectCell(rowIdx, colKey, cell, false);
        this.elSheetContainer.focus({ preventScroll: true });
        return;
      }
    }
    if (this.handleHistoryApplyShortcut(e)) return;
    if (this.handleCellRowSelectShortcut(e)) return;
    // 검색을 여는 키를 놓기 전의 이벤트는 이전 내역 적용에 사용하지 않는다.
    if (this.isSearchShortcut(e)) {
      this.historyApplyBlockedKey = "f";
      this.historySearchKeyAt = Date.now();
    }
    if (this.handleHistoryShortcut(e)) return;
    if (this.fillDrag) {
      const staleFillDrag = this.fillDrag.date !== this.currentDate ||
        (this.elSheetContainer?.classList && !this.elSheetContainer.classList.contains("is-fill-dragging"));
      if (staleFillDrag) {
        this.cancelFillDrag?.();
      } else {
        e.preventDefault();
        if (e.key === "Escape") this.cancelFillDrag();
        return;
      }
    }
    // If currently typing in an input/textarea inside a cell or modal
    if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") {
      // Recover if a detached, committed, or closed-modal input somehow retained focus.
      if (this.isInactiveTextControl(e.target)) {
        if (e.target.matches?.(".cell-input-element") && e.target.isConnected) e.target.remove?.();
        else e.target.blur?.();
        if (this.activeCell || this.crossDateSelection) this.focusSelectedCellEditor?.();
        else this.elSheetContainer?.focus?.({ preventScroll: true });
      } else {
        // ★ 셀 편집 중에도 Ctrl/Cmd+F로 검색 가능: 성함 셀만 현재 내용으로 검색하고 나머지 셀은 빈 검색창 오픈
        if (this.isSearchShortcut(e)) {
          e.preventDefault();
          e.stopPropagation();
          const cellInput = e.target.closest(".excel-cell") ? e.target : null;
          const formulaEditor = Boolean(this.elFormulaInput && e.target === this.elFormulaInput);
          if (cellInput?.classList?.contains("is-armed")) {
            this.findActiveCell();
            return;
          }
          const cell = cellInput?.closest(".excel-cell");
          const colKey = cell?.dataset?.col || this.activeCell?.colKey;
          if ((cellInput || formulaEditor) && colKey !== "name") {
            const rowIdx = this.activeCell?.rowIdx ?? Number(cell?.dataset?.row);
            this._searchPromptInheritedComposition = Boolean(
              e.target && !e.target.classList?.contains?.("is-armed") &&
              (e.target.dataset?.composing === "true" ||
               e.target.dataset?.nativeComposing === "true" ||
               e.target._nativeCellComposition ||
               e.target._forcedCorrectionProjection)
            );
            if (typeof e.target?.commitAutocompleteValue === "function" && !e.target.classList?.contains?.("is-armed")) {
              e.target.commitAutocompleteValue();
            } else {
              e.target.blur();
            }
            this.elSheetContainer?.focus?.({ preventScroll: true });
            this.openSearchPromptModal(rowIdx, "");
            return;
          }
          if (this.elSearchInput && e.target === this.elSearchInput) {
            const currentQuery = this.elSearchInput.value.trim();
            e.target.blur?.();
            this.openSearchPromptModal(this.activeCell?.rowIdx ?? this.selectedRowIdx, currentQuery);
            return;
          }
          const activeInput = cellInput || (formulaEditor ? e.target : null);
          const searchVal = activeInput ? activeInput.value.trim() : "";
          if (this.elSearchInput && searchVal) {
            document.querySelectorAll(".search-origin-row").forEach(r => r.classList.remove("search-origin-row"));
            const originRow = e.target.closest(".excel-row");
            if (originRow) originRow.classList.add("search-origin-row");
            const originRowIdx = originRow ? Number(originRow.dataset.rowIdx) : (this.activeCell?.rowIdx ?? -1);
            e.target.blur();
            this.elSheetContainer.focus({ preventScroll: true });
            const query = this.assembleHangul(activeInput.value).trim() || searchVal;
            if (colKey === "name") void this.searchPatientHistory(query, originRowIdx);
            else this.searchAllDates(query, originRowIdx);
          } else if (activeInput) {
            e.target.blur?.();
            this.openSearchPromptModal(this.activeCell?.rowIdx, "");
          }
          return;
        }
        if (e.key === "Escape") {
          e.target.blur();
          this.hideContextMenu();
          if (this.elSearchInput.value) { this.elSearchInput.value = ""; this.handleSearch(); }
        }
        return;
      }
    }

    if (e.key !== "Escape" && e.code !== "Escape" && e.keyCode !== 27 && this.isBlockingModalOpen?.()) {
      return;
    }

    if (this.selectVerticalContent(e)) return;
    if (this.adjustHorizontalSelection(e)) return;
    if (this.collapseSelectedRowToEdge(e)) return;

    const isCtrlOrMeta = e.ctrlKey || e.metaKey;
    const keyLower = e.key.toLowerCase();

    if (isCtrlOrMeta && !e.shiftKey && !e.altKey && e.key === "ArrowDown") {
      e.preventDefault(); this.jumpToLastRecord(); return;
    }
    if (isCtrlOrMeta && !e.shiftKey && !e.altKey && e.key === "ArrowUp") {
      e.preventDefault(); this.jumpToFirstRecord(); return;
    }
    if (isCtrlOrMeta && !e.shiftKey && !e.altKey && ["ArrowLeft", "ArrowRight"].includes(e.key)) {
      if (this.jumpToHorizontalContentEdge(e.key === "ArrowRight" ? 1 : -1)) { e.preventDefault(); return; }
    }
    if (this.crossDateSelection && Array.isArray(this.crossDateResults) && this.crossDateResults.length === 0) {
      this.clearCrossDateSelection?.();
    }
    if (this.crossDateSelection && e.key !== "Escape") {
      const selection = this.crossDateSelection;
      const colKeys = ["no", "gender", "chartNo", "name", "part", "prescription", "extra", "writer", "memo", "specialNote", "visitTime"];

      if (!isCtrlOrMeta && !e.altKey && ["Delete", "Backspace"].includes(e.key)) {
        e.preventDefault();
        this.clearSelection();
        return;
      }

      if (!isCtrlOrMeta && !e.altKey && selection.minRow === selection.maxRow && this.getHistoryNoteRange() &&
          (e.key.length === 1 || e.key === 'Process' || e.keyCode === 229 || e.key === 'F2')) {
        const cell = this.elTableBody.querySelector(`[data-cross-idx="${selection.endRow}"][data-cross-col="specialNote"]`);
        if (cell) {
          this.startHistoryNoteEdit(selection.endRow, cell, e.key !== 'F2');
          const input = cell.querySelector('input');
          if (input && !this.usesNativeCellInput() && e.key.length === 1) {
            e.preventDefault();
            input.dispatchEvent(new KeyboardEvent('keydown', {key:e.key,code:e.code,shiftKey:e.shiftKey,bubbles:true,cancelable:true}));
          } else if (e.key === 'F2') e.preventDefault();
          return;
        }
      }

      const historyEffectiveKey = ["Process", "Unidentified"].includes(e.key) && e.code ? e.code : e.key;
      if (e.key === "Enter") {
        // Eligible Enter events already run the shared Apply button action above.
        if (e.target.closest?.("button, #searchPromptModal")) return;
      }
      else if (this.matchesCtrlShortcut(e, "c", "ㅊ")) this.copySelection();
      else if (this.matchesCtrlShortcut(e, "v", "ㅍ")) {
        this.schedulePasteFallback();
        return; // Let native paste deliver text and HTML to the shared paste handler.
      }
      else if (this.isSearchShortcut(e)) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat && !(this.isDirectHistorySearchKeyBlocked ? this.isDirectHistorySearchKeyBlocked(e) : this.directHistorySearchKeyHeld)) {
          const keys = ["no", "gender", "chartNo", "name", "part", "prescription", "extra", "writer", "memo", "specialNote", "visitTime"];
          const selectedKey = keys[selection.endCol];
          const value = String(this.crossDateResults?.[selection.endRow]?.[selectedKey] ?? "").trim();
          this.historyApplyBlockedKey = "f";
          this.historySearchKeyAt = Date.now();
          if (selectedKey === "name") this.openSearchPromptModal(this.historyApplyTarget?.rowIdx, value);
          else this.openSearchPromptModal(this.historyApplyTarget?.rowIdx, "");
        }
        return;
      }
      // Ctrl (또는 Cmd) + Shift + ArrowRight: 선택한 셀부터 우측에 내용이 연속으로 있는 셀까지 전체 선택
      else if (isCtrlOrMeta && e.shiftKey && historyEffectiveKey === "ArrowRight") {
        const sourceRow = this.crossDateResults[selection.startRow];
        let targetCol = selection.startCol;
        for (let c = selection.startCol + 1; c < colKeys.length; c++) {
          const k = colKeys[c];
          if (String(sourceRow[k] ?? "").trim()) {
            targetCol = c;
          } else {
            break;
          }
        }
        this.selectCrossDateCell(selection.startRow, Math.min(9, targetCol), true);
        this.rememberHorizontalSelection();
      }
      // 행 전체 선택 상태일 때 위/아래 방향키 누르면 전체 행 선택 유지한 채 위아래로 이동
      else if (this.isCrossDateRowSelected && (historyEffectiveKey === "ArrowUp" || historyEffectiveKey === "ArrowDown")) {
        const crossRows = Array.from(this.elTableBody.querySelectorAll(".cross-date-row:not([style*='display: none'])"));
        const currentTr = this.elTableBody.querySelector(`[data-cross-idx="${selection.minRow}"]`)?.closest("tr");
        const currentDomIdx = crossRows.indexOf(currentTr);
        if (currentDomIdx >= 0) {
          const nextDomIdx = historyEffectiveKey === "ArrowDown" ? currentDomIdx + 1 : currentDomIdx - 1;
          if (nextDomIdx >= 0 && nextDomIdx < crossRows.length) {
            const nextTr = crossRows[nextDomIdx];
            const nextIdx = Number(nextTr.dataset.crossIdx ?? nextTr.querySelector("[data-cross-idx]")?.dataset.crossIdx);
            this.selectCrossDateRow(nextIdx);
          } else if (historyEffectiveKey === "ArrowDown" && nextDomIdx >= crossRows.length) {
            // ★ 이전 날짜 마지막 행에서 ArrowDown -> 파란 가로바를 넘어 현재 날짜 첫 표시 행으로 행 전체 선택 이동!
            const visibleCurrentRows = Array.from(this.elTableBody.querySelectorAll(".excel-row:not(.cross-date-row):not(.cross-date-master-row):not([style*='display: none'])"));
            if (visibleCurrentRows.length > 0) {
              const topRow = this.getTopVisibleCurrentRow() || visibleCurrentRows[0];
            const targetRowIdx = Number(topRow.dataset.rowIdx);
              this.clearCrossDateSelection();
              this.isCrossDateRowSelected = false;
              this.selectRowRange(targetRowIdx, targetRowIdx);
              this.ensureCurrentCellVisible(topRow.querySelector(".excel-cell"));
            }
          }
        }
      }
      // 일반 셀 선택 상태에서 방향키 이동
      else if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(historyEffectiveKey)) {
        this.isCrossDateRowSelected = false;
        this.elTableBody.querySelectorAll(".cross-date-num.selected, .cross-date-num.header-active").forEach(th => th.classList.remove("selected", "header-active"));
        this.elTableBody.querySelectorAll(".cross-date-row-selected").forEach(r => r.classList.remove("cross-date-row-selected"));

        if (historyEffectiveKey === "ArrowDown" && selection.endRow >= this.crossDateResults.length - 1) {
          // ★ 이전 날짜 마지막 행의 셀에서 ArrowDown -> 파란 가로바를 넘어 현재 날짜 첫 표시 행의 동일 열로 이동!
          const visibleCurrentRows = Array.from(this.elTableBody.querySelectorAll(".excel-row:not(.cross-date-row):not(.cross-date-master-row):not([style*='display: none'])"));
          if (visibleCurrentRows.length > 0) {
            const topRow = this.getTopVisibleCurrentRow() || visibleCurrentRows[0];
            const targetRowIdx = Number(topRow.dataset.rowIdx);
            const colOrder = ["no", "gender", "chartNo", "name", "part", "prescription", "extra", "writer", "memo", "specialNote"];
            const targetColKey = colOrder[selection.endCol] || "chartNo";
            this.clearCrossDateSelection();
            const targetCell = this.elTableBody.querySelector(`[data-row="${targetRowIdx}"][data-col="${targetColKey}"]`);
            if (targetCell) {
              this.selectCell(targetRowIdx, targetColKey, targetCell, false);
              this.ensureCurrentCellVisible(targetCell);
            }
            e.preventDefault();
            return;
          }
        }

        const row = Math.max(0, Math.min(this.crossDateResults.length - 1, selection.endRow + (historyEffectiveKey === "ArrowDown" ? 1 : historyEffectiveKey === "ArrowUp" ? -1 : 0)));
        const col = Math.max(0, Math.min(10, selection.endCol + (historyEffectiveKey === "ArrowRight" ? 1 : historyEffectiveKey === "ArrowLeft" ? -1 : 0)));
        this.selectCrossDateCell(row, col, e.shiftKey);
        this.elTableBody.querySelector(`[data-cross-idx="${row}"][data-cross-col-idx="${col}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
      if (e.key !== "Tab") e.preventDefault();
      return;
    }

    // 1) Copy (Ctrl+C / Cmd+C)
    if (this.matchesCtrlShortcut(e, EXCEL_SHORTCUTS.COPY.key, "ㅊ")) {
      e.preventDefault();
      this.copySelection();
      return;
    }

    // 2) Cut (Ctrl+X / Cmd+X)
    if (this.matchesCtrlShortcut(e, EXCEL_SHORTCUTS.CUT.key, "ㅌ")) {
      e.preventDefault();
      this.cutSelection();
      return;
    }

    // 3) Paste (Ctrl+V / Cmd+V)
    if (this.matchesCtrlShortcut(e, EXCEL_SHORTCUTS.PASTE.key, "ㅍ")) {
      this.schedulePasteFallback();
      return; // Native paste supplies clipboardData; fallback recovers if browser drops paste on non-editable container.
    }

    // 4) Select All (Ctrl+A / Cmd+A)
    if (this.matchesCtrlShortcut(e, EXCEL_SHORTCUTS.SELECT_ALL.key, "ㅁ")) {
      e.preventDefault();
      this.selectAllCells();
      return;
    }

    // 5) Quick Save (Ctrl+S / Cmd+S)
    if (this.matchesCtrlShortcut(e, EXCEL_SHORTCUTS.SAVE.key, "ㄴ")) {
      e.preventDefault();
      this.saveDataStore();
      return;
    }

    // 6) Print / Preview Modal (Ctrl+P / Cmd+P)
    if (this.matchesCtrlShortcut(e, EXCEL_SHORTCUTS.PRINT.key, "ㅔ")) {
      e.preventDefault();
      this.openPreviewModal();
      return;
    }

    // 7) Search / Filter (Ctrl+F / Cmd+F)
    //    편집 커서가 없는 셀 선택은 검색어 팝업을 연다.
    if (this.isSearchShortcut(e)) {
      e.preventDefault();
      this.findActiveCell();
      return;
    }

    // Forced Correction Manager (Ctrl+L / Cmd+L)
    if (this.handleForcedCorrectionShortcut(e)) return;

    // 8) Insert Row (Ctrl + '+' or Ctrl + '=' or Ctrl + Shift + '=')
    if (isCtrlOrMeta && (e.key === "+" || e.key === "=" || e.code === "Equal" || e.code === "NumpadAdd")) {
      e.preventDefault();
      const r = this.selectedRowIdx ?? (this.activeCell ? this.activeCell.rowIdx : 0);
      this.insertRowAbove(r);
      return;
    }

    // 9) Delete Row (Ctrl + '-' or Ctrl + '_' or NumpadSubtract)
    if (this.handleRowDeleteShortcut(e)) return;

    // 10) Clear Contents (Delete / Backspace)
    if (e.key === "Delete" || e.key === "Backspace") {
      if (this.highlightBrushColor) this.setHighlightBrush?.(null);
      if (e.key === "Backspace" && !isCtrlOrMeta && !e.altKey && this.activeCell &&
          !this.crossDateSelection && !this.selectedRowRange && !this.selectedColumnRange && !this.selectedCellSet &&
          (!this.selectedRange || (this.selectedRange.minRow === this.selectedRange.maxRow &&
            this.selectedRange.minCol === this.selectedRange.maxCol))) {
        const { rowIdx, colKey } = this.activeCell;
        const cellEl = this.elTableBody?.querySelector?.(`[data-row="${rowIdx}"][data-col="${colKey}"]`) ||
          (typeof document !== "undefined" ? document.querySelector?.(`.excel-cell[data-row="${rowIdx}"][data-col="${colKey}"]`) : null);
        const liveEditor = cellEl?.querySelector?.('input:not(.is-armed):not([data-committed="true"])');
        if (liveEditor && liveEditor.isConnected !== false) {
          e.preventDefault();
          if (typeof document !== "undefined" && document.activeElement !== liveEditor) {
            liveEditor.focus?.({ preventScroll: true });
          }
          if (liveEditor._engKorBuffer) {
            liveEditor._engKorBuffer = liveEditor._engKorBuffer.slice(0, -1);
            const converted = this.convertEngToHangul ? this.convertEngToHangul(liveEditor._engKorBuffer) : liveEditor._engKorBuffer;
            liveEditor.value = (liveEditor._engKorPrefix || "") + converted + (liveEditor._engKorSuffix || "");
            const caret = (liveEditor._engKorPrefix || "").length + converted.length;
            liveEditor.setSelectionRange?.(caret, caret);
            if (!liveEditor._engKorBuffer) this.clearKoreanKeyBuffer?.(liveEditor);
          } else {
            const start = liveEditor.selectionStart ?? liveEditor.value.length;
            const end = liveEditor.selectionEnd ?? start;
            if (start !== end) {
              liveEditor.value = liveEditor.value.slice(0, start) + liveEditor.value.slice(end);
              liveEditor.setSelectionRange?.(start, start);
            } else if (start > 0) {
              liveEditor.value = liveEditor.value.slice(0, start - 1) + liveEditor.value.slice(end);
              liveEditor.setSelectionRange?.(start - 1, start - 1);
            }
          }
          this.rememberCellKeyValue?.(liveEditor);
          liveEditor.dispatchEvent?.(typeof Event === "function" ? new Event("input", { bubbles: true }) : { type: "input", bubbles: true });
          return;
        }
      }
      e.preventDefault();
      this.clearSelection();
      return;
    }

    // 11) Alt + Left / Right -> Date switch
    if (e.altKey && e.key === "ArrowLeft") {
      e.preventDefault();
      this.shiftDay(-1);
      return;
    } else if (e.altKey && e.key === "ArrowRight") {
      e.preventDefault();
      this.shiftDay(1);
      return;
    }

    // 12) F2 -> Edit active cell
    if (e.key === "F2" && this.activeCell) {
      const { rowIdx, colKey } = this.activeCell;
      const cellEl = document.querySelector(`.excel-cell[data-row="${rowIdx}"][data-col="${colKey}"]`);
      if (cellEl && !cellEl.querySelector("input") && !cellEl.querySelector("select")) {
        e.preventDefault();
        this.startInlineEdit(rowIdx, colKey, cellEl);
        return;
      }
    }

    if (this.handleSelectedTextCellEnter(e)) return;
    if (this.handleEmptyCellEnter(e)) return;

    // G열 성별 키보드 직접 입력 ('ㄹ' -> 'F', 'ㅡ' -> 'M', 'f'/'F' -> 'F', 'm'/'M' -> 'M')
    if (this.activeCell && this.activeCell.colKey === "gender" && !isCtrlOrMeta && !e.altKey) {
      const { rowIdx } = this.activeCell;
      const cellEl = this.elTableBody?.querySelector(`[data-row="${rowIdx}"][data-col="gender"]`) ||
        (typeof document !== "undefined" ? document.querySelector?.(`.excel-cell[data-row="${rowIdx}"][data-col="gender"]`) : null);
      if (cellEl) {
        const finalizeGenderCellFocus = () => {
          this.cancelSheetPointerInteraction?.();
          this.presetLeftKeyHeld = false;
          this.leftEditHandoffUntil = 0;
          this.clearEditorNavigationHandoff?.();
          if (!this.selectedRowRange && !this.selectedColumnRange && !this.selectedCellSet &&
              (!this.selectedRange ||
               this.selectedRange.minRow !== rowIdx || this.selectedRange.maxRow !== rowIdx ||
               this.selectedRange.minCol !== 1 || this.selectedRange.maxCol !== 1)) {
            this.selectCell(rowIdx, "gender", cellEl, false);
          } else if (typeof document !== "undefined" && document.activeElement !== this.elSheetContainer) {
            this.elSheetContainer?.focus?.({ preventScroll: true });
          }
        };
        const imeSpecial = e.key === "Process" || e.key === "Unidentified";
        if (e.key === "ㄹ" || keyLower === "f" || (imeSpecial && e.code === "KeyF")) {
          e.preventDefault();
          this.closeGenderDropdown();
          this.setGenderValue(rowIdx, "F", cellEl);
          finalizeGenderCellFocus();
          return;
        }
        if (e.key === "ㅡ" || keyLower === "m" || (imeSpecial && e.code === "KeyM")) {
          e.preventDefault();
          this.closeGenderDropdown();
          this.setGenderValue(rowIdx, "M", cellEl);
          finalizeGenderCellFocus();
          return;
        }
        if (e.key === "Delete" || e.key === "Backspace" || e.key === " ") {
          e.preventDefault();
          this.closeGenderDropdown();
          this.setGenderValue(rowIdx, "", cellEl);
          finalizeGenderCellFocus();
          return;
        }
        if (!e.shiftKey && !e.repeat &&
            (e.key === "Enter" || e.code === "Enter" || e.code === "NumpadEnter" || e.keyCode === 13)) {
          e.preventDefault();
          this.presetLeftKeyHeld = false;
          this.leftEditHandoffUntil = 0;
          this.clearEditorNavigationHandoff?.();
          const dropBtn = cellEl.querySelector(".gender-dropdown-btn");
          this.openGenderDropdown(rowIdx, cellEl, dropBtn);
          return;
        }
      }
    }

    if (this.activeCell?.colKey === "prescription") {
      const { rowIdx } = this.activeCell;
      const cell = this.elTableBody.querySelector(`[data-row="${rowIdx}"][data-col="prescription"]`);
      if (cell && this.handlePrescriptionPickerShortcut(e, rowIdx, cell)) return;
    }

    if (this.activeCell?.colKey === "extra") {
      const { rowIdx, colKey } = this.activeCell;
      const cell = this.elTableBody.querySelector(`[data-row="${rowIdx}"][data-col="${colKey}"]`);
      if (cell && this.handlePresetPickerShortcut(e, rowIdx, colKey, cell)) return;
    }

    if (this.activeCell?.colKey === "writer") {
      const { rowIdx } = this.activeCell;
      const cell = this.elTableBody.querySelector(`[data-row="${rowIdx}"][data-col="writer"]`);
      if (cell && this.handleWriterPickerShortcut(e, rowIdx, cell)) return;
    }

    // 13) Enter / Shift+Enter -> Move Down / Up
    if (e.key === "Enter" && this.activeCell) {
      if (this.highlightBrushColor) this.setHighlightBrush?.(null);
      if (!e.shiftKey && !isCtrlOrMeta && !e.altKey) {
        const { rowIdx, colKey } = this.activeCell;
        const cellEl = this.elTableBody?.querySelector?.(`[data-row="${rowIdx}"][data-col="${colKey}"]`);
        const liveEditor = cellEl?.querySelector?.('input:not(.is-armed):not([data-committed="true"])');
        if (liveEditor && liveEditor.isConnected !== false) {
          e.preventDefault();
          if (typeof liveEditor.commitAutocompleteValue === "function") liveEditor.commitAutocompleteValue();
          else liveEditor.blur?.();
          this.selectAutocompleteRightCell?.(rowIdx, colKey);
          this.focusSelectedCellEditor?.();
          return;
        }
      }
      e.preventDefault();
      const nextRow = this.activeCell.rowIdx + (e.shiftKey ? -1 : 1);
      this.navigateCell(Math.max(0, nextRow), this.activeCell.colKey);
      return;
    }

    // 14) Tab / Shift+Tab -> Move Next / Prev Column
    if (e.key === "Tab" && this.activeCell) {
      if (this.highlightBrushColor) this.setHighlightBrush?.(null);
      e.preventDefault();
      this.navigateCol(this.activeCell.rowIdx, this.activeCell.colKey, e.shiftKey ? -1 : 1);
      return;
    }

    // Ctrl (또는 Cmd) + Shift + ArrowRight: 선택한 셀부터 우측에 내용이 연속으로 있는 셀까지 전체 선택
    if (isCtrlOrMeta && e.shiftKey && e.key === "ArrowRight" && this.activeCell) {
      e.preventDefault();
      const colOrder = ["no", "gender", "chartNo", "name", "part", "prescription", "extra", "writer", "memo", "specialNote"];
      const startRow = this.selectedRange ? this.selectedRange.minRow : this.activeCell.rowIdx;
      const startCol = this.selectedRange ? this.selectedRange.minCol : colOrder.indexOf(this.activeCell.colKey);
      const rowData = this.getCurrentRows()[startRow];
      let targetCol = startCol;
      for (let c = startCol + 1; c < colOrder.length; c++) {
        const k = colOrder[c];
        if (String(rowData?.[k] ?? "").trim()) {
          targetCol = c;
        } else {
          break;
        }
      }
      this.extendCellSelection(startRow, targetCol);
      this.rememberHorizontalSelection();
      return;
    }

    // Row-header selection: Shift+Arrow moves endpoint, ArrowUp/ArrowDown moves entire row selection
    const effectiveNavKey = this.getSheetArrowKey(e);
    if (this.selectedRowRange && !isCtrlOrMeta && !e.altKey &&
        (effectiveNavKey === "ArrowUp" || effectiveNavKey === "ArrowDown")) {
      e.preventDefault();
      const rowCount = this.getCurrentRows().length;
      if (e.shiftKey) {
        const anchor = this.rowRangeStart ?? this.selectedRowRange.minRow;
        const end = this.rowRangeEnd ?? this.selectedRowRange.maxRow;
        const targetRow = Math.max(0, Math.min(rowCount - 1, end + (effectiveNavKey === "ArrowDown" ? 1 : -1)));
        this.selectRowRange(anchor, targetRow);
        this.ensureCurrentCellVisible(this.elTableBody.querySelector(`tr[data-row-idx="${targetRow}"] .row-num`));
      } else {
        const currentRow = this.selectedRowRange.minRow;
        // 교차 검색이 활성화되어 있고 이전 날짜 기록이 있을 때
        if (effectiveNavKey === "ArrowUp" && this.crossDateResults && this.crossDateResults.length > 0) {
          const visibleCurrentRows = Array.from(this.elTableBody.querySelectorAll(".excel-row:not(.cross-date-row):not(.cross-date-master-row):not([style*='display: none'])"));
          const firstVisibleRowIdx = visibleCurrentRows.length > 0 ? Number(visibleCurrentRows[0].dataset.rowIdx) : 0;
          if (currentRow <= firstVisibleRowIdx) {
            // ★ 현재 날짜 첫 표시 행에서 ArrowUp -> 파란 가로바를 넘어 이전 날짜 마지막 행 전체 선택!
            // clearSelection()은 데이터를 지우므로 사용하지 않고 시각적 선택만 해제
            this.clearHeaderSelections();
            const lastCrossIdx = this.crossDateResults.length - 1;
            this.selectCrossDateRow(lastCrossIdx);
            const scrollWrap = document.getElementById("crossDateScrollWrap");
            if (scrollWrap) scrollWrap.scrollTop = scrollWrap.scrollHeight;
            return;
          }
        }
        const targetRow = Math.max(0, Math.min(rowCount - 1, currentRow + (effectiveNavKey === "ArrowDown" ? 1 : -1)));
        this.selectRowRange(targetRow, targetRow);
        this.ensureCurrentCellVisible(this.elTableBody.querySelector(`tr[data-row-idx="${targetRow}"] .row-num`));
      }
      return;
    }

    // 15) Arrow Keys Navigation (위/아래/좌/우 셀 이동)
    const outsideInteractiveOverlay = !e.target?.matches?.("input, textarea, select, [contenteditable='true']") &&
      !e.target?.closest?.(".modal-overlay, dialog, #dateCalendar, #columnTypographyMenu, #fontColorMenu, #excelContextMenu, #genderPickerMenu, #cellAutocompleteMenu");
    if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(effectiveNavKey) &&
        !this.activeCell && !this.crossDateSelection && !this.selectedRowRange &&
        !isCtrlOrMeta && !e.altKey && this.elTableBody &&
        (!e.target || e.target === this.elSheetContainer || e.target === document.body ||
         e.target?.closest?.("#sheetContainer") || outsideInteractiveOverlay)) {
      const colOrder = ["no", "gender", "chartNo", "name", "part", "prescription", "extra", "writer", "memo", "specialNote"];
      const rows = this.getCurrentRows();
      const rowIdx = Math.max(0, Math.min(Math.max(0, rows.length - 1), this.selectedRange?.minRow ?? this.selectedRowIdx ?? 0));
      const colKey = this.selectedColKey && colOrder.includes(this.selectedColKey)
        ? this.selectedColKey
        : colOrder[Math.max(0, Math.min(colOrder.length - 1, this.selectedRange?.minCol ?? 0))];
      const fallbackCell = this.elTableBody.querySelector(`[data-row="${rowIdx}"][data-col="${colKey}"]`);
      if (fallbackCell) {
        e.preventDefault();
        this.selectCell(rowIdx, colKey, fallbackCell, false);
        this.ensureCurrentCellVisible(fallbackCell);
        return;
      }
    }
    if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(effectiveNavKey) && this.activeCell) {
      if (this.highlightBrushColor) this.setHighlightBrush?.(null);
      e.preventDefault();
      const colOrder = ["no", "gender", "chartNo", "name", "part", "prescription", "extra", "writer", "memo", "specialNote"];
      const from = e.shiftKey && this.selectedRange && this.rangeEnd && !this.selectedRowRange
        ? this.rangeEnd : { rowIdx: this.activeCell.rowIdx, colIdx: colOrder.indexOf(this.activeCell.colKey) };

      // ★ 이전 날짜 기록이 있고, 현재 날짜 첫 표시 행에서 ArrowUp을 누른 경우 -> 파란 가로바를 넘어 이전 날짜 마지막 행의 셀로 이동!
      if (effectiveNavKey === "ArrowUp" && !e.shiftKey && this.crossDateResults && this.crossDateResults.length > 0) {
        const visibleCurrentRows = Array.from(this.elTableBody.querySelectorAll(".excel-row:not(.cross-date-row):not(.cross-date-master-row):not([style*='display: none'])"));
        const firstVisibleRowIdx = visibleCurrentRows.length > 0 ? Number(visibleCurrentRows[0].dataset.rowIdx) : 0;
        if (from.rowIdx <= firstVisibleRowIdx) {
          // clearSelection()은 데이터를 지우므로 사용하지 않고 시각적 선택만 해제
          this.clearHeaderSelections();
          document.querySelectorAll(".cell-focused, .active-row").forEach(el => el.classList.remove("cell-focused", "active-row"));
          this.activeCell = null;
          const lastRow = this.crossDateResults.length - 1;
          const targetColIdx = Math.max(1, Math.min(10, from.colIdx)); // No. 열은 숨김이므로 성별(1) 이상
          this.selectCrossDateCell(lastRow, targetColIdx, false);
          const scrollWrap = document.getElementById("crossDateScrollWrap");
          if (scrollWrap) scrollWrap.scrollTop = scrollWrap.scrollHeight;
          return;
        }
      }
      let targetRow = from.rowIdx;
      let targetColIdx = from.colIdx;
      if (effectiveNavKey === "ArrowUp") targetRow--;
      if (effectiveNavKey === "ArrowDown") targetRow++;
      if (effectiveNavKey === "ArrowLeft") targetColIdx--;
      if (effectiveNavKey === "ArrowRight") targetColIdx++;
      targetRow = Math.max(0, Math.min(this.getCurrentRows().length - 1, targetRow));
      targetColIdx = Math.max(0, Math.min(colOrder.length - 1, targetColIdx));
      const targetColKey = colOrder[targetColIdx];
      const targetCell = this.elTableBody?.querySelector(`[data-row="${targetRow}"][data-col="${targetColKey}"]`) ||
        (typeof document !== "undefined" ? document.querySelector?.(`.excel-cell[data-row="${targetRow}"][data-col="${targetColKey}"]`) : null);
      if (targetCell) {
        if (e.shiftKey) this.extendCellSelection(targetRow, targetColIdx);
        else {
          this.selectCell(targetRow, targetColKey, targetCell, false);
        }
        this.ensureCurrentCellVisible(targetCell);
      }
      return;
    }

    // 16) Direct character typing to begin editing (for text cells)
    if (this.activeCell?.colKey === "writer" && !isCtrlOrMeta && !e.altKey && /^Key[A-Z]$/.test(e.code)) {
      const cellEl = document.querySelector(`.excel-cell[data-row="${this.activeCell.rowIdx}"][data-col="writer"]`);
      if (cellEl && !cellEl.querySelector("input")) {
        e.preventDefault();
        this.startInlineEdit(this.activeCell.rowIdx, "writer", cellEl);
        const input = cellEl.querySelector("input");
        input.value = e.code.slice(3);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return;
      }
    }
    if (this.activeCell && !isCtrlOrMeta && !e.altKey && (e.key.length === 1 || e.key === "Process" || e.keyCode === 229)) {
      const { rowIdx, colKey } = this.activeCell;
      if (colKey !== "gender") {
        if (this.highlightBrushColor) this.setHighlightBrush?.(null);
        const cellEl = this.elTableBody?.querySelector?.(`[data-row="${rowIdx}"][data-col="${colKey}"]`) ||
          document.querySelector(`.excel-cell[data-row="${rowIdx}"][data-col="${colKey}"]`);
        if (cellEl) {
          cellEl.querySelectorAll?.('input[data-committed="true"]').forEach(el => el.remove?.());
          const existingInput = cellEl.querySelector("input");
          const wasEditing = Boolean(existingInput && !existingInput.classList?.contains?.("is-armed"));
          const fromSheetOrBody = !e.target?.matches?.(".cell-input-element");
          const printableKey = !e.isComposing && e.keyCode !== 229 && e.key.length === 1 &&
            !["Process", "Unidentified"].includes(e.key) && !this.isHangulToggleKeyEvent?.(e);
          if (!wasEditing) {
            this.startInlineEdit(rowIdx, colKey, cellEl, false);
          } else if (document.activeElement !== existingInput) {
            existingInput.focus({ preventScroll: true });
          }
          if (fromSheetOrBody && printableKey) {
            const editor = cellEl.querySelector("input");
            if (editor && !editor.classList?.contains?.("is-armed")) {
              e.preventDefault();
              const useSoftwareHangul = Boolean(
                editor._koreanNameOnly ||
                (this.isKoreanPreferredColumn?.(colKey) && !this.usesNativeCellInput?.() && editor._inputLanguage !== "eng")
              );
              if (!wasEditing) {
                this.clearKoreanKeyBuffer?.(editor);
                editor.value = "";
                editor.setSelectionRange?.(0, 0);
              } else if (editor._engKorBuffer) {
                const bufPrefix = editor._engKorPrefix || "";
                const bufSuffix = editor._engKorSuffix || "";
                const bufConverted = this.convertEngToHangul ? this.convertEngToHangul(editor._engKorBuffer) : editor._engKorBuffer;
                if (editor.value !== bufPrefix + bufConverted + bufSuffix ||
                    (editor.selectionStart != null && editor.selectionStart !== bufPrefix.length + bufConverted.length) ||
                    (editor.selectionEnd != null && editor.selectionEnd !== editor.selectionStart)) {
                  this.clearKoreanKeyBuffer?.(editor);
                }
              }
              if (useSoftwareHangul && /^[a-zA-Z]$/.test(e.key)) {
                if (!editor._engKorBuffer) {
                  const start = editor.selectionStart ?? editor.value.length;
                  const end = editor.selectionEnd ?? start;
                  editor._engKorPrefix = editor.value.slice(0, start);
                  editor._engKorSuffix = editor.value.slice(end);
                }
                editor._engKorBuffer = (editor._engKorBuffer || "") + e.key;
                const converted = this.convertEngToHangul ? this.convertEngToHangul(editor._engKorBuffer) : editor._engKorBuffer;
                editor.value = (editor._engKorPrefix || "") + converted + (editor._engKorSuffix || "");
                const caret = (editor._engKorPrefix || "").length + converted.length;
                editor.setSelectionRange?.(caret, caret);
                this.rememberCellKeyValue?.(editor);
              } else {
                this.clearKoreanKeyBuffer?.(editor);
                const start = editor.selectionStart ?? editor.value.length;
                const end = editor.selectionEnd ?? start;
                const before = editor.value.slice(0, start) + e.key;
                const after = editor.value.slice(end);
                if (colKey !== "writer" && /^[\u3131-\u318E]$/.test(e.key) && typeof this.assembleHangul === "function") {
                  const assembledBefore = this.assembleHangul(before);
                  editor.value = assembledBefore + after;
                  editor.setSelectionRange?.(assembledBefore.length, assembledBefore.length);
                } else {
                  editor.value = before + after;
                  editor.setSelectionRange?.(before.length, before.length);
                }
                this.rememberCellKeyValue?.(editor);
              }
              editor.dispatchEvent?.(typeof Event === "function" ? new Event("input", { bubbles: true }) : { type: "input", bubbles: true });
            }
          }
        }
      }
    }

    // 17) Escape -> 검색 종료 및 적용한 행의 No. 셀로 복귀
    if (e.key === "Escape") {
      const appliedTarget = this.lastHistoryAppliedTarget;
      const fallbackCell = this.activeCell ? { ...this.activeCell } : null;
      const fallbackRowIdx = this.selectedRowRange?.minRow ?? this.selectedRowIdx;
      e.preventDefault();
      this.cancelSheetPointerInteraction?.();
      this.directHistorySearchKeyHeld = false;
      this.historyApplyBlockedKey = null;
      this.guardNextCellInput = false;
      this.presetLeftKeyHeld = false;
      this.leftEditHandoffUntil = 0;
      this.clearEditorNavigationHandoff?.();
      this.clipboardArrowModifierHandoff = false;
      this.closeAutocompleteMenu();
      this.closeGenderDropdown();
      this.hideContextMenu();
      this.clipboardSelection = null;
      this.pendingCut = null;
      this.renderClipboardSelection();

      if (this.elSearchInput?.value?.trim() || this.crossDateResults?.length) {
        this.clearHeaderSelections();
        if (this.elSearchInput) this.elSearchInput.value = "";
        this.handleSearch();
        this.historyOriginSelection = undefined;
        return;
      }

      // ★ 행 헤더 선택 상태에서 ESC → 해당 행의 No. 셀로 커서 이동
      if (this.selectedRowRange && !this.crossDateSelection) {
        const targetRow = this.selectedRowRange.minRow;
        this.clearHeaderSelections();
        document.querySelectorAll(".cell-focused").forEach(c => c.classList.remove("cell-focused"));
        document.querySelectorAll(".excel-row.active-row").forEach(r => r.classList.remove("active-row"));
        document.querySelectorAll(".range-selected, .range-border-top, .range-border-bottom, .range-border-left, .range-border-right").forEach(c => {
          c.classList.remove("range-selected", "range-border-top", "range-border-bottom", "range-border-left", "range-border-right");
        });
        this.selectedRowIdx = null;
        this.selectedColKey = null;
        this.selectedRange = null;
        this.selectedRowRange = null;
        this.rangeStart = null;
        this.rangeEnd = null;
        const cell = this.elTableBody.querySelector(`[data-row="${targetRow}"][data-col="no"]`);
        if (cell) {
          this.selectCell(targetRow, "no", cell, false);
          cell.scrollIntoView({ block: "nearest", inline: "nearest" });
        }
        this.focusSelectedCellEditor();
        return;
      }

      this.clearHeaderSelections();

      // ★ Ctrl+F 검색 필터가 활성화되어 있으면 해제하여 원래 화면으로 복원
      if (this.elSearchInput && this.elSearchInput.value.trim()) {
        this.elSearchInput.value = "";
        this.handleSearch();
      }
      // 교차 날짜 임시 행 및 원점 행 하이라이트 제거
      this.clearCrossDateRows();
      document.querySelectorAll(".search-origin-row").forEach(r => r.classList.remove("search-origin-row"));
      document.querySelectorAll(".cross-date-row-selected").forEach(r => r.classList.remove("cross-date-row-selected"));

      // 편집 중인 input이 있으면 blur하여 편집 종료
      const activeInput = typeof document?.querySelector === "function" ? document.querySelector(".cell-input-element") : null;
      if (activeInput) {
        activeInput.blur();
      }

      // 셀 포커스 하이라이트 제거
      document.querySelectorAll(".cell-focused").forEach((c) => c.classList.remove("cell-focused"));

      // 활성 행 하이라이트 제거
      document.querySelectorAll(".excel-row.active-row").forEach((r) => r.classList.remove("active-row"));

      // 범위 선택 상태 해제
      document.querySelectorAll(".range-selected, .range-border-top, .range-border-bottom, .range-border-left, .range-border-right").forEach((c) => {
        c.classList.remove("range-selected", "range-border-top", "range-border-bottom", "range-border-left", "range-border-right");
      });

      // 수식 입력줄 초기화
      if (this.elFormulaInput) {
        this.elFormulaInput.value = "";
      }
      if (this.elCellAddress) {
        this.elCellAddress.textContent = "";
      }

      // 내부 상태 완전 초기화
      this.activeCell = null;
      this.selectedRowIdx = null;
      this.selectedColKey = null;
      this.selectedRange = null;
      this.selectedRowRange = null;
      this.rangeStart = null;
      this.rangeEnd = null;
      if (appliedTarget) {
        this.restoreAppliedHistorySelection(appliedTarget);
      } else if (fallbackCell || Number.isInteger(fallbackRowIdx)) {
        const targetRow = fallbackCell?.rowIdx ?? fallbackRowIdx;
        const targetCol = fallbackCell?.colKey || "no";
        const cell = this.elTableBody?.querySelector(`[data-row="${targetRow}"][data-col="${targetCol}"]`);
        if (cell) {
          this.selectCell(targetRow, targetCol, cell, false);
          this.focusSelectedCellEditor();
        }
      }
    }
  }

}
