// In-cell completion is a visual overlay; candidate text never enters the native input.
class PTCellInputTools {
  isPlainEnterEvent(event) {
    if (!event || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
    return event.key === 'Enter' ||
      (['Process', 'Unidentified'].includes(event.key) &&
       (event.code === 'Enter' || event.code === 'NumpadEnter' || event.keyCode === 13 || event.which === 13));
  }

  handleSelectedTextCellEnter(event) {
    if (!this.isPlainEnterEvent(event) ||
        !['no','chartNo','name','part','memo','specialNote'].includes(this.activeCell?.colKey)) return false;
    const {rowIdx,colKey} = this.activeCell;
    const cell = this.elTableBody.querySelector(`[data-row="${rowIdx}"][data-col="${colKey}"]`);
    if (!cell) return false;
    event.preventDefault(); event.stopPropagation();
    // A held Apply key must not turn the destination into a caret editor.
    if (event.repeat && colKey === 'no') return true;
    this.startInlineEdit(rowIdx, colKey, cell);
    return true;
  }

  handleEmptyCellEnter(event, armedInput = null) {
    if (!this.isPlainEnterEvent(event) || !this.activeCell) return false;
    const { rowIdx, colKey } = this.activeCell;
    // Dedicated Enter handlers open picker options or activate special-note editing.
    if (['gender', 'writer', 'prescription', 'extra', 'specialNote'].includes(colKey)) return false;
    if (String(this.getCurrentRows()[rowIdx]?.[colKey] ?? '').trim()) return false;
    event.preventDefault(); event.stopPropagation();
    // blur may remove an armed editor itself; do not remove it twice.
    armedInput?.blur?.();
    if (armedInput?.isConnected !== false) armedInput?.remove();
    this.selectAutocompleteRightCell(rowIdx, colKey);
    this.focusSelectedCellEditor();
    return true;
  }

  hasNavigationInputGuard(input) {
    if (input?.dataset?.navigationInputGuard !== 'true') return false;
    const guardUntil = Number(input.dataset.navigationInputGuardUntil) || 0;
    if (guardUntil && Date.now() > guardUntil) {
      delete input.dataset.navigationInputGuard;
      delete input.dataset.navigationInputGuardUntil;
      return false;
    }
    return true;
  }

  blockInheritedNavigationInput(input, event, originalValue) {
    if (!this.hasNavigationInputGuard(input)) return false;
    if (['insertFromPaste', 'insertFromDrop'].includes(event.inputType)) {
      delete input.dataset.navigationInputGuard;
      delete input.dataset.navigationInputGuardUntil;
      return false;
    }
    if (event.cancelable) event.preventDefault();
    if (input.value !== originalValue) {
      input.value = originalValue;
      if (input.classList?.contains('is-armed') || input === this.elSearchPromptInput) {
        input.setSelectionRange?.(0, originalValue.length);
      }
    }
    if (input.classList?.contains('is-armed')) {
      input.dataset.composing = 'false';
      input.dataset.nativeComposing = 'false';
    }
    return true;
  }

  releaseNavigationInputGuard(input, event) {
    if (!input?.dataset) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const keyLower = String(event.key || '').toLowerCase();
    const isFKey = event.code === 'KeyF' || event.keyCode === 70 || keyLower === 'f' || keyLower === 'ㄹ';
    if (!event.repeat) {
      if (this.directHistorySearchKeyHeld && this.directHistorySearchKeyHeldUntil && Date.now() >= this.directHistorySearchKeyHeldUntil) {
        this.directHistorySearchKeyHeld = false;
        this.directHistorySearchKeyHeldUntil = 0;
      }
      if (this.historyApplyBlockedKey === 'f' && this.historySearchKeyAt && Date.now() - this.historySearchKeyAt >= 260) {
        this.historyApplyBlockedKey = null;
      }
    }
    // Some IMEs report Process/229 with no physical code after Ctrl+F.
    // A dropped shortcut keyup must not discard the new composition.
    const allowPromptFKey = Boolean(
      input === this.elSearchPromptInput &&
      !input._guardInheritedComposition &&
      !this.isDirectHistorySearchKeyBlocked?.(event) &&
      Date.now() - (this.historySearchKeyAt || 0) >= 90
    );
    const isSearchPromptCleanKey = Boolean(
      input === this.elSearchPromptInput &&
      !event.repeat &&
      (!isFKey || allowPromptFKey) &&
      ((event.key === 'Process' || event.keyCode === 229) || allowPromptFKey) &&
      !this.isHangulToggleKeyEvent(event)
    );
    if (!isSearchPromptCleanKey && (this.directHistorySearchKeyHeld || this.historyApplyBlockedKey === 'f') &&
        (isFKey || event.repeat || !event.code || event.code === 'Unidentified')) return;
    // A fresh physical typing key proves that this cell owns the next input.
    const isTypingKey = isSearchPromptCleanKey ||
      (event.key?.length === 1 && !['Process', 'Unidentified'].includes(event.key)) ||
      /^(Key[A-Z]|Digit[0-9]|Numpad[0-9]|Space|Backspace|Delete|Enter|NumpadEnter|Tab)$/.test(event.code || '');
    if (isTypingKey) {
      delete input.dataset.navigationInputGuard;
      delete input.dataset.navigationInputGuardUntil;
      this.leftEditHandoffUntil = 0;
      this._editorExitKeyHeld = null;
      this._editorExitKeyHeldUntil = 0;
      this._imeExitHandoff = null;
      if (input) {
        input._imeCaretHandoff = null;
        input._imeAutocompleteNavHandoff = null;
      }
    }
  }

  endNativeCellEditing(input) {
    // Finalize the OS composition on its original editor before removing it
    // or focusing the next cell, so pending text cannot follow the focus.
    if (document.activeElement === input) input.blur();
    input.dataset.nativeComposing = 'false';
    input.dataset.composing = 'false';
  }

  focusSelectedCellEditor() {
    const selected = this.activeCell;
    const history = this.crossDateSelection;
    const historyInput = history && history.minRow === history.maxRow && history.minCol === 9 && history.maxCol === 9
      ? this.elTableBody?.querySelector(`[data-cross-idx="${history.endRow}"][data-cross-col="specialNote"] input`) : null;
    const input = historyInput || (selected && this.elTableBody?.querySelector(
      `[data-row="${selected.rowIdx}"][data-col="${selected.colKey}"] input`));
    // Keep the destination's native input focused before the first IME key.
    // Moving focus to the sheet makes the first composing key create/refocus an editor.
    if (input && typeof input.focus === 'function' && input.isConnected !== false &&
        input.dataset?.committed !== 'true') {
      input.focus({ preventScroll: true });
    } else {
      this.elSheetContainer?.focus?.({ preventScroll: true });
    }
  }

  selectAutocompleteLeftCell(rowIdx, colKey) {
    this.guardNextCellInput = true;
    this.leftEditHandoffUntil = Date.now() + 100;
    this.selectAutocompleteAdjacentCell(rowIdx, colKey, -1);
  }

  selectAutocompleteRightCell(rowIdx, colKey) {
    this.selectAutocompleteAdjacentCell(rowIdx, colKey, 1);
  }

  selectAutocompleteAdjacentCell(rowIdx, colKey, direction) {
    const columns = ["no", "gender", "chartNo", "name", "part", "prescription", "extra", "writer", "memo", "specialNote"];
    const index = columns.indexOf(colKey);
    if (index < 0) return;
    const targetKey = columns[Math.max(0, Math.min(columns.length - 1, index + direction))];
    const cell = this.elTableBody.querySelector(`[data-row="${rowIdx}"][data-col="${targetKey}"]`);
    if (!cell || targetKey === "gender") this.guardNextCellInput = false;
    if (cell) this.selectCell(rowIdx, targetKey, cell, false);
  }

  beginEditorNavigationHandoff(event, input = null, explicitKey = null) {
    const rawName = explicitKey || (["Process", "Unidentified"].includes(event?.key) && event?.code
      ? event.code : (event?.key || event?.code || ""));
    const key = rawName === "NumpadEnter" || event?.code === "NumpadEnter" ? "Enter" : rawName;
    if (!key) return;
    const now = Date.now();
    const imeActive = Boolean(
      event?.isComposing ||
      event?.key === "Process" ||
      event?.keyCode === 229 ||
      input?.dataset?.composing === "true" ||
      input?.dataset?.nativeComposing === "true" ||
      input?._forcedCorrectionProjection ||
      input?._forcedCorrectionApplied ||
      input?.dataset?.writerKeyValue !== undefined ||
      (input?._lastCompositionEndAt && now - input._lastCompositionEndAt < 100)
    );
    if (imeActive || key === "ArrowLeft") {
      this.guardNextCellInput = true;
    }
    this._editorExitKeyHeld = key;
    this._editorExitKeyHeldUntil = now + 220;
    this._imeExitHandoff = {
      key,
      until: now + 100,
      allowPlainReplay: imeActive
    };
    if (key === "ArrowLeft") {
      this.presetLeftKeyHeld = true;
      this._presetLeftKeyHeldUntil = now + 220;
      this.leftEditHandoffUntil = now + 100;
    }
  }

  releaseEditorNavigationKey(event) {
    if (!event) return;
    if (event.key === "ArrowLeft" || event.code === "ArrowLeft") {
      this.presetLeftKeyHeld = false;
      this._presetLeftKeyHeldUntil = 0;
    }
    if (!this._editorExitKeyHeld) return;
    const rawName = ["Process", "Unidentified"].includes(event.key) && event.code
      ? event.code : (event.key || event.code || "");
    const keyCodeName = rawName === "NumpadEnter" || event.code === "NumpadEnter" ? "Enter" : rawName;
    if (!keyCodeName || ["Process", "Unidentified"].includes(keyCodeName) ||
        keyCodeName === this._editorExitKeyHeld || event.code === this._editorExitKeyHeld) {
      this._editorExitKeyHeld = null;
      this._editorExitKeyHeldUntil = 0;
    }
  }

  clearEditorNavigationHandoff() {
    this.presetLeftKeyHeld = false;
    this._presetLeftKeyHeldUntil = 0;
    this.leftEditHandoffUntil = 0;
    this._editorExitKeyHeld = null;
    this._editorExitKeyHeldUntil = 0;
    this._imeExitHandoff = null;
  }

  releaseNonMatchingNavigationHandoff(event) {
    if (!event || event.ctrlKey || event.metaKey || event.altKey) return;
    const rawName = ["Process", "Unidentified"].includes(event.key) && event.code
      ? event.code : (event.key || event.code || "");
    const keyCodeName = rawName === "NumpadEnter" || event.code === "NumpadEnter" ? "Enter" : rawName;
    if (!keyCodeName || ["Process", "Unidentified", "Shift", "Control", "Alt", "Meta", "CapsLock", "HangulMode", "Lang1"].includes(keyCodeName)) {
      return;
    }
    if (keyCodeName !== "ArrowLeft" && event.code !== "ArrowLeft") {
      this.presetLeftKeyHeld = false;
      this._presetLeftKeyHeldUntil = 0;
      this.leftEditHandoffUntil = 0;
    }
    if (this._editorExitKeyHeld && keyCodeName !== this._editorExitKeyHeld && event.code !== this._editorExitKeyHeld) {
      this._editorExitKeyHeld = null;
      this._editorExitKeyHeldUntil = 0;
    }
    if (this._imeExitHandoff && keyCodeName !== this._imeExitHandoff.key && event.code !== this._imeExitHandoff.key) {
      this._imeExitHandoff = null;
    }
  }

  consumeImeNavigationReplay(event) {
    if (!event || event.ctrlKey || event.metaKey || event.altKey) return false;
    const rawName = ["Process", "Unidentified"].includes(event.key) && event.code
      ? event.code : (event.key || event.code || "");
    const keyCodeName = rawName === "NumpadEnter" || event.code === "NumpadEnter" ? "Enter" : rawName;
    if (!keyCodeName || (event.shiftKey && keyCodeName !== "Tab")) return false;
    const now = Date.now();
    const consume = () => {
      event.preventDefault?.();
      event.stopImmediatePropagation?.();
      event.stopPropagation?.();
      return true;
    };

    if (this._editorExitKeyHeld === keyCodeName) {
      if (event.repeat) {
        if (now < (this._editorExitKeyHeldUntil || 0) + 1800) return consume();
        this._editorExitKeyHeld = null;
        this._editorExitKeyHeldUntil = 0;
      } else if (now < (this._editorExitKeyHeldUntil || 0)) {
        if (this._imeExitHandoff?.key === keyCodeName) {
          this._imeExitHandoff.allowPlainReplay = false;
        }
        return consume();
      } else {
        this._editorExitKeyHeld = null;
        this._editorExitKeyHeldUntil = 0;
      }
    }

    const isImeOrRepeat = Boolean(event.isComposing || event.key === "Process" || event.keyCode === 229 || event.repeat);
    const handoff = this._imeExitHandoff;
    if (isImeOrRepeat && this.hasNavigationInputGuard(event.target) &&
        ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Enter", "Tab"].includes(keyCodeName) &&
        (!handoff || handoff.key === keyCodeName)) {
      return consume();
    }

    if (!handoff) return false;
    if (now >= handoff.until) {
      this._imeExitHandoff = null;
      return false;
    }
    if (keyCodeName !== handoff.key) return false;
    if (isImeOrRepeat) return consume();
    if (handoff.allowPlainReplay) {
      handoff.allowPlainReplay = false;
      return consume();
    }
    return false;
  }

  consumePresetLeftRepeat(event) {
    if (this.consumeImeNavigationReplay(event)) return true;
    if (!(event.key === 'ArrowLeft' || event.code === 'ArrowLeft') || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
    // An IME can deliver another Process/229 arrow after keyup has released the
    // original key. The destination still belongs to that same handoff.
    const inherited = this.hasNavigationInputGuard(event.target) &&
      (event.isComposing || event.key === 'Process' || event.keyCode === 229 || event.repeat);
    // Some IMEs replay a plain ArrowLeft (without Process/229 or repeat) after
    // composition commits and keyup. It still belongs to the editor handoff.
    const replay = Date.now() < (this.leftEditHandoffUntil || 0);
    if (this.presetLeftKeyHeld && !event.repeat && this._presetLeftKeyHeldUntil && Date.now() >= this._presetLeftKeyHeldUntil) {
      this.presetLeftKeyHeld = false;
      this._presetLeftKeyHeldUntil = 0;
    }
    if (!this.presetLeftKeyHeld && !inherited && !replay) return false;
    event.preventDefault(); event.stopImmediatePropagation?.(); event.stopPropagation(); return true;
  }

  getInlineCompletionSuffix(query, candidate) {
    if (!query || !candidate || query === candidate) return '';
    const split = text => Array.from(text, char => {
      const code = char.charCodeAt(0) - 0xac00;
      if (code < 0 || code > 11171) return char;
      const initial = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ'[Math.floor(code / 588)];
      const vowel = 'ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ'[Math.floor(code % 588 / 28)];
      const final = ['', 'ㄱ','ㄲ','ㄳ','ㄴ','ㄵ','ㄶ','ㄷ','ㄹ','ㄺ','ㄻ','ㄼ','ㄽ','ㄾ','ㄿ','ㅀ','ㅁ','ㅂ','ㅄ','ㅅ','ㅆ','ㅇ','ㅈ','ㅊ','ㅋ','ㅌ','ㅍ','ㅎ'][code % 28];
      const compounds = {'ㄳ':'ㄱㅅ','ㄵ':'ㄴㅈ','ㄶ':'ㄴㅎ','ㄺ':'ㄹㄱ','ㄻ':'ㄹㅁ','ㄼ':'ㄹㅂ','ㄽ':'ㄹㅅ','ㄾ':'ㄹㅌ','ㄿ':'ㄹㅍ','ㅀ':'ㄹㅎ','ㅄ':'ㅂㅅ'};
      return initial + vowel + (compounds[final] || final);
    });
    if (candidate.toLowerCase().startsWith(query.toLowerCase())) return candidate.slice(query.length);
    const parts = split(candidate), entered = split(query).join('');
    const full = parts.join('');
    let consumed = entered.length;
    if (!full.toLowerCase().startsWith(entered.toLowerCase())) {
      if (!this.matchesHangulPrefix(candidate, query, true) || !/[ㄱ-ㅎ]$/.test(query)) return '';
      consumed = parts.slice(0, query.length - 1).join('').length + 1;
    }
    let offset = 0;
    for (let index = 0; index < parts.length; index++) {
      if (offset + parts[index].length > consumed) {
        return this.assembleHangul(parts[index].slice(consumed - offset)) + candidate.slice(index + 1);
      }
      offset += parts[index].length;
      if (offset === consumed) return candidate.slice(index + 1);
    }
    return '';
  }

  clearInlineAutocompletePreview() {
    this.inlineAutocompletePreview?.remove();
    this.inlineAutocompletePreview = null;
    this.inlineAutocompleteInput?.classList.remove('has-inline-completion');
    this.inlineAutocompleteInput?.refreshEditorColors?.();
    this.inlineAutocompleteInput = null;
  }

  updateEditorTextColors(row, key, value) {
    const rich = this.getEffectiveCellRichText(row, key);
    if (!rich || rich.text === value || !Array.isArray(rich.colors)) return;
    const old = rich.text;
    let start = 0, suffix = 0;
    while (start < Math.min(old.length, value.length) && old[start] === value[start]) start++;
    while (suffix < Math.min(old.length, value.length) - start && old[old.length - 1 - suffix] === value[value.length - 1 - suffix]) suffix++;
    const inserted = value.length - start - suffix;
    const color = rich.colors[start] ?? rich.colors[start - 1] ?? null;
    const next = { ...rich, text: value, colors: [
      ...rich.colors.slice(0, start), ...Array(inserted).fill(color),
      ...(suffix ? rich.colors.slice(old.length - suffix) : [])
    ] };
    if (rich.styles) {
      const style = rich.styles[start] ?? rich.styles[start - 1] ?? null;
      next.styles = [...rich.styles.slice(0, start),
        ...Array.from({length: inserted}, () => style ? {...style} : null),
        ...(suffix ? rich.styles.slice(old.length - suffix) : [])];
    }
    row._richText[key] = next;
  }

  getEditorTextLeft(input, font, value = input.value) {
    const left = parseFloat(font.paddingLeft) || 0;
    let offset = 0;
    if (['center', 'right'].includes(font.textAlign)) {
      this.editorMeasurementCanvas ||= document.createElement('canvas');
      const context = this.editorMeasurementCanvas.getContext('2d');
      context.font = font.font;
      const width = context.measureText(value).width + (parseFloat(font.letterSpacing) || 0) * value.length;
      const available = input.clientWidth - left - (parseFloat(font.paddingRight) || 0);
      offset = Math.max(0, available - width) / (font.textAlign === 'center' ? 2 : 1);
    }
    return input.offsetLeft + left + offset - input.scrollLeft;
  }

  refreshEditorTextColors(input, cellElement, row, key) {
    input.editorColorPreview?.remove();
    input.classList.remove?.('has-editor-colors', 'has-editor-typography');
    if (!input.isConnected || input.classList.contains('is-armed') || input.classList.contains('has-inline-completion')) return;
    const rich = this.getEffectiveCellRichText(row, key);
    if (rich?.text !== input.value || (!rich.colors?.some(Boolean) && !rich.styles?.some(Boolean))) return;
    const font = getComputedStyle(input);
    const preview = document.createElement('span');
    preview.className = 'inline-editor-color-preview';
    preview.setAttribute('aria-hidden', 'true');
    this.renderColoredText(preview, row, key);
    preview.style.left = `${this.getEditorTextLeft(input, font)}px`;
    preview.style.top = `${input.offsetTop}px`;
    preview.style.height = `${input.offsetHeight}px`;
    input.classList.add('has-editor-colors');
    input.editorColorPreview = preview;
    cellElement.append(preview);
    if (rich.styles?.some(style => style?.fontSize || style?.fontWeight)) {
      input.classList.add('has-editor-typography');
      this.paintRichEditorSelection(input, preview);
    }
  }

  // A native input owns typing/IME/clipboard. Its mirror owns variable-width
  // text, caret and selection geometry, since native inputs have one font only.
  getRichEditorOffsets(preview) {
    const rect = preview.getBoundingClientRect();
    const offsets = [0];
    const range = document.createRange();
    for (const span of preview.children) {
      if (span.classList.contains('inline-completion-suffix')) continue;
      const node = span.firstChild;
      if (node?.nodeType !== 3) continue;
      for (let i = 0; i < node.length; i++) {
        range.setStart(node, i); range.setEnd(node, i + 1);
        offsets.push(range.getBoundingClientRect().right - rect.left);
      }
    }
    return offsets;
  }

  paintRichEditorSelection(input, preview) {
    const offsets = this.getRichEditorOffsets(preview);
    const start = Math.min(input.selectionStart, offsets.length - 1);
    const end = Math.min(input.selectionEnd, offsets.length - 1);
    const cursor = input.selectionDirection === 'backward' ? start : end;
    const font = getComputedStyle(input);
    const left = input.offsetLeft + (parseFloat(font.paddingLeft) || 0);
    const available = input.clientWidth - (parseFloat(font.paddingLeft) || 0) - (parseFloat(font.paddingRight) || 0);
    const width = offsets.at(-1);
    let scroll = input.richScrollLeft || 0;
    if (offsets[cursor] - scroll > available - 2) scroll = offsets[cursor] - available + 2;
    if (offsets[cursor] < scroll) scroll = offsets[cursor];
    scroll = Math.max(0, Math.min(scroll, Math.max(0, width - available + 2)));
    input.richScrollLeft = scroll;
    const align = width < available && ['center', 'right'].includes(font.textAlign)
      ? (available - width) / (font.textAlign === 'center' ? 2 : 1) : 0;
    preview.style.left = `${left + align - scroll}px`;
    if (start !== end) {
      const selection = document.createElement('span'); selection.className = 'rich-editor-selection';
      selection.style.left = `${offsets[start]}px`; selection.style.width = `${offsets[end] - offsets[start]}px`;
      preview.append(selection);
    } else {
      const caret = document.createElement('span'); caret.className = 'rich-editor-caret';
      caret.style.left = `${offsets[cursor]}px`; preview.append(caret);
    }
    if (input.richPointerBound) return;
    input.richPointerBound = true;
    input.addEventListener('pointerdown', event => {
      if (!input.classList.contains('has-editor-typography') || event.button !== 0) return;
      event.preventDefault(); input.focus({preventScroll:true});
      const indexAt = x => {
        const mirror = input.editorColorPreview;
        const positions = this.getRichEditorOffsets(mirror);
        const target = x - mirror.getBoundingClientRect().left;
        let index = 0;
        while (index < positions.length - 1 && target > (positions[index] + positions[index + 1]) / 2) index++;
        // Do not split a surrogate pair when clicking an emoji.
        if (index && /[\uD800-\uDBFF]/.test(input.value[index - 1]) && /[\uDC00-\uDFFF]/.test(input.value[index] || '')) index++;
        return index;
      };
      const anchor = event.shiftKey ? input.selectionStart : indexAt(event.clientX);
      const move = e => {
        const end = indexAt(e.clientX);
        input.setSelectionRange(Math.min(anchor, end), Math.max(anchor, end), end < anchor ? 'backward' : 'forward');
        input.refreshEditorColors();
      };
      move(event);
      const stop = () => {
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', stop);
        input.removeEventListener('blur', stop);
      };
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', stop, {once:true});
      input.addEventListener('blur', stop, {once:true});
    });
  }

  getInlineCompletionParts(query, candidate) {
    if (!this.getInlineCompletionSuffix(query, candidate)) return null;
    // Render complete candidate syllables instead of separated compatibility jamo.
    // Native editing still receives the original query (e.g. ㅇ or 잋).
    const prefixLength = Math.min(query.length, candidate.length);
    return { prefix: candidate.slice(0, prefixLength), suffix: candidate.slice(prefixLength) };
  }

  getCompletionJamo(char) {
    const code = char.charCodeAt(0) - 0xac00;
    if (code < 0 || code > 11171) return [char];
    const initial = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ'[Math.floor(code / 588)];
    const vowel = 'ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ'[Math.floor(code % 588 / 28)];
    const final = ['', 'ㄱ','ㄲ','ㄳ','ㄴ','ㄵ','ㄶ','ㄷ','ㄹ','ㄺ','ㄻ','ㄼ','ㄽ','ㄾ','ㄿ','ㅀ','ㅁ','ㅂ','ㅄ','ㅅ','ㅆ','ㅇ','ㅈ','ㅊ','ㅋ','ㅌ','ㅍ','ㅎ'][code % 28];
    const split = {'ㅘ':'ㅗㅏ','ㅙ':'ㅗㅐ','ㅚ':'ㅗㅣ','ㅝ':'ㅜㅓ','ㅞ':'ㅜㅔ','ㅟ':'ㅜㅣ','ㅢ':'ㅡㅣ',
      'ㄳ':'ㄱㅅ','ㄵ':'ㄴㅈ','ㄶ':'ㄴㅎ','ㄺ':'ㄹㄱ','ㄻ':'ㄹㅁ','ㄼ':'ㄹㅂ','ㄽ':'ㄹㅅ','ㄾ':'ㄹㅌ','ㄿ':'ㄹㅍ','ㅀ':'ㄹㅎ','ㅄ':'ㅂㅅ'};
    return [initial, ...Array.from(split[vowel] || vowel), ...Array.from(split[final] || final)];
  }

  getInlineCompletionComponents(query, candidate) {
    if (!query || !candidate || query === candidate) return null;
    // A compact Korean query previews compact syllables even when the saved
    // candidate contains spaces; the popup and committed value keep its wording.
    const displayCandidate = /[가-힣ㄱ-ㅎ]/.test(query) && !/\s/.test(query)
      ? candidate.replace(/\s+/g, "") : candidate;
    const blocks = Array.from(displayCandidate, char => ({char, jamo: this.getCompletionJamo(char), typed: 0}));
    // Keep every typed syllable visible in its original position.
    // Space-insensitive or pending-initial matches belong in the popup
    // when the candidate cannot extend the exact typed glyphs.
    const typedChars = Array.from(query);
    if (typedChars.some((char, index) => {
      const block = blocks[index];
      if (!block) return true;
      const code = char.charCodeAt(0) - 0xac00;
      if (code >= 0 && code <= 11171) return !block.jamo.join('').startsWith(this.getCompletionJamo(char).join(''));
      if (/^[ㄱ-ㅎ]$/.test(char)) return this.getChosung(block.char) !== char;
      return block.char.toLowerCase() !== char.toLowerCase();
    })) return null;
    const entered = typedChars.flatMap(char => this.getCompletionJamo(char)).join('');
    if (blocks.flatMap(block => block.jamo).join('').toLowerCase().startsWith(entered.toLowerCase())) {
      let remaining = entered.length;
      for (const block of blocks) { block.typed = Math.min(remaining, block.jamo.length); remaining -= block.typed; }
    } else if (this.matchesHangulPrefix(candidate, query, true)) {
      Array.from(query).forEach((char, index) => { if (blocks[index]) blocks[index].typed = this.getCompletionJamo(char).length; });
    } else return null;
    return blocks;
  }

  getCompletionTextLayout(font, metrics) {
    const size = parseFloat(font.fontSize);
    const ascent = metrics.fontBoundingBoxAscent ?? metrics.actualBoundingBoxAscent ?? size;
    const descent = metrics.fontBoundingBoxDescent ?? metrics.actualBoundingBoxDescent ?? size * .25;
    const height = Math.max(size * 1.35, ascent + descent + 2);
    return { height, baseline: (height - ascent - descent) / 2 + ascent };
  }

  colorCompletionGlyphComponents(data, width, height, componentAt, typed, typedColor = [17, 17, 17]) {
    // Classify whole connected strokes, not individual pixels. A rounded or
    // slanted final consonant can cross the geometric split by a few pixels.
    const visited = new Uint8Array(width * height);
    for (let origin = 0; origin < width * height; origin++) {
      if (visited[origin] || !data[origin * 4 + 3]) continue;
      const stroke = [origin], votes = [];
      visited[origin] = 1;
      for (let cursor = 0; cursor < stroke.length; cursor++) {
        const index = stroke[cursor], x = index % width, y = Math.floor(index / width);
        const component = componentAt(x, y);
        votes[component] = (votes[component] || 0) + data[index * 4 + 3];
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
          const next = ny * width + nx;
          if (!visited[next] && data[next * 4 + 3]) { visited[next] = 1; stroke.push(next); }
        }
      }
      const component = votes.reduce((best, vote, index) => vote > (votes[best] || 0) ? index : best, 0);
      const total = votes.reduce((sum, vote) => sum + vote, 0);
      // Fonts can join an initial and a vowel into one connected shape (오, 홍).
      // Keep substantial components separate; absorb only small boundary spill
      // into the dominant stroke, such as the rising tip of an untyped ㄴ.
      const shared = votes.filter(vote => vote >= total * .2).length > 1;
      for (const index of stroke) {
        const part = shared ? componentAt(index % width, Math.floor(index / width)) : component;
        const color = part < typed ? typedColor : [146, 151, 158];
        data[index * 4] = color[0]; data[index * 4 + 1] = color[1]; data[index * 4 + 2] = color[2];
      }
    }
  }

  createPartialHangulPreview(block, font) {
    // Every preview glyph uses the same font baseline, including full black
    // and gray syllables. Never center individual ink bounds across fonts.
    const scale = 6;
    this.completionGlyphCache ||= new Map();
    const key = `${font.font}|${font.color}|${block.char}|${block.typed}`;
    let cached = this.completionGlyphCache.get(key);
    if (!cached) {
      const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
      ctx.font = font.font;
      const width = ctx.measureText(block.char).width;
      const { height, baseline } = this.getCompletionTextLayout(font, ctx.measureText('한Ag'));
      canvas.width = Math.ceil(width * scale); canvas.height = Math.ceil(height * scale);
      ctx.scale(scale, scale); ctx.font = font.font; ctx.fillStyle = block.typed === block.jamo.length ? (font.color || '#111') : '#92979e';
      ctx.fillText(block.char, 0, baseline);
      if (block.typed > 0 && block.typed < block.jamo.length && /[가-힣]/.test(block.char)) {
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height), data = pixels.data;
      let x0 = canvas.width, x1 = 0, y0 = canvas.height, y1 = 0;
      for (let y=0;y<canvas.height;y++) for(let x=0;x<canvas.width;x++) if(data[(y*canvas.width+x)*4+3]>30) {
        x0=Math.min(x0,x); x1=Math.max(x1,x); y0=Math.min(y0,y); y1=Math.max(y1,y);
      }
      const code = block.char.charCodeAt(0)-0xac00;
      const vowel = Math.floor(code%588/28), hasFinal = code%28!==0;
      const vertical = [0,1,2,3,4,5,6,7,20].includes(vowel);
      const mixed = [9,10,11,14,15,16,19].includes(vowel);
      const gap = (axis, fraction, from=0, to=1, min=.3, max=.75) => {
        const low=axis==='x'?x0:y0, high=axis==='x'?x1:y1;
        const start=Math.round(low+(high-low)*min), end=Math.round(low+(high-low)*max);
        let best=Math.round(low+(high-low)*fraction), score=Infinity;
        for(let p=start;p<=end;p++) {
          let ink=0;
          const a=axis==='x'?y0:x0,b=axis==='x'?y1:x1;
          for(let other=Math.round(a+(b-a)*from);other<=a+(b-a)*to;other++) {
            const x=axis==='x'?p:other,y=axis==='x'?other:p;
            ink+=data[(y*canvas.width+x)*4+3];
          }
          const rank=ink+Math.abs((p-low)/(high-low)-fraction)*30;
          if(rank<score){score=rank;best=p;}
        }
        return best;
      };
      const finalY=hasFinal?gap('y',.7,0,1,.56,.8):y1+1;
      const upperRatio=(finalY-y0)/(y1-y0);
      const divideX=gap('x',mixed?.55:.5,0,upperRatio,.35,.7);
      const vowelY=mixed
        ? gap('y',hasFinal?.35:.5,0,.65,.2,hasFinal?.5:.65)
        : gap('y',upperRatio*.7,0,1,upperRatio*.55,Math.min(.9,upperRatio*.88));
      const finalX=gap('x',.5,(finalY-y0)/(y1-y0),1,.35,.65);
      const vowelUnits=mixed?2:1;
      const finalUnits=block.jamo.length-1-vowelUnits;
      const typedColor = font.color?.match(/[\d.]+/g)?.slice(0, 3).map(Number) || [17, 17, 17];
      this.colorCompletionGlyphComponents(data, canvas.width, canvas.height, (x, y) => {
        if(y>=finalY) return 1+vowelUnits+(finalUnits>1&&x>=finalX?1:0);
        if(vertical) return x<divideX?0:1;
        if(mixed) return x<divideX&&y<vowelY?0:x>=divideX?2:1;
        return y<vowelY?0:1;
      }, block.typed, typedColor);
      ctx.putImageData(pixels,0,0);
      }
      cached={canvas,width,height};
      if(this.completionGlyphCache.size>=128) this.completionGlyphCache.delete(this.completionGlyphCache.keys().next().value);
      this.completionGlyphCache.set(key,cached);
    }
    const glyph = document.createElement('span'); glyph.className='inline-completion-glyph';
    const canvas = document.createElement('canvas'); canvas.width=cached.canvas.width;canvas.height=cached.canvas.height;
    canvas.getContext('2d').drawImage(cached.canvas,0,0);
    canvas.style.width=`${cached.width}px`;canvas.style.height=`${cached.height}px`;
    const text=document.createElement('span');text.className='inline-completion-glyph-text';text.textContent=block.char;
    glyph.append(canvas,text);return glyph;
  }

