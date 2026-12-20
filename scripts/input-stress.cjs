// Run with PT_STRESS=1 in verify-history-apply.cjs's isolated Chrome fixture.
module.exports = async function stress(page) {
  const cdp = await page.context().newCDPSession(page);
  await page.evaluate(() => {
    ptApp.getCurrentRows()[1].name = '김가상';
    ptApp.rowCountSettings = { baseCount: 24, changes: [], allocations: [120,150] };
    ptApp.normalizeRowAllocation(ptApp.getCurrentRows(), ptApp.currentDate, true);
    ptApp.renderTable();
  });
  for (let batch = 0; batch < 50; batch++) {
    await page.evaluate(async start => {
      const app = ptApp, date = app.currentDate;
      const select = col => app.selectCell(1, col, app.elTableBody.querySelector('[data-row="1"][data-col="'+col+'"]'));
      const arrow = key => {
        for (const type of ['keydown','keyup']) document.activeElement.dispatchEvent(
          new KeyboardEvent(type, { key, code:key, bubbles:true, cancelable:true }));
      };
      for (let i = start; i < start + 20; i++) {
        const check = (ok, label) => { if (!ok) throw Error('Cycle '+i+' failed: '+label+' '+JSON.stringify(app.activeCell)+' '+document.activeElement.className); };
        select('no');
        app.openSearchPromptModal(1, '김가상');
        check(document.activeElement === app.elSearchPromptInput, 'prompt');
        await app.submitSearchPrompt();
        const button = document.querySelector('.history-apply-btn');
        check(button, 'search');
        button.click();
        check(document.activeElement.matches('[data-col="no"] .is-armed') &&
          app.getCurrentRows()[1].name === '김가상', 'apply');
        document.execCommand('insertText', false, '75');
        arrow('ArrowDown');
        check(app.getCurrentRows()[1].no === '75', 'number');
        for (let j = 1; j <= 9; j++) {
          check(app.activeCell.rowIdx === 1 + j % 2 && app.activeCell.colKey === 'no', 'arrow '+j);
          arrow(j % 2 ? 'ArrowUp' : 'ArrowDown');
        }
        check(app.activeCell.rowIdx === 1, 'return');
        select('memo');
        const editor = document.activeElement;
        const text = '가A나B다C라D마E';
        for (const char of text) document.execCommand('insertText', false, char);
        check(editor.value === text && app.getCurrentRows()[1].memo === text, 'typing');
        app.cloudPullDeferred = false;
        await app.pullFromCloud(date);
        check(app.cloudPullDeferred && document.activeElement === editor && editor.value === text, 'sync guard');
        editor.select();
        document.execCommand('delete');
        check(!editor.value && !app.getCurrentRows()[1].memo, 'delete');
        arrow('ArrowDown');
        const data = new DataTransfer(), value = '붙여넣기'+i;
        data.setData('text/plain', value);
        document.activeElement.dispatchEvent(new ClipboardEvent('paste', {clipboardData:data, bubbles:true, cancelable:true}));
        check(app.getCurrentRows()[2].memo === value, 'paste');
        check(app.getEditHistory().undo.length <= 50 && app.getEditHistory().applySelections.size <= 51, 'history bound');
        await new Promise(requestAnimationFrame);
      }
    }, batch * 20);
    if ((batch + 1) % 10 === 0) {
      await cdp.send('HeapProfiler.collectGarbage');
      console.log({ cycles:(batch+1)*20, ...await cdp.send('Memory.getDOMCounters') });
    }
  }
  await cdp.detach();
};
