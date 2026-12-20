// Feature methods installed on PTApp before startup; state remains on the app instance.
class PTPatientSearchDialog {
  captureSearchPromptFocus() {
    if (this.elSearchPromptModal?.style.display !== 'flex') return null;
    const element = document.activeElement;
    if (element !== this.elSearchPromptInput && !this.elSearchPromptModal.contains?.(element)) return null;
    return {
      element, requestId: this.searchPromptRequestId,
      value: element.value, start: element.selectionStart, end: element.selectionEnd, direction: element.selectionDirection,
    };
  }

  restoreSearchPromptFocus(snapshot) {
    if (!snapshot || this.elSearchPromptModal?.style.display !== 'flex' ||
        snapshot.requestId !== this.searchPromptRequestId || snapshot.element.isConnected === false) return;
    const {element, value, start, end, direction} = snapshot;
    if (document.activeElement !== element) element.focus({ preventScroll: true });
    // Leave live IME/caret state untouched when it has not actually changed.
    if (element === this.elSearchPromptInput && element.value === value && Number.isInteger(start) && Number.isInteger(end) &&
        (element.selectionStart !== start || element.selectionEnd !== end || element.selectionDirection !== direction)) {
      element.setSelectionRange(start, end, direction);
    }
  }

  clearSearchPromptInputGuard() {
    const input = this.elSearchPromptInput;
    if (!input) return;
    delete input._guardedInitialValue;
    delete input._guardInheritedComposition;
    delete input.dataset?.navigationInputGuard;
    delete input.dataset?.navigationInputGuardUntil;
  }

  shouldAllowFreshSearchPromptInput(input, e) {
    if (!input || input.dataset?.navigationInputGuard !== 'true') return false;
    if (input._guardInheritedComposition) return false;
    const dataLower = String(e?.data ?? '').toLowerCase();
    const isShortcutFLeak = this.isHistorySearchFKeyBlocked() &&
      Date.now() - (this.historySearchKeyAt || 0) < 90 &&
      (dataLower === 'f' || dataLower === 'ㄹ');
    if (isShortcutFLeak) return false;
    this.clearSearchPromptInputGuard();
    return true;
  }

  normalizeSearchPromptCompletedHangul(input) {
    if (!input || input.dataset?.nativeComposing === 'true') return;
    const raw = input.value;
    if (!raw || !/[\u3131-\u318E]/.test(raw)) return;
    const assembled = this.assembleHangul(raw);
    if (assembled === raw) return;
    const start = input.selectionStart;
    const end = input.selectionEnd;
    input.value = assembled;
    if (Number.isInteger(start) && Number.isInteger(end) && typeof input.setSelectionRange === 'function') {
      const nextStart = this.assembleHangul(raw.slice(0, start)).length;
      const nextEnd = this.assembleHangul(raw.slice(0, end)).length;
      input.setSelectionRange(nextStart, nextEnd);
    }
  }

  getSearchPromptPhysicalHangulLetter(e, { allowModifier = false, allowHangulKey = false } = {}) {
    if (!e || e.altKey) return '';
    if (!allowModifier && (e.ctrlKey || e.metaKey)) return '';
    if (/^Key[A-Z]$/.test(e.code || '')) {
      const ch = e.code.slice(3);
      return e.shiftKey ? ch : ch.toLowerCase();
    }
    if (/^[a-zA-Z]$/.test(e.key || '')) {
      return e.shiftKey ? e.key.toUpperCase() : e.key.toLowerCase();
    }
    if (allowHangulKey && typeof e.key === 'string') {
      const JAMO_TO_KEY = {
        'ㅂ': 'q', 'ㅃ': 'Q', 'ㅈ': 'w', 'ㅉ': 'W', 'ㄷ': 'e', 'ㄸ': 'E',
        'ㄱ': 'r', 'ㄲ': 'R', 'ㅅ': 't', 'ㅆ': 'T', 'ㅛ': 'y', 'ㅕ': 'u',
        'ㅑ': 'i', 'ㅐ': 'o', 'ㅒ': 'O', 'ㅔ': 'p', 'ㅖ': 'P', 'ㅁ': 'a',
        'ㄴ': 's', 'ㅇ': 'd', 'ㄹ': 'f', 'ㅎ': 'g', 'ㅗ': 'h', 'ㅓ': 'j',
        'ㅏ': 'k', 'ㅣ': 'l', 'ㅋ': 'z', 'ㅌ': 'x', 'ㅊ': 'c', 'ㅍ': 'v',
        'ㅠ': 'b', 'ㅜ': 'n', 'ㅡ': 'm'
      };
      const mapped = JAMO_TO_KEY[e.key] || '';
      if (mapped) {
        return e.shiftKey && /^[qwertop]$/.test(mapped) ? mapped.toUpperCase() : mapped;
      }
    }
    return '';
  }

  resetSearchPromptInputState() {
    this.searchPromptModifierHeld = false;
    const input = this.elSearchPromptInput;
    if (!input) return;
    this.clearKoreanKeyBuffer(input);
    delete input._cellKeyValue;
    this.clearSearchPromptInputGuard();
    delete input._imePromptACNavHandoff;
    input._koreanNameOnly = true;
    input.dataset ||= {};
    input.dataset.nativeComposing = 'false';
  }

  isDirectHistorySearchKeyBlocked(event = null) {
    if (!this.directHistorySearchKeyHeld) return false;
    if (!event?.repeat && this.directHistorySearchKeyHeldUntil && Date.now() >= this.directHistorySearchKeyHeldUntil) {
      this.directHistorySearchKeyHeld = false;
      this.directHistorySearchKeyHeldUntil = 0;
      return false;
    }
    return true;
  }

  isHistorySearchFKeyBlocked(event = null) {
    if (this.isDirectHistorySearchKeyBlocked(event)) return true;
    if (this.historyApplyBlockedKey !== 'f') return false;
    if (!event?.repeat && this.historySearchKeyAt && Date.now() - this.historySearchKeyAt >= 260) {
      this.historyApplyBlockedKey = null;
      return false;
    }
    return true;
  }