  repairDroppedEnglishInitial(str) {
    if (!str || typeof str !== 'string') return str;
    const ENG_TO_CHO = {
      r:0, R:1, s:2, e:3, E:4, f:5, a:6, q:7, Q:8, t:9, T:10, d:11, w:12, W:13, c:14, z:15, x:16, v:17, g:18
    };
    return str.replace(/(^|[^a-zA-Z0-9])([rRseEfaqQtTdwWczxvg])([가-힣\u314F-\u3163])/g, (match, prefix, letter, hangulChar) => {
      const choIndex = ENG_TO_CHO[letter] ?? ENG_TO_CHO[letter.toLowerCase()];
      if (choIndex === undefined) return match;
      const code = hangulChar.charCodeAt(0);

      if (code >= 0xAC00 && code <= 0xD7A3) {
        const offset = code - 0xAC00;
        const currentCho = Math.floor(offset / (21 * 28));
        const jung = Math.floor((offset % (21 * 28)) / 28);
        const jong = offset % 28;

        if (currentCho === 11) {
          return prefix + String.fromCharCode(0xAC00 + (choIndex * 21 + jung) * 28 + jong);
        }
        if (currentCho === choIndex) {
          return prefix + hangulChar;
        }
      }

      if (code >= 0x314F && code <= 0x3163) {
        const jung = code - 0x314F;
        return prefix + String.fromCharCode(0xAC00 + (choIndex * 21 + jung) * 28);
      }

      return match;
    });
  }

