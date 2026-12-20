// Isolated browser, synthetic records, external requests blocked.
// PT_PLAYWRIGHT_MODULE can point to an existing Playwright installation.
const { chromium } = require(process.env.PT_PLAYWRIGHT_MODULE || 'playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const root = path.resolve(__dirname, '..');
const server = http.createServer(async (req, res) => {
  const file = path.resolve(root, '.' + (new URL(req.url, 'http://localhost').pathname === '/' ? '/index.html' : new URL(req.url, 'http://localhost').pathname));
  if (!file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
  try {
    let body = await fs.readFile(file);
    if (file.endsWith('index.html')) body = Buffer.from(body.toString().replace(/<script id="supabaseSdk"[^>]*><\/script>/, ''));
    res.setHeader('Content-Type', ({ '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' })[path.extname(file)] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store'); res.end(body);
  } catch { res.writeHead(404).end(); }
});
(async () => {
  let browser;
  const errors = [];
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1500, height: 1000 } });
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await context.addInitScript(() => {
      if (localStorage.getItem('PT_APP_DATA_STORAGE_V1') === null) localStorage.setItem('PT_APP_DATA_STORAGE_V1', '{}');
      localStorage.setItem('PT_CLINIC_ACCESS_AUTH_V1', 'unlocked');
      localStorage.setItem('PT_SEARCH_PERIOD', '1year_plus');
      window.addEventListener('DOMContentLoaded', () => {
        PTApp.prototype.initSupabase = () => {};
        PTLocalTools.LocalTools.prototype.tick = async () => {};
      }, { once: true });
    });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(origin);
    await page.waitForFunction(() => window.ptApp && !ptApp._recordsRestorePending);
    await page.waitForTimeout(500);
    page.setDefaultTimeout(5000);
    const selection = () => page.evaluate(() => ptApp.activeCell);
    const armed = () => page.evaluate(() => document.activeElement.matches('[data-col="no"] .cell-input-element.is-armed'));
    await page.evaluate(() => {
      const date = new Date(Date.parse(ptApp.currentDate) - 86400000).toISOString().slice(0, 10);
      ptApp.dataStore[date] = [
        { name: '김가상', chartNo: '100', part: '목', gender: 'F' },
        { name: '김가상', chartNo: '100', part: '허리', gender: 'M' }
      ];
      ptApp.getCurrentRows()[0].name = '가상';
      ptApp.getCurrentRows()[1].no = '82';
      ptApp.renderTable();
    });
    await page.evaluate(() => {
      const app = ptApp, cell = app.elTableBody.querySelector('[data-row="1"][data-col="gender"]');
      app.selectCell(1, 'gender', cell);
      app.openGenderDropdown(1, cell);
    });
    await page.keyboard.press('Control+f');
    await page.waitForFunction(() => document.activeElement === ptApp.elSearchPromptInput);
    assert.equal(await page.locator('#genderPickerMenu').count(), 0, 'previous picker cannot own search keys');
    await page.keyboard.press('Escape');
    for (const modifier of ['Control', 'Meta']) {
      for (const action of ['click', 'held Enter', 'focus loss', 'immediate move']) {
        await page.locator('.excel-cell[data-row="1"][data-col="no"]').click();
        await page.keyboard.press(modifier + '+f');
        await page.locator('#searchPromptInput').fill('김가상');
        await page.keyboard.press('Enter');
        if (action === 'click') {
          await page.locator('.history-apply-btn').first().click();
        } else if (action === 'held Enter') {
          await page.keyboard.down('Enter');
          await page.keyboard.down('Enter');
          await page.keyboard.up('Enter');
        } else {
          await page.evaluate(async move => {
            document.querySelector('.history-apply-btn').click();
            document.activeElement.blur();
            if (move) document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
              key: 'ArrowDown', code: 'ArrowDown', bubbles: true, cancelable: true
            }));
            await new Promise(requestAnimationFrame);
          }, action === 'immediate move');
          if (action === 'immediate move') {
            assert.deepEqual(await selection(), { rowIdx: 2, colKey: 'no' });
            await page.keyboard.press('ArrowUp');
          }
        }
        assert.deepEqual(await selection(), { rowIdx: 1, colKey: 'no' });
        assert.equal(await armed(), true, action);
        assert.equal(await page.evaluate(() => ptApp.getCurrentRows()[1].name), '김가상');
        await page.keyboard.insertText('91');
        await page.keyboard.press('ArrowDown');
        assert.deepEqual(await selection(), { rowIdx: 2, colKey: 'no' });
        assert.equal(await page.evaluate(() => ptApp.getCurrentRows()[1].no), '91');
        await page.keyboard.press('ArrowUp');
        await page.keyboard.press('ArrowRight');
        assert.deepEqual(await selection(), { rowIdx: 1, colKey: 'gender' });
        await page.keyboard.press('ArrowLeft');
        await page.evaluate(() => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Unidentified', keyCode: 39, bubbles: true, cancelable: true
        })));
        assert.deepEqual(await selection(), { rowIdx: 1, colKey: 'gender' });
        await page.keyboard.press('ArrowLeft');
        assert.equal(await armed(), true);
        await page.keyboard.insertText('73');
        await page.keyboard.press('ArrowDown');
        assert.equal(await page.evaluate(() => ptApp.getCurrentRows()[1].no), '73');
        console.log(modifier, action, 'OK');
      }
    }
    // Hold only the records write. Enter text after the response lands but before disk I/O finishes.
    for (const col of ['no', 'name', 'memo']) {
      await page.locator('.excel-cell[data-row="1"][data-col="' + col + '"]').click();
      await page.evaluate(async () => {
        const app = ptApp, date = app.currentDate;
        const snapshot = structuredClone(app.getCurrentRows());
        app.syncBaselines.set(date, snapshot);
        app.pendingSyncDates.clear();
        const remote = structuredClone(snapshot);
        remote[0].memo += '가';
        const query = { select() { return this; }, eq() { return this; }, maybeSingle() { return { data: { rows_data: remote } }; } };
        app.supabaseClient = { from: () => query };
        const persist = app.persistDataStore.bind(app);
        const reached = new Promise(resolve => {
          app.persistDataStore = () => new Promise(release => {
            app.persistDataStore = persist;
            window.finishWrite = release;
            resolve();
          });
        });
        window.readTask = app.pullFromCloud(date);
        await Promise.race([reached, window.readTask.then(() => { throw Error('Cloud read skipped persistence'); })]);
        window.inputBeforeWrite = document.activeElement;
      });
      const first = col === 'no' ? '41' : '가상';
      const last = col === 'no' ? '2' : '입력';
      await page.keyboard.insertText(first);
      const result = await page.evaluate(async col => {
        window.finishWrite();
        await window.readTask;
        ptApp.supabaseClient = null;
        return { live: document.activeElement === window.inputBeforeWrite, text: ptApp.getCurrentRows()[1][col] };
      }, col);
      assert.deepEqual(result, { live: true, text: first }, col + ' during pending cloud write');
      await page.keyboard.insertText(last);
      if (col === 'memo') {
        // Let the suggestion timer run. A list containing only the typed text
        // must not swallow vertical movement.
        await page.waitForFunction(value => ptApp.autocompleteState?.query === value, first + last);
        assert.deepEqual(await page.evaluate(() => ptApp.autocompleteState.candidates.map(String)), [first + last]);
      }
      await page.keyboard.press('ArrowDown');
      assert.deepEqual(await selection(), { rowIdx: 2, colKey: col });
      assert.equal(await page.evaluate(col => ptApp.getCurrentRows()[1][col], col), first + last);
      await page.keyboard.press('ArrowRight');
      assert.notEqual((await selection()).colKey, col);
      console.log('cloud write during input', col, 'OK');
    }
    await page.locator('.excel-cell[data-row="2"][data-col="memo"]').click();
    await page.keyboard.insertText('가상입');
    await page.waitForFunction(() => ptApp.autocompleteState?.candidates.length > 1);
    const selected = await page.evaluate(() => ptApp.autocompleteState.selectedIndex);
    await page.keyboard.press('ArrowDown');
    assert.deepEqual(await selection(), { rowIdx: 2, colKey: 'memo' });
    assert.notEqual(await page.evaluate(() => ptApp.autocompleteState.selectedIndex), selected);
    await page.keyboard.insertText('새문구');
    await page.waitForFunction(() => ptApp.autocompleteState?.typedOnly);
    await page.keyboard.press('ArrowUp');
    assert.deepEqual(await selection(), { rowIdx: 1, colKey: 'memo' });
    console.log('memo suggestions and typed-only navigation OK');
    await page.locator('.excel-cell[data-row="1"][data-col="part"]').click();
    await page.keyboard.insertText('부위검증123');
    await page.waitForFunction(() => ptApp.autocompleteState?.query === '부위검증123');
    await page.keyboard.press('ArrowDown');
    assert.deepEqual(await selection(), { rowIdx: 2, colKey: 'part' });
    if (process.env.PT_STRESS) await require("./input-stress.cjs")(page);
    const no = page.locator('.excel-cell[data-row="1"][data-col="no"]');
    await no.click();
    await page.evaluate(() => document.activeElement.blur());
    await page.waitForFunction(() => document.activeElement.matches('[data-col="no"] .is-armed'));
    assert.equal(await page.evaluate(() => ptApp.inputHealth.entries.some(e => e.reason === 'restored')), true);
    await page.keyboard.insertText('53');
    await page.evaluate(() => {
      window.draft = document.activeElement;
      ptApp.inputHealth.checkFocus();
    });
    await page.evaluate(() => new Promise(requestAnimationFrame));
    assert.equal(await page.evaluate(() => window.draft === document.activeElement && window.draft.value === '53'), true);
    await page.keyboard.press('ArrowDown');
    await page.evaluate(() => {
      document.activeElement.blur();
      ptApp.openSearchPromptModal(2,'가상');
    });
    await page.evaluate(() => new Promise(requestAnimationFrame));
    assert.equal(await page.evaluate(() => document.activeElement === ptApp.elSearchPromptInput), true);
    await page.keyboard.press('Escape');
    await no.click();
    await page.evaluate(() => {
      window.ptLocalTools.open('recovery');
    });
    const details = page.locator('[data-input-details]');
    assert.equal(await details.evaluate(el => el.open), false);
    await details.locator(':scope > summary').click();
    assert.match(await page.locator('[data-input-report]').inputValue(), /셀 포커스 복구/);
    await page.locator('[data-input-recover]').click();
    assert.equal(await armed(), true);
    await page.keyboard.press('ArrowRight');
    assert.deepEqual(await selection(), {rowIdx:1,colKey:'gender'});
    await page.keyboard.press('ArrowLeft');
    assert.equal(await armed(), true);
    await page.evaluate(() => {
      window.dispatchEvent(new ErrorEvent('error',{filename:'https://PRIVATE/app.js?PRIVATE',lineno:42,message:'PRIVATE'}));
    });
    const log = await page.evaluate(() => sessionStorage.getItem(PTInputHealth.key));
    assert.ok(!/PRIVATE|가상|김가상/.test(log));
    assert.ok(JSON.parse(log).some(e=>e.source==='app' && e.line===42));
    await page.reload();
    await page.waitForFunction(() => window.ptApp?.inputHealth && !ptApp._recordsRestorePending);
    await page.evaluate(() => window.ptLocalTools.open('recovery'));
    await details.locator(':scope > summary').click();
    assert.match(await page.locator('[data-input-report]').inputValue(), /화면 오류/);
    await page.locator('[data-input-clear]').click();
    assert.equal(await page.evaluate(() => sessionStorage.getItem(PTInputHealth.key)), null);
    console.log('automatic recovery, draft, prompt, manual recovery, private session diagnostics and clear OK');
    assert.deepEqual(errors, []);
  } finally { await browser?.close(); await new Promise(resolve => server.close(resolve)); }
})().catch(error => { console.error(error); process.exitCode = 1; });
