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
    assert.deepEqual(errors, []);
  } finally { await browser?.close(); await new Promise(resolve => server.close(resolve)); }
})().catch(error => { console.error(error); process.exitCode = 1; });