  assembleCellEditorText(input, value) {
    const prefix = input?._forcedCorrectionPrefix;
    // The replaced word is already committed. New Korean letters compose only
    // with the following draft, never with the final syllable of that word.
    const text = prefix && value.startsWith(prefix)
      ? prefix + this.assembleHangul(value.slice(prefix.length).normalize('NFC')) : this.assembleHangul(value.normalize('NFC'));
    return this.repairDroppedEnglishInitial(text);
  }

  normalizeCompletedHangulInput(input) {
    if (input.dataset.nativeComposing === 'true') return false;
    const value = input.value;
    const assembled = this.assembleCellEditorText(input, value);
    if (assembled === value) return false;
    const start = input.selectionStart, end = input.selectionEnd;
    const direction = input.selectionDirection;
    input.value = assembled;
    if (start !== null && end !== null) {
      input.setSelectionRange(this.assembleCellEditorText(input, value.slice(0, start)).length,
        this.assembleCellEditorText(input, value.slice(0, end)).length, direction);
    }
    return true;
  }

  updateInlineAutocompletePreview() {
    this.clearInlineAutocompletePreview();
    const state = this.autocompleteState;
    if (!state || !['name', 'chartNo', 'part', 'prescription', 'extra', 'memo', 'specialNote'].includes(state.colKey)) return;
    const { input, cellElement } = state;
    if ((input._forcedCorrectionProjection || (input._inputLanguage === 'eng' && input._nativeCellComposition)) && input.dataset.nativeComposing === 'true') {
      this.refreshNativeLanguagePreview(input);
      return;
    }
    input.refreshEditorColors?.();
    if (input.classList?.contains?.('has-editor-typography')) {
      // Keep completion separate from the saved text and the variable-font caret.
      if (document.activeElement === input && input.selectionStart === input.value.length && input.selectionEnd === input.value.length) {
        const suffix = this.getInlineCompletionSuffix(input.value, this.getSelectedAutocompleteItem());
        const mirror = input.editorColorPreview;
        if (suffix && mirror) {
          const completion = document.createElement('span'); completion.className = 'inline-completion-suffix';
          completion.textContent = suffix; completion.style.position = 'absolute';
          completion.style.left = `${this.getRichEditorOffsets(mirror).at(-1)}px`;
          mirror.append(completion);
        }
      }
      return;
    }
    // The preview only paints a separate overlay; never rewrite or refocus the IME input.
    if (!input.isConnected || document.activeElement !== input || !input.value ||
        input.selectionStart !== input.value.length || input.selectionEnd !== input.value.length) return;
    const blocks = this.getInlineCompletionComponents(input.value, this.getSelectedAutocompleteItem());
    if (!blocks) return;
    const preview = document.createElement('span');
    preview.className = 'inline-autocomplete-preview'; preview.setAttribute('aria-hidden', 'true');
    const font = getComputedStyle(input);
    preview.style.font = font.font;
    preview.style.letterSpacing = font.letterSpacing;
    const row = this.getCurrentRows?.()[state.rowIdx];
    const rich = row && this.getEffectiveCellRichText(row, state.colKey);
    const baseColor = getComputedStyle(cellElement).color;
    let offset = 0;
    for (const block of blocks) {
      const color = rich?.text === input.value ? rich.colors?.[offset] : null;
      // Resolve colors before hiding native text; transparent input styles must
      // never become the ink color of the completion canvas.
      let inkColor = baseColor;
      if (color) {
        const resolved = document.createElement('span');
        resolved.style.color = color; cellElement.append(resolved);
        inkColor = getComputedStyle(resolved).color; resolved.remove();
      }
      preview.append(this.createPartialHangulPreview(block, { font: font.font, fontSize: font.fontSize, color: inkColor }));
      offset += block.char.length;
    }
    input.editorColorPreview?.remove();
    input.classList.remove?.('has-editor-colors', 'has-editor-typography');
    input.classList.add('has-inline-completion');
    preview.style.left = `${this.getEditorTextLeft(input, font)}px`;
    preview.style.top = `${input.offsetTop}px`;
    preview.style.height = `${input.offsetHeight}px`;
    cellElement.append(preview);
    this.inlineAutocompletePreview = preview; this.inlineAutocompleteInput = input;
  }

