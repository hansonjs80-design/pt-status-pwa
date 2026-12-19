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
      Object.defineProperty(navigator,'clipboard',{value:{writeText:async()=>{}}});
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
    const checks = await page.evaluate(async () => {
      const app = window.ptApp;
      const fields = {gender:'F', no:'7', chartNo:'101', name:'가상', part:'부위', prescription:'처방', extra:'추가', writer:'K', memo:'메모', specialNote:'기록'};
      const failures = [];
      let pastes = 0, ranges = 0;
      const send = (type, key, options = {}) => document.activeElement.dispatchEvent(new KeyboardEvent(type, {
        key, code: key.length === 1 ? 'Key' + key.toUpperCase() : key, bubbles:true, cancelable:true, ...options,
      }));
      const press = (key, options) => send('keydown', key, options);
      const select = (row, col) => app.selectCell(row, col, app.elTableBody.querySelector(`[data-row="${row}"][data-col="${col}"]`));
      const paste = text => {
        const data = new DataTransfer();
        data.setData('text/plain', text);
        document.activeElement.dispatchEvent(new ClipboardEvent('paste', {clipboardData:data, bubbles:true, cancelable:true}));
      };
      const at = (row, col) => {
        const focused = app.elTableBody.querySelectorAll('.excel-cell.cell-focused');
        return focused.length === 1 && focused[0].dataset.row === String(row) && focused[0].dataset.col === col &&
          app.activeCell?.rowIdx === row && app.activeCell?.colKey === col;
      };
      // Alternate ordinary Arrow → Ctrl/Cmd+V with a re-press of the
      // modifier just before the arrow. Verify both data and visible focus.
      let cycles = 0;
      for (const [modifier, mod] of [['Control', {ctrlKey:true}], ['Meta', {metaKey:true}]]) {
        for (const [col, value] of Object.entries(fields)) {
          const rows = app.getCurrentRows();
          for (let r=0; r<20; r++) Object.assign(rows[r], {name:'', chartNo:'', [col]:''});
          Object.assign(rows[2], {name:'가상', [col]:value});
          app.renderTable();
          select(2,col);
          press(modifier,mod);
          press('c',mod);
          send('keyup','c',mod);
          send('keyup',modifier);
          for (let n=1; n<=12; n++) {
            const overlap = [4,5,9,11].includes(n);
            const key = n <= 8 ? 'ArrowDown' : 'ArrowUp';
            const dest = n <= 8 ? 2+n : 18-n;
            if (overlap) press(modifier,mod);
            press(key,overlap ? mod : {});
            send('keyup',key,overlap ? mod : {});
            if (!at(dest,col)) {
              failures.push([modifier,col,'before paste',n,dest,app.activeCell]);
              break;
            }
            if (!overlap) press(modifier,mod);
            press('v',mod);
            paste(app.clipboardBuffer);
            send('keyup','v',mod);
            send('keyup',modifier);
            if (!at(dest,col) || rows[dest][col] !== value || rows[2][col] !== value)
              failures.push([modifier,col,'after paste',n,dest,app.activeCell]);
            cycles++;
            if (n===3 || n===8) await new Promise(resolve=>setTimeout(resolve,n*10));
          }
        }
      }
      for (const modifier of ['ctrlKey','metaKey']) for (const [col,value] of Object.entries(fields)) {
        const mod = {[modifier]:true};
        document.activeElement.blur();
        const rows = app.getCurrentRows();
        for (let r=0;r<12;r++) Object.assign(rows[r], {name:'',chartNo:'',[col]:''});
        Object.assign(rows[2], {name:'가상',[col]:value});
        app.renderTable();
        select(2,col);
        press('c',mod);
        const destination = app.elTableBody.querySelector(`[data-row="4"][data-col="${col}"]`);
        for (const type of ['mousedown','mouseup','click']) {
          destination.dispatchEvent(new MouseEvent(type,{...mod,button:0,bubbles:true,cancelable:true}));
        }
        if (app.selectedCellSet || !at(4,col)) failures.push([modifier,col,'copy and click',app.activeCell]);
        for (let r=4;r<=7;r++) {
          press('v',mod);
          paste(app.clipboardBuffer);
          if (!at(r,col) || rows[r][col] !== value) failures.push([modifier,col,'paste',r,app.activeCell]);
          pastes++;
          press('ArrowDown',mod);
          if (!at(r+1,col)) failures.push([modifier,col,'arrow',r,app.activeCell]);
        }
        // Press V again with a fresh modifier, then Down before clipboard delivery.
        press(modifier === 'ctrlKey' ? 'Control' : 'Meta',mod);
        press('v',mod);
        press('ArrowDown',mod);
        if (!at(9,col)) failures.push([modifier,col,'pending paste',app.activeCell]);
        await new Promise(resolve=>setTimeout(resolve,70));
        if (!at(9,col) || rows[9][col]) failures.push([modifier,col,'late fallback',app.activeCell]);
        press('v',mod);
        press('ArrowDown',mod);
        paste(value);
        if (!at(10,col) || rows[10][col]) failures.push([modifier,col,'late native paste',app.activeCell]);
        for (const [key,anchor,first,last] of [['ArrowUp',6,4,6],['ArrowDown',5,5,7]]) {
          select(anchor,col);
          press(key,{...mod,shiftKey:true});
          const range = app.selectedRange;
          if (range.minRow !== first || range.maxRow !== last || range.minCol !== range.maxCol ||
              app.elTableBody.querySelectorAll('.excel-cell.range-selected').length !== last-first+1)
            failures.push([modifier,col,key,range]);
          ranges++;
        }
      }
      return {cycles,pastes,ranges,failures};
    });
    assert.deepEqual(checks.failures,[]);
    console.log(JSON.stringify(checks));
    let checked = 0;
    for (const action of ['copy','cut']) for (const mode of ['selected','editing','composing','Control','Meta'])
    for (const [key,row,col] of [['ArrowUp',9,'memo'],['ArrowDown',11,'memo'],['ArrowLeft',10,'writer'],['ArrowRight',10,'specialNote']]) {
      await page.evaluate(()=>{
        document.activeElement.blur();
        const rows=ptApp.getCurrentRows();
        for(let i=9;i<=11;i++) for(const col of ['memo','writer','specialNote']) rows[i][col]='';
        rows[10].memo='가상 원본';
        ptApp.clipboardSelection=null;ptApp.pendingCut=null;
        ptApp.renderTable();
      });
      const source=page.locator('.excel-cell[data-row="10"][data-col="memo"]');
      if(['selected','Control','Meta'].includes(mode))await source.click();else {
        await source.dblclick();await page.keyboard.press('End');
        if(mode==='composing') await source.locator('input').evaluate(input=>{
          input.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
          input.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertCompositionText',isComposing:true,data:'본'}));
        });
      }
      if(['Control','Meta'].includes(mode))await page.keyboard.press(`${mode}+${action==='copy'?'c':'x'}`);
      else {
        await source.click({button:'right'});
        await page.locator(`#excelContextMenu [data-action="${action}"]`).click();
      }
      assert.ok(await source.evaluate(cell=>cell.classList.contains('clipboard-source')),`${action}/${mode}: dotted source`);
      await page.keyboard.press(key);
      assert.deepEqual(await page.evaluate(()=>ptApp.activeCell),{rowIdx:row,colKey:col},`${action}/${mode}/${key}: first arrow`);
      const target=page.locator(`.excel-cell[data-row="${row}"][data-col="${col}"]`);
      assert.ok(await target.evaluate(cell=>cell.classList.contains('cell-focused')),`${action}/${mode}/${key}: target border`);
      assert.ok(await source.evaluate(cell=>cell.classList.contains('clipboard-source')));
      await page.evaluate(()=>ptApp.pasteSelection(ptApp.clipboardBuffer));
      assert.equal(await page.evaluate(({row,col})=>ptApp.getCurrentRows()[row][col],{row,col}), col==='writer'?'RKTKDDNJSQHS':'가상 원본');
      assert.equal(await page.evaluate(()=>ptApp.getCurrentRows()[10].memo),action==='cut'?'':'가상 원본');
      checked++;
    }
    let heldModifierCases=0;
    for(const action of ['copy','cut']) for(const modifier of ['Control','Meta'])
    for(const [key,row,col] of [['ArrowUp',9,'part'],['ArrowDown',11,'part'],['ArrowLeft',10,'name'],['ArrowRight',10,'prescription']]) {
      await page.evaluate(()=>{
        document.activeElement.blur();const rows=ptApp.getCurrentRows();
        for(let i=9;i<=12;i++)for(const col of ['name','part','prescription','extra'])rows[i][col]='';
        rows[0].name='가상 기록';rows[10].part='가상 부위';
        ptApp.clipboardSelection=null;ptApp.pendingCut=null;ptApp.renderTable();
      });
      await page.locator('.excel-cell[data-row="10"][data-col="part"]').click();
      await page.keyboard.down(modifier);
      await page.keyboard.press(action==='copy'?'c':'x');
      await page.keyboard.press(key);
      assert.deepEqual(await page.evaluate(()=>ptApp.activeCell),{rowIdx:row,colKey:col},`${action}/${modifier} held/${key}`);
      await page.keyboard.press(key);
      const next={rowIdx:key==='ArrowDown'?12:key==='ArrowUp'?8:10,
        colKey:key==='ArrowRight'?'extra':key==='ArrowLeft'?'chartNo':'part'};
      assert.deepEqual(await page.evaluate(()=>ptApp.activeCell),next,`${modifier}/${key}: second arrow with modifier held`);
      await page.keyboard.up(modifier);
      if(key==='ArrowRight') {
        await page.keyboard.press(`${modifier}+ArrowRight`);
        assert.equal(await page.evaluate(()=>ptApp.activeCell.colKey),'specialNote','fresh modifier press keeps deliberate edge shortcut');
      }
      heldModifierCases++;
    }
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({clipboardNavigationCases:checked,heldModifierCases,errors:0,externalWrites:0}));
  } finally { await browser?.close(); await new Promise(resolve => server.close(resolve)); }
})().catch(error => { console.error(error); process.exitCode = 1; });