  handleSearchModalGlobalKeyDown(e) {
    if (!e || e.defaultPrevented) return false;
    const rawKey = ["Process", "Unidentified"].includes(e.key) && e.code ? e.code : e.key;
    const isEscape = rawKey === "Escape" || e.code === "Escape" || e.keyCode === 27;
    const isEnter = rawKey === "Enter" || rawKey === "NumpadEnter" || e.code === "Enter" || e.code === "NumpadEnter" || e.keyCode === 13;

    const notFoundModal = this.elSearchNotFoundModal ||
      (typeof document !== "undefined" ? document.getElementById?.("searchNotFoundModal") : null);
    if (notFoundModal?.style?.display === "flex") {
      if (this.isSearchShortcut?.(e)) {
        e.preventDefault?.();
        e.stopPropagation?.();
        e.stopImmediatePropagation?.();
        this.closeSearchNotFoundModal({ skipFocusRestore: true });
        this.directHistorySearchKeyHeld = false;
        this.directHistorySearchKeyHeldUntil = 0;
        this.historyApplyBlockedKey = "f";
        this.historySearchKeyAt = Date.now();
        this.findActiveCell?.();
        return true;
      }
      if (!e.ctrlKey && !e.metaKey && !e.altKey && (isEnter || isEscape || rawKey === " " || e.code === "Space")) {
        e.preventDefault?.();
        e.stopPropagation?.();
        e.stopImmediatePropagation?.();
        this.closeSearchNotFoundModal();
        return true;
      }
      return false;
    }

    if (this.elSearchPromptModal?.style?.display !== "flex") return false;
    const fromSheetControl = Boolean(e.target?.closest?.(".excel-cell") || (this.elFormulaInput && e.target === this.elFormulaInput));
    if (fromSheetControl && this.isSearchShortcut?.(e)) {
      return false;
    }

    if (this.isSearchShortcut?.(e)) {
      e.preventDefault?.();
      e.stopPropagation?.();
      if (!e.repeat) {
        this.searchPromptRequestId = (this.searchPromptRequestId || 0) + 1;
        if (this.searchPromptSubmitting || this.searchPromptEnterPending) {
          this.cancelSearchPromptSubmission();
        }
        this.directHistorySearchKeyHeld = false;
        this.directHistorySearchKeyHeldUntil = 0;
        this.historyApplyBlockedKey = "f";
        this.historySearchKeyAt = Date.now();
        this.resetSearchPromptInputState();
        this.searchPromptModifierHeld = true;
        if (this.elSearchPromptInput) {
          this.elSearchPromptInput.disabled = false;
          this.elSearchPromptInput.readOnly = false;
          if (typeof document !== "undefined" && document.activeElement !== this.elSearchPromptInput) {
            this.elSearchPromptInput.focus?.({ preventScroll: true });
          }
          this.elSearchPromptInput.select?.();
        }
      }
      return true;
    }

    if (e.target === this.elSearchPromptInput) return false;

    if (isEscape) {
      e.preventDefault?.();
      e.stopPropagation?.();
      e.stopImmediatePropagation?.();
      this.closeSearchPromptModal();
      return true;
    }

    if (e.target === this.elBtnCloseSearchPrompt && isEnter) return false;

    const isArrow = rawKey === "ArrowDown" || rawKey === "ArrowUp" || e.code === "ArrowDown" || e.code === "ArrowUp";
    const overlapLetter = this.searchPromptModifierHeld && !this.elSearchPromptInput?.value &&
      Date.now() - (this.historySearchKeyAt || 0) < 320 && (e.ctrlKey || e.metaKey) &&
      !e.altKey && !e.shiftKey && !e.repeat
      ? this.getSearchPromptPhysicalHangulLetter(e, { allowModifier: true, allowHangulKey: true })
      : "";
    const isOverlappingInitial = Boolean(overlapLetter && !["f", "v", "l"].includes(overlapLetter.toLowerCase()));
    const isEditOrSubmitKey = isOverlappingInitial || (!e.ctrlKey && !e.metaKey && !e.altKey && (
      isEnter || isArrow || rawKey === "Backspace" || rawKey === "Delete" ||
      (typeof e.key === "string" && e.key.length === 1 && !["Process", "Unidentified"].includes(e.key)) ||
      e.key === "Process" || e.keyCode === 229
    ));
    if (isEditOrSubmitKey && this.elSearchPromptInput) {
      e.stopPropagation?.();
      if (e.target && e.target !== this.elSearchPromptInput &&
          typeof e.target.blur === "function" &&
          e.target.matches?.("input, textarea, select, button")) {
        e.target.blur();
      }
      this.elSearchPromptInput.disabled = false;
      this.elSearchPromptInput.readOnly = false;
      this.elSearchPromptInput.focus?.({ preventScroll: true });
      e._redirectedToSearchPrompt = true;
      this.handleSearchPromptKeyDown(e);
      return true;
    }
    return false;
  }

  handleSearchPromptCompositionStart(e) {
    const input = this.elSearchPromptInput;
    if (this.elSearchPromptModal?.style.display !== 'flex') return;
    this.shouldAllowFreshSearchPromptInput(input, e);
    if (this.blockInheritedNavigationInput?.(input, e, input._guardedInitialValue ?? '')) {
      this.clearKoreanKeyBuffer(input);
      delete input._cellKeyValue;
      input.dataset.nativeComposing = 'false';
      if (input._guardInheritedComposition && !input._resettingInheritedComposition) {
        input._resettingInheritedComposition = true;
        try {
          input.blur?.();
          input.focus?.({ preventScroll: true });
          if (input.value !== (input._guardedInitialValue ?? '')) input.value = input._guardedInitialValue ?? '';
          input.select?.();
        } finally {
          delete input._resettingInheritedComposition;
        }
      }
      return;
    }
    this.restoreHandledCellKey(input, e);
    this.clearKoreanKeyBuffer(input);
    input.dataset.nativeComposing = 'true';
  }

  handleSearchPromptBeforeInput(e) {
    const input = this.elSearchPromptInput;
    if (this.elSearchPromptModal?.style.display !== 'flex') return;
    this.shouldAllowFreshSearchPromptInput(input, e);
    if (this.blockInheritedNavigationInput?.(input, e, input._guardedInitialValue ?? '')) {
      this.clearKoreanKeyBuffer(input);
      delete input._cellKeyValue;
      input.dataset.nativeComposing = 'false';
      return;
    }
    if (e.inputType && e.inputType !== 'insertText' && !/Composition/.test(e.inputType)) {
      this.clearKoreanKeyBuffer(input);
      delete input._cellKeyValue;
    }
    this.restoreHandledCellKey(input, e);
  }

  handleSearchPromptInput(e) {
    if (this.elSearchPromptModal?.style.display !== 'flex') return;
    const input = this.elSearchPromptInput;
    this.shouldAllowFreshSearchPromptInput(input, e);
    if (this.blockInheritedNavigationInput?.(input, e, input._guardedInitialValue ?? '')) {
      this.clearKoreanKeyBuffer(input);
      delete input._cellKeyValue;
      input.dataset.nativeComposing = 'false';
      if (input._guardInheritedComposition && (e.isComposing || /Composition/.test(e.inputType || '')) && !input._resettingInheritedComposition) {
        input._resettingInheritedComposition = true;
        try {
          input.blur?.();
          input.focus?.({ preventScroll: true });
          if (input.value !== (input._guardedInitialValue ?? '')) input.value = input._guardedInitialValue ?? '';
          input.select?.();
        } finally {
          delete input._resettingInheritedComposition;
        }
      }
      if (!input.value.trim()) this.closeSearchPromptAutocomplete();
      else this.queueSearchPromptAutocomplete();
      return;
    }
    const handled = this.restoreHandledCellKey(input, e);
    if (e.type === 'compositionend' || (e.isComposing === false && e.inputType && !/Composition/.test(e.inputType))) {
      input.dataset.nativeComposing = 'false';
      this.normalizeSearchPromptCompletedHangul(input);
    } else if (e.isComposing && !handled) input.dataset.nativeComposing = 'true';
    this.queueSearchPromptAutocomplete();
  }