  initMemoInput(input) {
    // Let the operating system IME handle both English and Korean input.
    // Converting insertText Latin keys here prevents native English entry.
    input.lang = 'ko';
    input.inputMode = 'text';
    input.autocapitalize = 'off';
    input.spellcheck = false;
  }
  assembleHangul(str) {
    if (!str || typeof str !== "string") return str;

    const CHOSUNG = ['ㄱ','ㄲ','ㄴ','ㄷ','ㄸ','ㄹ','ㅁ','ㅂ','ㅃ','ㅅ','ㅆ','ㅇ','ㅈ','ㅉ','ㅊ','ㅋ','ㅌ','ㅍ','ㅎ'];
    const JUNGSUNG = ['ㅏ','ㅐ','ㅑ','ㅒ','ㅓ','ㅔ','ㅕ','ㅖ','ㅗ','ㅘ','ㅙ','ㅚ','ㅛ','ㅜ','ㅝ','ㅞ','ㅟ','ㅠ','ㅡ','ㅢ','ㅣ'];
    const JONGSUNG = ['', 'ㄱ','ㄲ','ㄳ','ㄴ','ㄵ','ㄶ','ㄷ','ㄹ','ㄺ','ㄻ','ㄼ','ㄽ','ㄾ','ㄿ','ㅀ','ㅁ','ㅂ','ㅄ','ㅅ','ㅆ','ㅇ','ㅈ','ㅊ','ㅋ','ㅌ','ㅍ','ㅎ'];

    str = str.normalize("NFC");
    const hasIsolatedJamo = /[\u3131-\u318E]/.test(str);
    if (!hasIsolatedJamo) return str;

    function decomposeChar(ch) {
      const code = ch.charCodeAt(0);
      if (code >= 0xAC00 && code <= 0xD7A3) {
        const offset = code - 0xAC00;
        const choIdx = Math.floor(offset / (21 * 28));
        const jungIdx = Math.floor((offset % (21 * 28)) / 28);
        const jongIdx = offset % 28;
        return [CHOSUNG[choIdx], JUNGSUNG[jungIdx], JONGSUNG[jongIdx]];
      }
      return [ch];
    }

    let stream = [];
    for (const ch of str) {
      const decomp = decomposeChar(ch);
      for (const j of decomp) {
        if (j) stream.push(j);
      }
    }

    const DOUBLE_JUNG = {
      'ㅗㅏ': 'ㅘ', 'ㅗㅐ': 'ㅙ', 'ㅗㅣ': 'ㅚ',
      'ㅜㅓ': 'ㅝ', 'ㅜㅔ': 'ㅞ', 'ㅜㅣ': 'ㅟ',
      'ㅡㅣ': 'ㅢ'
    };

    const DOUBLE_JONG = {
      'ㄱㅅ': 'ㄳ', 'ㄴㅈ': 'ㄵ', 'ㄴㅎ': 'ㄶ',
      'ㄹㄱ': 'ㄺ', 'ㄹㅁ': 'ㄻ', 'ㄹㅂ': 'ㄼ', 'ㄹㅅ': 'ㄽ', 'ㄹㅌ': 'ㄾ', 'ㄹㅍ': 'ㄿ', 'ㄹㅎ': 'ㅀ',
      'ㅂㅅ': 'ㅄ'
    };

    const SPLIT_DOUBLE_JONG = {
      'ㄳ': ['ㄱ', 'ㅅ'], 'ㄵ': ['ㄴ', 'ㅈ'], 'ㄶ': ['ㄴ', 'ㅎ'],
      'ㄺ': ['ㄹ', 'ㄱ'], 'ㄻ': ['ㄹ', 'ㅁ'], 'ㄼ': ['ㄹ', 'ㅂ'], 'ㄽ': ['ㄹ', 'ㅅ'],
      'ㄾ': ['ㄹ', 'ㅌ'], 'ㄿ': ['ㄹ', 'ㅍ'], 'ㅀ': ['ㄹ', 'ㅎ'],
      'ㅄ': ['ㅂ', 'ㅅ']
    };

    function isCho(c) { return CHOSUNG.includes(c); }
    function isJung(c) { return JUNGSUNG.includes(c); }
    function isJong(c) { return JONGSUNG.includes(c) && c !== ''; }

    function makeSyllable(c1, c2, c3 = '') {
      const c1Idx = CHOSUNG.indexOf(c1);
      const c2Idx = JUNGSUNG.indexOf(c2);
      const c3Idx = JONGSUNG.indexOf(c3);
      if (c1Idx === -1 || c2Idx === -1 || c3Idx === -1) return c1 + c2 + c3;
      return String.fromCharCode(0xAC00 + (c1Idx * 21 + c2Idx) * 28 + c3Idx);
    }

    let result = '';
    let cho = '', jung = '', jong = '';

    function flush() {
      if (cho && jung) {
        result += makeSyllable(cho, jung, jong);
      } else {
        result += cho + jung + jong;
      }
      cho = '';
      jung = '';
      jong = '';
    }

    for (let i = 0; i < stream.length; i++) {
      const c = stream[i];
      if (isJung(c)) {
        if (jong) {
          if (SPLIT_DOUBLE_JONG[jong]) {
            const [j1, j2] = SPLIT_DOUBLE_JONG[jong];
            jong = j1;
            flush();
            cho = j2;
            jung = c;
          } else {
            const prevJong = jong;
            jong = '';
            flush();
            cho = prevJong;
            jung = c;
          }
        } else if (jung) {
          const combined = DOUBLE_JUNG[jung + c];
          if (combined) {
            jung = combined;
          } else {
            flush();
            result += c;
          }
        } else if (cho) {
          jung = c;
        } else {
          flush();
          result += c;
        }
      } else if (isCho(c) || isJong(c)) {
        // Decomposing a completed syllable keeps its compound final as one
        // jamo (e.g. 싫 -> ㅅ ㅣ ㅀ). These finals cannot start a syllable, but
        // must reattach below it when a later isolated jamo triggers repair.
        if (!cho) {
          cho = c;
        } else if (!jung) {
          flush();
          cho = c;
        } else if (!jong) {
          if (isJong(c)) {
            const next = stream[i + 1];
            if (next && isJung(next) && isCho(c)) {
              flush();
              cho = c;
            } else {
              jong = c;
            }
          } else {
            flush();
            cho = c;
          }
        } else {
          const combinedJong = DOUBLE_JONG[jong + c];
          const next = stream[i + 1];
          if (combinedJong && (!next || !isJung(next))) {
            jong = combinedJong;
          } else {
            flush();
            cho = c;
          }
        }
      } else {
        flush();
        result += c;
      }
    }
    flush();
    return result;
  }

  convertEngToHangul(str) {
    if (!str || typeof str !== "string") return str;
    const ENG_TO_KOR_MAP = {
      q: 'ㅂ', Q: 'ㅃ',
      w: 'ㅈ', W: 'ㅉ',
      e: 'ㄷ', E: 'ㄸ',
      r: 'ㄱ', R: 'ㄲ',
      t: 'ㅅ', T: 'ㅆ',
      y: 'ㅛ', Y: 'ㅛ',
      u: 'ㅕ', U: 'ㅕ',
      i: 'ㅑ', I: 'ㅑ',
      o: 'ㅐ', O: 'ㅒ',
      p: 'ㅔ', P: 'ㅖ',
      a: 'ㅁ', A: 'ㅁ',
      s: 'ㄴ', S: 'ㄴ',
      d: 'ㅇ', D: 'ㅇ',
      f: 'ㄹ', F: 'ㄹ',
      g: 'ㅎ', G: 'ㅎ',
      h: 'ㅗ', H: 'ㅗ',
      j: 'ㅓ', J: 'ㅓ',
      k: 'ㅏ', K: 'ㅏ',
      l: 'ㅣ', L: 'ㅣ',
      z: 'ㅋ', Z: 'ㅋ',
      x: 'ㅌ', X: 'ㅌ',
      c: 'ㅊ', C: 'ㅊ',
      v: 'ㅍ', V: 'ㅍ',
      b: 'ㅠ', B: 'ㅠ',
      n: 'ㅜ', N: 'ㅜ',
      m: 'ㅡ', M: 'ㅡ'
    };
    let jamoStr = "";
    for (const ch of str) {
      jamoStr += ENG_TO_KOR_MAP[ch] || ch;
    }
    return this.assembleHangul(jamoStr);
  }