  handleSearchPromptKoreanKey(e) {
    const input = this.elSearchPromptInput;
    if (!input) return false;
    const isModifierOnly = ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'HangulMode', 'Hangul', 'ModeChange', 'KanaMode'].includes(e.key) ||
      ['ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight', 'CapsLock', 'Lang1', 'Lang2'].includes(e.code) ||
      this.isHangulToggleKeyEvent?.(e);
    if (isModifierOnly) return false;

    const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
    // A fast first Korean consonant/vowel can overlap the tail of Ctrl/Cmd+F
    // before the modifier key finishes releasing. Recover any 2-set Hangul key
    // except Paste (V), Search (F), and Forced-Correction (L) on a blank prompt.
    const overlapCandidate = this.searchPromptModifierHeld && !input.value &&
      Date.now() - (this.historySearchKeyAt || 0) < 320 && (e.ctrlKey || e.metaKey) &&
      !e.altKey && !e.shiftKey && !e.repeat
      ? this.getSearchPromptPhysicalHangulLetter(e, { allowModifier: true, allowHangulKey: true })
      : '';
    const overlappingLetter = overlapCandidate && !['f', 'v', 'l'].includes(overlapCandidate.toLowerCase())
      ? overlapCandidate.toLowerCase()
      : '';
    const redirectedLetter = !overlappingLetter && e._redirectedToSearchPrompt && plain && !e.repeat
      ? this.getSearchPromptPhysicalHangulLetter(e, { allowHangulKey: true })
      : '';
    if (!['Process', 'Unidentified'].includes(e.key) || overlappingLetter || redirectedLetter || e.code) {
      this.searchPromptModifierHeld = false;
    }
    if (overlappingLetter || redirectedLetter) this.clearSearchPromptInputGuard();
    // Use the same two-set composition engine as the name cells. Native IME
    // composition owns its text when targeting the focused input directly.
    if (!overlappingLetter && !redirectedLetter && (!plain || e.isComposing || e.keyCode === 229)) return false;
    if ((overlappingLetter || redirectedLetter) && e.isComposing) return false;
    const converted = this.convertEngToHangul(input._engKorBuffer || '');
    const prefix = input._engKorPrefix || '', suffix = input._engKorSuffix || '';
    if (input._engKorBuffer && (input.value !== prefix + converted + suffix ||
        input.selectionStart !== prefix.length + converted.length || input.selectionEnd !== input.selectionStart)) {
      this.clearKoreanKeyBuffer(input);
    }
    const latinKey = /^[a-zA-Z]$/.test(e.key || '') ? this.getCellLetterKey(e) : '';
    const letter = overlappingLetter || redirectedLetter || latinKey;
    const backspace = e.key === 'Backspace' && input._engKorBuffer;
    if (!letter && !backspace) {
      if (!['Shift','Control','Alt','Meta'].includes(e.key)) {
        this.clearKoreanKeyBuffer(input);
        delete input._cellKeyValue;
      }
      return false;
    }
    e.preventDefault(); e.stopPropagation();
    if (!input._engKorBuffer) {
      input._engKorPrefix = input.value.slice(0, input.selectionStart ?? input.value.length);
      input._engKorSuffix = input.value.slice(input.selectionEnd ?? input.value.length);
    }
    input._engKorBuffer = backspace ? input._engKorBuffer.slice(0, -1) : input._engKorBuffer + letter;
    const value = this.convertEngToHangul(input._engKorBuffer);
    input.value = input._engKorPrefix + value + input._engKorSuffix;
    const caret = input._engKorPrefix.length + value.length;
    input.setSelectionRange(caret, caret);
    if (!input._engKorBuffer) this.clearKoreanKeyBuffer(input);
    input.dataset.nativeComposing = 'false';
    // Only a duplicate of this Latin key may be rolled back. The next IME
    // text can arrive as insertText without a keydown or compositionstart.
    if (letter) this.rememberCellKeyValue(input, letter);
    else delete input._cellKeyValue;
    this.queueSearchPromptAutocomplete();
    return true;
  }

  handleSearchPromptKeyDown(e) {
    const keyLower = String(e.key || "").toLowerCase();
    const isFKey = e.code === "KeyF" || e.keyCode === 70 || keyLower === "f" || keyLower === "ㄹ";
    const input = this.elSearchPromptInput;
    const blockHeldF = this.isHistorySearchFKeyBlocked(e) && (
      e.repeat ||
      (isFKey && (
        this.isDirectHistorySearchKeyBlocked(e) ||
        input?._guardInheritedComposition ||
        Date.now() - (this.historySearchKeyAt || 0) < 90
      ))
    );
    if (this.isSearchShortcut?.(e) || blockHeldF) {
      e.preventDefault?.();
      e.stopPropagation?.();
      return;
    }
    if (input) {
      this.releaseNavigationInputGuard?.(input, e);
    }
    const rawKey = ["Process", "Unidentified"].includes(e.key) && e.code ? e.code : e.key;
    const isEscape = rawKey === "Escape" || e.code === "Escape" || e.keyCode === 27;
    if (isEscape) {
      e.preventDefault?.();
      e.stopPropagation?.();
      this.closeSearchPromptModal();
      return;
    }
    if (this.handleSearchPromptKoreanKey(e)) return;
    const enter = rawKey === "Enter" || rawKey === "NumpadEnter" || e.code === "Enter" || e.code === "NumpadEnter" || e.keyCode === 13;
    const arrowDir = (rawKey === "ArrowDown" || e.code === "ArrowDown") ? 1
      : ((rawKey === "ArrowUp" || e.code === "ArrowUp") ? -1 : 0);
    if (enter || arrowDir !== 0) this.flushSearchPromptAutocomplete();
    if (enter || arrowDir !== 0) e.stopPropagation?.();
    if (enter) {
      if (e.repeat || this.searchPromptEnterPending) return;
      this.historyApplyBlockedKey = "enter";
      this.historySearchEnterAt = Date.now();
      if (e.isComposing || e.keyCode === 229) {
        // Let the native Enter confirm Korean text before reading the final value.
        const requestId = this.searchPromptRequestId || 0;
        this.searchPromptEnterPending = true;
        this.searchPromptEnterTimer = setTimeout(() => {
          if (!this.searchPromptEnterPending || (this.searchPromptRequestId || 0) !== requestId) {
            this.searchPromptEnterPending = false;
            return;
          }
          this.searchPromptEnterPending = false;
          this.elSearchPromptInput.blur?.();
          void this.submitSearchPrompt();
        }, 0);
      } else {
        e.preventDefault?.();
        void this.submitSearchPrompt();
      }
      return;
    }
    if (arrowDir !== 0 && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && this._searchPromptACMenu) {
      const now = Date.now();
      const imeActive = Boolean(e.isComposing || e.key === "Process" || e.keyCode === 229 || input?.dataset?.nativeComposing === "true");
      const navKey = arrowDir > 0 ? "ArrowDown" : "ArrowUp";
      const handoff = input?._imePromptACNavHandoff;
      if (handoff) {
        if (now < handoff.until && handoff.key === navKey && !imeActive && !e.repeat) {
          input._imePromptACNavHandoff = null;
          e.preventDefault?.();
          return;
        }
        if (now >= handoff.until || handoff.key !== navKey) {
          input._imePromptACNavHandoff = null;
        }
      }
      if (imeActive && input) {
        input._imePromptACNavHandoff = { key: navKey, until: now + 80 };
      }
      e.preventDefault?.();
      this.moveSearchPromptAutocompleteSelection(arrowDir);
      return;
    }
    if (e.isComposing || e.keyCode === 229) return;
  }

  cancelSearchPromptSubmission() {
    clearTimeout(this.searchPromptEnterTimer);
    this.searchPromptEnterPending = false;
    this.searchPromptSubmission?.cancel();
    this.searchPromptSubmission = null;
    this.searchPromptSubmitting = false;
    this.elSearchPromptInput?.removeAttribute?.("aria-busy");
    const button = this.elBtnSearchPromptSubmit;
    if (button) {
      button.disabled = false;
      if (this.searchPromptSubmitLabel !== undefined) button.innerHTML = this.searchPromptSubmitLabel;
    }
  }

  openSearchPromptModal(targetRowIdx, initialQuery) {
    this.searchPromptHistoryIndex = null;
    // Windows IME can replay F without marking it as a repeat after the editor
    // has gone. The same physical shortcut must not reopen the prompt.
    if (this.isDirectHistorySearchKeyBlocked()) return;
    // The picker listens on document in capture mode, even behind a dialog.
    if (this.genderPickerState) this.closeGenderDropdown();
    this._searchNotFoundCleanup?.();
    this._searchNotFoundCleanup = null;
    if (this.elSearchNotFoundModal) this.elSearchNotFoundModal.style.display = "none";
    this.cancelSheetPointerInteraction?.();
    this.guardNextCellInput = false;
    this.presetLeftKeyHeld = false;
    this.leftEditHandoffUntil = 0;
    this.clearEditorNavigationHandoff?.();
    this.patientHistorySearchRequestId = (this.patientHistorySearchRequestId || 0) + 1;
    this.searchPromptRequestId = (this.searchPromptRequestId || 0) + 1;
    this.cancelSearchPromptSubmission();
    clearTimeout(this.searchPromptFocusTimer);
    clearTimeout(this.historyCurrentScrollTimer);
    this.captureHistoryOriginSelection();
    this.searchPromptTargetRowIdx = Number.isInteger(targetRowIdx) ? targetRowIdx : this.findFirstEmptyRowIndex();
    if (!this.elSearchPromptModal || !this.elSearchPromptInput) {
      this._searchPromptInheritedComposition = false;
      return;
    }
    const activeEditor = typeof document !== "undefined" && document.activeElement?.matches?.(".cell-input-element")
      ? document.activeElement
      : this.elTableBody?.querySelector?.(".cell-input-element:not(.is-armed)");
    const editorWasComposing = Boolean(
      activeEditor &&
      !activeEditor.classList?.contains?.("is-armed") &&
      (activeEditor.dataset?.composing === "true" ||
       activeEditor.dataset?.nativeComposing === "true" ||
       activeEditor._nativeCellComposition ||
       activeEditor._forcedCorrectionProjection)
    );
    const hadInheritedComposition = Boolean(this._searchPromptInheritedComposition || editorWasComposing);
    this._searchPromptInheritedComposition = false;
    if (activeEditor) {
      if (typeof activeEditor.commitAutocompleteValue === "function" && !activeEditor.classList?.contains?.("is-armed")) {
        activeEditor.commitAutocompleteValue();
      } else {
        activeEditor.blur?.();
      }
      this.elSheetContainer?.focus?.({ preventScroll: true });
    } else if (typeof document !== "undefined" &&
        document.activeElement &&
        document.activeElement !== document.body &&
        document.activeElement !== this.elSheetContainer &&
        document.activeElement !== this.elSearchPromptInput) {
      document.activeElement.blur?.();
    }
    this.guardNextCellInput = false;
    const includeCurrentDate = document.getElementById('searchIncludeCurrentDate');
    if (includeCurrentDate) includeCurrentDate.checked = Boolean(this.includeCurrentDateSearch);
    this.resetSearchPromptInputState();
    this.searchPromptModifierHeld = this.historyApplyBlockedKey === 'f';
    this.elSearchPromptInput.disabled = false;
    this.elSearchPromptInput.readOnly = false;
    this.elSearchPromptInput.removeAttribute?.("aria-busy");
    this.elSearchPromptInput.lang = "ko";
    const fallbackQuery = this.activeCell?.colKey === "name"
      ? String(this.getCurrentRows()[this.searchPromptTargetRowIdx]?.name ?? "").trim()
      : "";
    const initialValue = initialQuery ?? fallbackQuery;
    this.elSearchPromptInput.value = initialValue;
    this.elSearchPromptInput._guardedInitialValue = initialValue;
    this.elSearchPromptInput._guardInheritedComposition = hadInheritedComposition;
    this.elSearchPromptInput.dataset.navigationInputGuard = "true";
    this.elSearchPromptInput.dataset.navigationInputGuardUntil = String(Date.now() + 180);
    const cellName = String(this.getCurrentRows()[this.searchPromptTargetRowIdx]?.name ?? "").trim();
    this.searchPromptCellName = cellName && cellName === this.elSearchPromptInput.value.trim() ? cellName : null;
    this.elSearchPromptModal.inert = false;
    this.elSearchPromptModal.style.display = "flex";
    this.restoreSearchPromptPosition();
    // Own the very first key immediately. A delayed select() used to select
    // letters already typed by a fast user and let the next letter replace them.
    this.elSearchPromptInput.focus();
    this.elSearchPromptInput.select();
    if (typeof requestAnimationFrame === "function") {
      const openRequestId = this.searchPromptRequestId;
      requestAnimationFrame(() => {
        if (this.searchPromptRequestId !== openRequestId || this.elSearchPromptModal?.style?.display !== "flex") return;
        if (typeof document !== "undefined" &&
            document.activeElement !== this.elSearchPromptInput &&
            !this.elSearchPromptModal.contains?.(document.activeElement)) {
          this.elSearchPromptInput.focus?.({ preventScroll: true });
          if (!this.elSearchPromptInput._engKorBuffer &&
              this.elSearchPromptInput.dataset?.nativeComposing !== "true" &&
              this.elSearchPromptInput.value === initialValue) {
            this.elSearchPromptInput.select?.();
          }
        }
      });
    }
    this.queueSearchPromptAutocomplete();
  }

  closeSearchPromptModal({ restoreFocus = true } = {}) {
    this._searchPromptInheritedComposition = false;
    this._cancelSearchPromptDrag?.();
    this.resetSearchPromptInputState();
    this.searchPromptHistoryIndex = null;
    this.searchPromptRequestId = (this.searchPromptRequestId || 0) + 1;
    this.cancelSearchPromptSubmission();
    clearTimeout(this.searchPromptFocusTimer);
    this.guardNextCellInput = false;
    this.presetLeftKeyHeld = false;
    this.leftEditHandoffUntil = 0;
    this.clipboardArrowModifierHandoff = false;
    this.clearEditorNavigationHandoff?.();
    if (restoreFocus) {
      this.directHistorySearchKeyHeld = false;
      this.directHistorySearchKeyHeldUntil = 0;
      this.historyApplyBlockedKey = null;
      this.cancelSheetPointerInteraction?.();
    }
    if (!this.elSearchPromptModal) return;
    this.closeSearchPromptAutocomplete();
    if (typeof document !== "undefined" &&
        (document.activeElement === this.elSearchPromptInput || this.elSearchPromptModal.contains?.(document.activeElement))) {
      document.activeElement?.blur?.();
    }
    this.elSearchPromptModal.style.display = "none";
    if (!this._recordsRestorePending && typeof document !== "undefined") {
      const appShell = document.querySelector?.(".excel-app");
      if (appShell?.inert) appShell.inert = false;
      const sections = document.querySelectorAll?.(".excel-ribbon, .formula-bar, .excel-workspace") || [];
      for (const section of sections) {
        if (section?.inert) section.inert = false;
      }
    }
    if (!restoreFocus) return;
    const scheduleDeferredPull = () => {
      if (this.cloudPullDeferred && !this.pendingSyncDates?.has(this.currentDate) &&
          !(this.isCellInteractionActive?.() ?? this.isEditingCell())) {
        this.cloudPullDeferred = false;
        setTimeout(() => {
          if (!(this.isCellInteractionActive?.() ?? this.isEditingCell()) && !this.pendingSyncDates?.has(this.currentDate)) {
            void this.pullFromCloud?.(this.currentDate, false, { checkVersion: true });
          }
        }, 80);
      }
    };
    const activeSearch = Boolean(this.elSearchInput?.value?.trim());
    if (!activeSearch && this.historyOriginSelection !== undefined) {
      this.restoreHistoryOriginSelection?.();
      scheduleDeferredPull();
      return;
    }
    if (this.activeCell && this.activeCell.colKey !== "gender") {
      const { rowIdx, colKey } = this.activeCell;
      const cell = this.elTableBody?.querySelector?.(`[data-row="${rowIdx}"][data-col="${colKey}"]`);
      if (cell && typeof cell.querySelector === "function" && !cell.querySelector('input:not([data-committed="true"])')) {
        this.startInlineEdit?.(rowIdx, colKey, cell, true);
      }
    }
    if (typeof this.focusSelectedCellEditor === "function" && (this.activeCell || this.crossDateSelection)) {
      this.focusSelectedCellEditor();
      if (typeof document !== "undefined" && document.activeElement === this.elSearchPromptInput) {
        this.elSheetContainer?.focus({ preventScroll: true });
      }
      scheduleDeferredPull();
      return;
    }
    this.elSheetContainer?.focus({ preventScroll: true });
    scheduleDeferredPull();
  }

  positionSearchPrompt(left, top) {
    const card = this.elSearchPromptModal?.querySelector(".search-prompt-card");
    if (!card || !Number.isFinite(left) || !Number.isFinite(top)) return;
    const rect = card.getBoundingClientRect();
    const position = {
      left: Math.max(8, Math.min(left, window.innerWidth - rect.width - 8)),
      top: Math.max(8, Math.min(top, window.innerHeight - rect.height - 8)),
    };
    card.style.position = "fixed";
    card.style.left = `${position.left}px`;
    card.style.top = `${position.top}px`;
    this._searchPromptACPosition?.();
    return position;
  }

  restoreSearchPromptPosition() {
    const card = this.elSearchPromptModal?.querySelector(".search-prompt-card");
    if (!card) return;
    if (this.searchPromptPosition === undefined) {
      this.searchPromptPosition = null;
      try {
        const saved = JSON.parse(localStorage.getItem("PT_SEARCH_PROMPT_POSITION") || "null");
        if (Number.isFinite(saved?.left) && Number.isFinite(saved?.top)) this.searchPromptPosition = saved;
      } catch (_) {}
    }
    if (this.searchPromptPosition) {
      this.positionSearchPrompt(this.searchPromptPosition.left, this.searchPromptPosition.top);
    } else {
      card.style.position = ""; card.style.left = ""; card.style.top = "";
    }
  }

  initSearchPromptDrag() {
    const card = this.elSearchPromptModal.querySelector(".search-prompt-card");
    const header = card?.querySelector(".modal-header");
    if (!header) return;
    let drag = null;
    header.addEventListener("pointerdown", event => {
      if (event.button !== 0 || event.target.closest("button")) return;
      event.preventDefault();
      const rect = card.getBoundingClientRect();
      drag = { id: event.pointerId, x: event.clientX - rect.left, y: event.clientY - rect.top };
      try { header.setPointerCapture(event.pointerId); } catch (_) {}
      header.classList.add("is-dragging");
    });
    header.addEventListener("pointermove", event => {
      if (drag?.id !== event.pointerId) return;
      drag.position = this.positionSearchPrompt(event.clientX - drag.x, event.clientY - drag.y);
    });
    const finish = () => {
      const hadDrag = Boolean(drag);
      if (drag?.position) {
        this.searchPromptPosition = drag.position;
        try { localStorage.setItem("PT_SEARCH_PROMPT_POSITION", JSON.stringify(drag.position)); } catch (_) {}
      }
      drag = null;
      header.classList.remove("is-dragging");
      if (hadDrag && this.elSearchPromptModal?.style?.display === "flex" &&
          typeof document !== "undefined" && document.activeElement &&
          document.activeElement !== this.elSearchPromptInput) {
        this.elSearchPromptInput?.focus?.({ preventScroll: true });
      }
    };
    this._cancelSearchPromptDrag = () => {
      if (drag) {
        try { header.releasePointerCapture?.(drag.id); } catch (_) {}
        drag = null;
      }
      header.classList.remove("is-dragging");
    };
    for (const event of ["pointerup", "pointercancel", "lostpointercapture"]) header.addEventListener(event, finish);
    window.addEventListener("resize", () => {
      if (this.elSearchPromptModal.style.display === "none" || card.style.position !== "fixed") return;
      const rect = card.getBoundingClientRect(); this.positionSearchPrompt(rect.left, rect.top);
    });
  }

  isSearchPromptAutocompleteEnabled() {
    // Hide search prompt dropdown suggestions while keeping candidate indexing intact.
    return false;
  }

  getSearchPromptAutocompleteItems(query) {
    const assembled = typeof this.assembleHangul === "function" ? this.assembleHangul(String(query ?? "")) : String(query ?? "");
    const value = assembled.trim();
    if (!value) return [];
    return [{ value, typed: true }, ...this.getSearchPromptSuggestions(value)
      .filter(item => item.value.toLowerCase() !== value.toLowerCase())];
  }

  updateSearchPromptAutocomplete() {
    this.closeSearchPromptAutocomplete();
    if (!this.isSearchPromptAutocompleteEnabled?.()) return;
    const input = this.elSearchPromptInput;
    if (!input?.getBoundingClientRect) return;
    const suggestions = this.getSearchPromptAutocompleteItems(input.value);
    if (!suggestions.length) return;
    const menu = document.createElement("div");
    menu.id = "searchPromptAutocompleteMenu";
    menu.className = "cell-autocomplete-menu search-prompt-autocomplete";
    menu.setAttribute("role", "listbox");
    suggestions.forEach((item, index) => {
      const option = document.createElement("div");
      option.id = `searchPromptOption${index}`;
      option.className = "autocomplete-item";
      option.setAttribute("role", "option");
      const label = document.createElement("span");
      label.className = "autocomplete-item-text";
      label.textContent = item.value;
      if (!item.typed) {
        const patientInfo = document.createElement("span");
        patientInfo.className = "search-prompt-patient-info";
        if (item.value !== item.name) patientInfo.classList.add("search-prompt-patient-name");
        patientInfo.textContent = item.value === item.name ? item.chartNo : item.name;
        label.appendChild(patientInfo);
      }
      const hint = document.createElement("span");
      hint.className = "search-prompt-option-hint";
      hint.textContent = "Enter";
      option.append(label, hint);
      option.addEventListener("mousedown", event => {
        event.preventDefault();
        input.value = item.value;
        this.closeSearchPromptAutocomplete();
        input.focus();
      });
      menu.appendChild(option);
    });
    document.body.appendChild(menu);
    this._searchPromptACMenu = menu;
    this._searchPromptACSuggestions = suggestions;
    this._searchPromptACIndex = 0;
    const position = () => {
      const rect = input.getBoundingClientRect();
      menu.style.left = `${rect.left}px`;
      menu.style.top = `${rect.bottom + 4}px`;
      menu.style.width = `${rect.width}px`;
      menu.style.maxHeight = `${Math.max(40, Math.min(480, window.innerHeight - rect.bottom - 12))}px`;
    };
    position();
    this._searchPromptACPosition = position;
    window.addEventListener("resize", position);
    this._searchPromptACCleanup = () => {
      this._searchPromptACPosition = null;
      window.removeEventListener("resize", position);
      input.removeAttribute("aria-activedescendant");
      input.setAttribute("aria-expanded", "false");
    };
    input.setAttribute("aria-expanded", "true");
    this.moveSearchPromptAutocompleteSelection(0);
  }

  queueSearchPromptAutocomplete() {
    clearTimeout(this.searchPromptAutocompleteTimer);
    // An edited query supersedes an in-flight submission and its selection.
    if (this.searchPromptSubmitting && this.elSearchPromptInput.value.trim() !== this.searchPromptSubmission?.query) this.cancelSearchPromptSubmission();
    this.closeSearchPromptAutocomplete();
    const hasCustomUpdater = typeof PTApp !== 'undefined' &&
      this.updateSearchPromptAutocomplete !== PTApp.prototype.updateSearchPromptAutocomplete;
    if (!this.isSearchPromptAutocompleteEnabled?.() && !hasCustomUpdater) return;
    const requestId = this.searchPromptRequestId;
    this.searchPromptAutocompleteTimer = setTimeout(() => {
      this.searchPromptAutocompleteTimer = null;
      if (requestId === this.searchPromptRequestId && this.elSearchPromptModal?.style.display === 'flex') this.updateSearchPromptAutocomplete();
    }, 25);
  }

  flushSearchPromptAutocomplete() {
    if (this.searchPromptAutocompleteTimer == null) return;
    clearTimeout(this.searchPromptAutocompleteTimer);
    this.searchPromptAutocompleteTimer = null;
    if (this.elSearchPromptModal?.style.display === 'flex') this.updateSearchPromptAutocomplete();
  }

  moveSearchPromptAutocompleteSelection(delta) {
    if (!this._searchPromptACMenu || !this._searchPromptACSuggestions?.length) return;
    this._searchPromptACIndex = Math.max(0, Math.min(this._searchPromptACSuggestions.length - 1, this._searchPromptACIndex + delta));
    this._searchPromptACExplicit = this._searchPromptACIndex > 0;
    this._searchPromptACMenu.querySelectorAll('[role="option"]').forEach((option, index) => {
      const selected = index === this._searchPromptACIndex;
      option.classList.toggle("is-selected", selected);
      option.setAttribute("aria-selected", String(selected));
      if (selected) {
        this.elSearchPromptInput.setAttribute("aria-activedescendant", option.id);
        option.scrollIntoView({ block: "nearest" });
      }
    });
  }

  closeSearchPromptAutocomplete() {
    clearTimeout(this.searchPromptAutocompleteTimer);
    this.searchPromptAutocompleteTimer = null;
    this._searchPromptACCleanup?.();
    this._searchPromptACCleanup = null;
    const menu = document.getElementById("searchPromptAutocompleteMenu");
    if (menu) menu.remove();
    this._searchPromptACMenu = null;
    this._searchPromptACSuggestions = null;
    this._searchPromptACIndex = -1;
    this._searchPromptACExplicit = false;
  }

  hasRecordedPatientName(query, targetRowIdx, searchStore) {
    return this.hasRecordedPatientValue(query, targetRowIdx, "name", searchStore);
  }

  hasRecordedPatientValue(query, targetRowIdx, field, searchStore = this.getSearchDataStore()) {
    const normalized = String(query).trim().toLowerCase();
    const cutoffDate = typeof this.getSearchCutoffDate === "function" ? this.getSearchCutoffDate() : null;
    return Object.entries(searchStore).some(([date, rows]) =>
      date <= this.currentDate && (!cutoffDate || date >= cutoffDate || (this.includeCurrentDateSearch && date === this.currentDate)) && Array.isArray(rows) && rows.some((row, index) =>
        ((this.includeCurrentDateSearch && date === this.currentDate) || !(date === this.currentDate && index === targetRowIdx)) &&
        String(row?.[field] ?? "").trim().toLowerCase() === normalized));
  }

  hasAnySearchMatches(query) {
    if (!query || !query.trim()) return false;
    const q = query.trim().toLowerCase();
    const searchStore = this.getSearchDataStore();
    const isChartQuery = this.isChartNumberQuery(q);
    const cutoffDate = typeof this.getSearchCutoffDate === "function" ? this.getSearchCutoffDate() : null;
    const colKeys = ["no", "gender", "chartNo", "name", "part", "prescription", "extra", "writer", "memo", "specialNote", "visitTime"];
    const isNameQuery = Object.values(searchStore).some(rows => Array.isArray(rows) &&
      rows.some(row => String(row?.name ?? "").trim().toLowerCase().includes(q)));

    for (const [date, rows] of Object.entries(searchStore)) {
      if (cutoffDate && date < cutoffDate && !(this.includeCurrentDateSearch && date === this.currentDate)) continue;
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        if (!row || (!row.name && !row.chartNo && !row.part && !row.prescription)) continue;
        const matches = isChartQuery ? String(row.chartNo ?? "").trim().toLowerCase() === q : isNameQuery
          ? String(row.name ?? "").trim().toLowerCase() === q
          : colKeys.some(k => String(row[k] || "").toLowerCase().includes(q));
        if (matches) return true;
      }
    }
    return false;
  }

  showSearchNotFoundModal(message = "일치하는 환자 내역이 없습니다.", { query, targetRowIdx } = {}) {
    this._searchNotFoundCleanup?.();
    this._searchNotFoundCleanup = null;
    this.cancelSheetPointerInteraction?.();
    this.directHistorySearchKeyHeld = false;
    this.directHistorySearchKeyHeldUntil = 0;
    this.historyApplyBlockedKey = null;
    this.guardNextCellInput = false;
    this.presetLeftKeyHeld = false;
    this.leftEditHandoffUntil = 0;
    this.clearEditorNavigationHandoff?.();
    this.clipboardArrowModifierHandoff = false;
    const row = this.getCurrentRows()[targetRowIdx];
    const colKey = this.activeCell?.colKey;
    const fromPatientCell = ["name", "chartNo"].includes(colKey) && this.activeCell.rowIdx === targetRowIdx &&
      Boolean(String(query ?? "").trim()) &&
      String(row?.[colKey] ?? "").trim().toLowerCase() === String(query).trim().toLowerCase();
    this.searchNotFoundReturnTarget = {
      date: this.currentDate, row: fromPatientCell ? row : null, rowIdx: targetRowIdx,
      colKey: fromPatientCell ? colKey : "name", fromPatientCell
    };
    const modal = this.elSearchNotFoundModal ||
      (typeof document !== "undefined" ? document.getElementById?.("searchNotFoundModal") : null);
    const msgEl = this.elSearchNotFoundMessage ||
      (typeof document !== "undefined" ? document.getElementById?.("searchNotFoundMessage") : null);
    const btnClose = this.elBtnCloseSearchNotFound ||
      (typeof document !== "undefined" ? document.getElementById?.("btnCloseSearchNotFound") : null);

    if (msgEl) msgEl.textContent = message;

    if (modal) {
      modal.inert = false;
      modal.style.display = "flex";
      btnClose?.focus();

      const handleKey = (e) => {
        const rawKey = ["Process", "Unidentified"].includes(e.key) && e.code ? e.code : e.key;
        const isEnter = rawKey === "Enter" || rawKey === "NumpadEnter" || e.keyCode === 13;
        const isEscape = rawKey === "Escape" || e.keyCode === 27;
        if (isEnter || isEscape) {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation?.();
          cleanup();
          this.closeSearchNotFoundModal();
        }
      };

      const cleanup = () => {
        document.removeEventListener?.("keydown", handleKey, true);
        this._searchNotFoundCleanup = null;
      };

      this._searchNotFoundCleanup = cleanup;
      document.addEventListener?.("keydown", handleKey, true);
    } else if (typeof alert === "function") {
      alert(message);
    }
  }

  closeSearchNotFoundModal({ skipFocusRestore = false } = {}) {
    this._searchNotFoundCleanup?.();
    this._searchNotFoundCleanup = null;
    this.cancelSheetPointerInteraction?.();
    this.directHistorySearchKeyHeld = false;
    this.directHistorySearchKeyHeldUntil = 0;
    this.historyApplyBlockedKey = null;
    this.guardNextCellInput = false;
    this.presetLeftKeyHeld = false;
    this.leftEditHandoffUntil = 0;
    this.clearEditorNavigationHandoff?.();
    this.clipboardArrowModifierHandoff = false;
    const domModal = typeof document !== "undefined" ? document.getElementById?.("searchNotFoundModal") : null;
    const modal = this.elSearchNotFoundModal || domModal;
    if (modal) {
      if (typeof document !== "undefined" && modal.contains?.(document.activeElement)) {
        document.activeElement.blur?.();
      }
      modal.style.display = "none";
    }
    if (domModal && domModal !== modal) {
      domModal.style.display = "none";
    }
    const target = this.searchNotFoundReturnTarget;
    this.searchNotFoundReturnTarget = null;
    if (skipFocusRestore) {
      this.historyOriginSelection = undefined;
      return;
    }
    const rows = this.getCurrentRows?.() || [];
    let restored = false;
    if (target?.date === this.currentDate) {
      const originIdx = target.row ? rows.indexOf(target.row) : -1;
      const fallbackPatientIdx = originIdx < 0 && target.fromPatientCell && Number.isInteger(target.rowIdx) && target.rowIdx >= 0 && target.rowIdx < rows.length
        ? target.rowIdx : -1;
      const resolvedOriginIdx = originIdx >= 0 ? originIdx : fallbackPatientIdx;
      // General searches resume immediately after the last named row, including gaps.
      const rowIdx = resolvedOriginIdx >= 0 ? resolvedOriginIdx : rows.findLastIndex(row => String(row?.name ?? "").trim()) + 1;
      if (rowIdx >= rows.length) this.addNewRow(false);
      const colKey = resolvedOriginIdx >= 0 ? target.colKey || "name" : "name";
      const cell = this.elTableBody?.querySelector?.(`[data-row="${rowIdx}"][data-col="${colKey}"]`);
      if (cell) {
        this.selectCell(rowIdx, colKey, cell, resolvedOriginIdx < 0);
        this.ensureCurrentCellVisible(cell);
        this.focusSelectedCellEditor();
        restored = true;
      }
    }
    if (!restored) {
      if (!this.activeCell && rows.length && this.elTableBody) {
        const fallbackRow = Math.max(0, Math.min(rows.length - 1, this.selectedRowIdx ?? 0));
        const fallbackCol = this.selectedColKey || "no";
        const fallbackCell = this.elTableBody.querySelector?.(`[data-row="${fallbackRow}"][data-col="${fallbackCol}"]`);
        if (fallbackCell) {
          this.selectCell(fallbackRow, fallbackCol, fallbackCell, false);
        }
      }
      if (this.activeCell || this.crossDateSelection) {
        this.focusSelectedCellEditor?.();
      } else {
        this.elSheetContainer?.focus?.({ preventScroll: true });
      }
    }
    this.historyOriginSelection = undefined;
    if (this.cloudPullDeferred && !this.pendingSyncDates?.has(this.currentDate) &&
        !(this.isCellInteractionActive?.() ?? this.isEditingCell())) {
      this.cloudPullDeferred = false;
      setTimeout(() => {
        if (!(this.isCellInteractionActive?.() ?? this.isEditingCell()) && !this.pendingSyncDates?.has(this.currentDate)) {
          void this.pullFromCloud?.(this.currentDate, false, { checkVersion: true });
        }
      }, 80);
    }
  }

  preparePatientHistorySearch(query, targetRowIdx, cancelled = null) {
    // Start refresh first: a changed cloud client must discard its old cache.
    const refresh = this.supabaseClient ? this.loadSearchHistory() : null;
    const field = this.isChartNumberQuery(query) ? "chartNo" : "name";
    const snapshot = () => {
      const searchStore = this.getSearchDataStore();
      const exists = field === "name" ? this.hasRecordedPatientName(query, targetRowIdx, searchStore)
        : this.hasRecordedPatientValue(query, targetRowIdx, field, searchStore);
      return { searchStore, exists };
    };
    const result = snapshot();
    // A local hit can open immediately, even on the first cloud connection.
    // A miss must await refresh before claiming that the patient has no history.
    if (!result.exists && refresh) {
      const ready = cancelled ? Promise.race([refresh.then(() => true), cancelled.then(() => false)])
        : refresh.then(() => true);
      // Closing a large-history search must not start another full merge.
      return ready.then(refreshed => refreshed ? snapshot() : result);
    }
    return result;
  }

  async searchPatientHistory(query, targetRowIdx) {
    this.closeSearchPromptModal({ restoreFocus: false });
    const requestId = this.patientHistorySearchRequestId = (this.patientHistorySearchRequestId || 0) + 1;
    const date = this.currentDate;
    try {
      const lookup = this.preparePatientHistorySearch(query, targetRowIdx);
      const result = lookup?.then ? await lookup : lookup;
      if (requestId !== this.patientHistorySearchRequestId || date !== this.currentDate) return false;
      const { searchStore, exists } = result;
      // A repeated IME shortcut can open a prompt while cloud history is loading.
      if (this.elSearchPromptModal?.style.display === "flex") this.closeSearchPromptModal({ restoreFocus: false });
      if (!exists) {
        if (this.supabaseClient && this.searchHistoryLoadError) {
          this.showSaveIndicator("검색 기록을 불러오지 못했습니다. 연결을 확인한 뒤 다시 검색해 주세요.", true);
          if (!this.isSearchDialogOpen?.()) this.restoreSheetFocusAfterModal?.(this.elSearchPromptModal);
          return false;
        }
        this.showSearchNotFoundModal("일치하는 환자 내역이 없습니다.", { query, targetRowIdx });
        return false;
      }
      this.searchAllDates(query, targetRowIdx, { searchStore });
      return true;
    } catch (_) {
      if (requestId === this.patientHistorySearchRequestId && date === this.currentDate) this.handleHistorySearchFailure();
      return false;
    }
  }

  handleHistorySearchFailure() {
    this.inputHealth?.record('search');
    this.showSaveIndicator("검색을 완료하지 못했습니다. 다시 검색해 주세요.", true);
    if (!this.isSearchDialogOpen?.() && !this.isBlockingModalOpen?.() && !this.isEditingCell?.()) {
      this.restoreSheetFocusAfterModal?.(this.elSearchPromptModal);
    }
  }

  async submitSearchPrompt() {
    if (!this.elSearchPromptInput || this.searchPromptSubmitting) return;
    const rawTyped = typeof this.assembleHangul === "function"
      ? this.assembleHangul(this.elSearchPromptInput.value)
      : this.elSearchPromptInput.value;
    if (rawTyped !== this.elSearchPromptInput.value && this.elSearchPromptInput.dataset?.nativeComposing !== "true") {
      this.elSearchPromptInput.value = rawTyped;
    }
    const currentTyped = rawTyped.trim();
    if (currentTyped && this._searchPromptACExplicit && this._searchPromptACSuggestions?.[this._searchPromptACIndex] &&
        String(this._searchPromptACSuggestions?.[0]?.value ?? "").trim() === currentTyped) {
      this.elSearchPromptInput.value = this._searchPromptACSuggestions[this._searchPromptACIndex].value;
    }
    // The first option always searches the current input unchanged.
    const finalRaw = typeof this.assembleHangul === "function"
      ? this.assembleHangul(this.elSearchPromptInput.value)
      : this.elSearchPromptInput.value;
    const q = finalRaw.trim();
    const targetIdx = this.searchPromptTargetRowIdx;
    if (!q) {
      if (this.elSearchPromptModal?.style?.display === "flex" &&
          typeof document !== "undefined" && document.activeElement !== this.elSearchPromptInput) {
        this.elSearchPromptInput.focus?.({ preventScroll: true });
      }
      return;
    }
    this.patientHistorySearchRequestId = (this.patientHistorySearchRequestId || 0) + 1;
    this.searchPromptSubmitting = true;
    const requestId = this.searchPromptRequestId || 0;
    const submission = {query:q};
    const cancelled = new Promise(resolve => { submission.cancel = resolve; });
    this.searchPromptSubmission = submission;
    const button = this.elBtnSearchPromptSubmit;
    const submitButtonWasFocused = Boolean(button && typeof document !== "undefined" && document.activeElement === button);
    if (button && this.searchPromptSubmitLabel === undefined) this.searchPromptSubmitLabel = button.innerHTML;
    if (button) { button.disabled = true; button.textContent = "검색 중"; }
    if (submitButtonWasFocused && this.elSearchPromptModal?.style?.display === "flex") {
      this.elSearchPromptInput.focus?.({ preventScroll: true });
    }
    let closedForResults = false;
    this.elSearchPromptInput.setAttribute?.("aria-busy", "true");
    try {
      const lookup = this.preparePatientHistorySearch(q, targetIdx, cancelled);
      if (lookup?.then && this.elSearchPromptModal?.style?.display === "flex" &&
          typeof document !== "undefined" && document.activeElement !== this.elSearchPromptInput) {
        this.elSearchPromptInput.focus?.({ preventScroll: true });
      }
      const { searchStore, exists } = lookup?.then ? await lookup : lookup;
      // Closing or reopening the dialog must invalidate its old async result.
      if (this.searchPromptSubmission !== submission || (this.searchPromptRequestId || 0) !== requestId) return;
      // Ignore the active draft row: typing a new name does not establish history.
      const normalized = q.toLowerCase();
      const searchByChart = this.isChartNumberQuery(q);
      // loadSearchHistory already refreshes expired or incomplete history.
      // A miss must not force a second full download of the same date range.
      if (!exists) {
        if (this.supabaseClient && this.searchHistoryLoadError) {
          this.showSaveIndicator("검색 기록을 불러오지 못했습니다. 연결을 확인한 뒤 다시 검색해 주세요.", true);
          return;
        }
        this.closeSearchPromptModal({ restoreFocus: false });
        closedForResults = true;
        this.showSearchNotFoundModal("일치하는 환자 내역이 없습니다.", { query: q, targetRowIdx: targetIdx });
        return;
      }
      this.closeSearchPromptModal({ restoreFocus: false });
      closedForResults = true;
      const targetRow = this.getCurrentRows()[targetIdx];
      const field = searchByChart ? "chartNo" : "name";
      const focusCurrentTarget = String(targetRow?.[field] ?? "").trim().toLowerCase() === normalized;
      this.searchAllDates(q, targetIdx, { focusCurrentTarget, searchStore });
    } catch (error) {
      if (this.searchPromptSubmission === submission || closedForResults) this.handleHistorySearchFailure();
    } finally {
      if (this.searchPromptSubmission === submission) {
        this.cancelSearchPromptSubmission();
        if (this.elSearchPromptModal?.style.display === "flex") this.elSearchPromptInput.focus?.({ preventScroll: true });
      }
    }
  }

}