  convertHangulToEng(str) {
    if (!str || typeof str !== "string") return str;
    const CHOSUNG = ['ㄱ','ㄲ','ㄴ','ㄷ','ㄸ','ㄹ','ㅁ','ㅂ','ㅃ','ㅅ','ㅆ','ㅇ','ㅈ','ㅉ','ㅊ','ㅋ','ㅌ','ㅍ','ㅎ'];
    const JUNGSUNG = ['ㅏ','ㅐ','ㅑ','ㅒ','ㅓ','ㅔ','ㅕ','ㅖ','ㅗ','ㅘ','ㅙ','ㅚ','ㅛ','ㅜ','ㅝ','ㅞ','ㅟ','ㅠ','ㅡ','ㅢ','ㅣ'];
    const JONGSUNG = ['', 'ㄱ','ㄲ','ㄳ','ㄴ','ㄵ','ㄶ','ㄷ','ㄹ','ㄺ','ㄻ','ㄼ','ㄽ','ㄾ','ㄿ','ㅀ','ㅁ','ㅂ','ㅄ','ㅅ','ㅆ','ㅇ','ㅈ','ㅊ','ㅋ','ㅌ','ㅍ','ㅎ'];

    const JAMO_TO_ENG = {
      'ㄱ': 'r', 'ㄲ': 'R', 'ㄳ': 'rt',
      'ㄴ': 's', 'ㄵ': 'sw', 'ㄶ': 'sg',
      'ㄷ': 'e', 'ㄸ': 'E',
      'ㄹ': 'f', 'ㄺ': 'fr', 'ㄻ': 'fa', 'ㄼ': 'fq', 'ㄽ': 'ft', 'ㄾ': 'fx', 'ㄿ': 'fv', 'ㅀ': 'fg',
      'ㅁ': 'a',
      'ㅂ': 'q', 'ㅃ': 'Q', 'ㅄ': 'qt',
      'ㅅ': 't', 'ㅆ': 'T',
      'ㅇ': 'd',
      'ㅈ': 'w', 'ㅉ': 'W',
      'ㅊ': 'c',
      'ㅋ': 'z',
      'ㅌ': 'x',
      'ㅍ': 'v',
      'ㅎ': 'g',
      'ㅏ': 'k', 'ㅐ': 'o', 'ㅑ': 'i', 'ㅒ': 'O',
      'ㅓ': 'j', 'ㅔ': 'p', 'ㅕ': 'u', 'ㅖ': 'P',
      'ㅗ': 'h', 'ㅘ': 'hk', 'ㅙ': 'ho', 'ㅚ': 'hl', 'ㅛ': 'y',
      'ㅜ': 'n', 'ㅝ': 'nj', 'ㅞ': 'np', 'ㅟ': 'nl', 'ㅠ': 'b',
      'ㅡ': 'm', 'ㅢ': 'ml', 'ㅣ': 'l'
    };

    let res = "";
    for (const ch of str) {
      const code = ch.charCodeAt(0);
      if (code >= 0xAC00 && code <= 0xD7A3) {
        const offset = code - 0xAC00;
        const cho = CHOSUNG[Math.floor(offset / (21 * 28))];
        const jung = JUNGSUNG[Math.floor((offset % (21 * 28)) / 28)];
        const jong = JONGSUNG[offset % 28];
        res += (JAMO_TO_ENG[cho] || cho) + (JAMO_TO_ENG[jung] || jung) + (jong ? (JAMO_TO_ENG[jong] || jong) : '');
      } else if (JAMO_TO_ENG[ch]) {
        res += JAMO_TO_ENG[ch];
      } else {
        res += ch;
      }
    }
    return res;
  }

  getChosung(str) {
    if (!str || typeof str !== "string") return "";
    const CHOSUNG = ['ㄱ','ㄲ','ㄴ','ㄷ','ㄸ','ㄹ','ㅁ','ㅂ','ㅃ','ㅅ','ㅆ','ㅇ','ㅈ','ㅉ','ㅊ','ㅋ','ㅌ','ㅍ','ㅎ'];
    let res = "";
    for (const ch of str) {
      const code = ch.charCodeAt(0);
      if (code >= 0xAC00 && code <= 0xD7A3) {
        const choIdx = Math.floor((code - 0xAC00) / (21 * 28));
        res += CHOSUNG[choIdx];
      } else {
        res += ch;
      }
    }
    return res;
  }

  matchesHangulPrefix(value, rawQuery, isComposing = false) {
    const name = String(value ?? "").replace(/\s+/g, "").toLowerCase();
    const query = String(rawQuery ?? "").replace(/\s+/g, "").toLowerCase();
    if (!query) return false;
    if (name.startsWith(query)) return true;
    if (/[ㄱ-ㅎ]/.test(query)) {
      return [...query].every((char, index) => name[index] !== undefined &&
        (/^[ㄱ-ㅎ]$/.test(char) ? this.getChosung(name[index]) === char : name[index] === char));
    }
    const code = query.charCodeAt(query.length - 1) - 0xac00;
    if (code < 0 || code > 11171) return false;
    const stem = query.slice(0, -1);
    if (code % 28 === 0) {
      const candidate = name.charCodeAt(stem.length) - 0xac00;
      return name.startsWith(stem) && candidate >= 0 && candidate <= 11171 &&
        Math.floor(candidate / 28) === Math.floor(code / 28);
    }
    if (!isComposing) return false;
    // A pending next initial can be attached as a final consonant: 이 + ㅊ → 잋.
    const finals = ['', 'ㄱ','ㄲ','ㄳ','ㄴ','ㄵ','ㄶ','ㄷ','ㄹ','ㄺ','ㄻ','ㄼ','ㄽ','ㄾ','ㄿ','ㅀ','ㅁ','ㅂ','ㅄ','ㅅ','ㅆ','ㅇ','ㅈ','ㅊ','ㅋ','ㅌ','ㅍ','ㅎ'];
    const splitFinals = {'ㄳ':['ㄱ','ㅅ'],'ㄵ':['ㄴ','ㅈ'],'ㄶ':['ㄴ','ㅎ'],
      'ㄺ':['ㄹ','ㄱ'],'ㄻ':['ㄹ','ㅁ'],'ㄼ':['ㄹ','ㅂ'],'ㄽ':['ㄹ','ㅅ'],
      'ㄾ':['ㄹ','ㅌ'],'ㄿ':['ㄹ','ㅍ'],'ㅀ':['ㄹ','ㅎ'],'ㅄ':['ㅂ','ㅅ']};
    const [retained, initial] = splitFinals[finals[code % 28]] || ['', finals[code % 28]];
    const prefix = stem + String.fromCharCode(0xac00 + code - code % 28 + finals.indexOf(retained));
    return name.startsWith(prefix) && name.length > prefix.length && this.getChosung(name[prefix.length]) === initial;
  }


}
