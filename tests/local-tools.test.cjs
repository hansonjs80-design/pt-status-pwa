const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
function tools(Clock=Date,extraWindow={}){const window={addEventListener(){},...extraWindow};vm.runInNewContext((fs.readFileSync(require.resolve('../device-settings.js'),'utf8')+'\n'+fs.readFileSync(require.resolve('../local-tools.js'),'utf8')),{window,Blob,TextEncoder,Date:Clock,localStorage:{getItem(){return null;}},setTimeout});return window.PTLocalTools;}
test('full backup preserves staff-calendar scope separately from patient dates',async()=>{
 const {LocalTools}=tools(),l=Object.create(LocalTools.prototype),saved=new Map();
 l.app={dataStore:{},supabaseClient:{from(){const q={select(){return q},order(){return q},range(){return Promise.resolve({data:[{date:'2026-10-10',rows_data:[{name:'가상'}]},{date:'__pt_staff_calendar_count_settings_v1__',rows_data:[{staffCalendarCounts:{scope:'from',startDate:'2026-09-01'}}]}]})}};return q}}};
 l.app.runCloudQuery=async query=>query;
 l.settings={};l.store=async(k,v)=>v===undefined?saved.get(k):saved.set(k,v);l.save=()=>{};l.cleanupOldBackups=async()=>{};l.write=async()=>{};l.report=()=>{};
 await l.backup(true);const backup=JSON.parse([...saved.values()][0]);
 assert.equal(backup.staffCalendarCounts.startDate,'2026-09-01');assert.equal(backup.staffCalendarCounts.scope,'from');
 assert.deepEqual(Object.keys(backup.dataStore),['2026-10-10']);
});
test('PDF writer records valid byte offsets and all page objects',async()=>{
 const {jpegPDF}=tools();const blob=jpegPDF([new Uint8Array([255,216,255,217]),new Uint8Array([255,216,255,217])],1684,1190);
 const bytes=Buffer.from(await blob.arrayBuffer()),text=bytes.toString('latin1');assert.ok(text.includes('/Count 2'));
 const xref=Number(text.match(/startxref\n(\d+)/)[1]);assert.equal(text.slice(xref,xref+4),'xref');
 const entries=text.slice(xref).split('\n').slice(3,11);entries.forEach((entry,i)=>assert.equal(text.slice(Number(entry.slice(0,10)),Number(entry.slice(0,10))+7),`${i+1} 0 obj`));
});

test('failed record restoration cannot replace or rotate saved backups', async () => {
 const {LocalTools}=tools(),l=Object.create(LocalTools.prototype);
 l.app={syncBaselinesReady:Promise.reject(Error('복원 실패')),dataStore:{}};
 l.store=()=>assert.fail('must not store a placeholder backup');
 l.cleanupOldBackups=()=>assert.fail('must not rotate preserved backups');
 await assert.rejects(l.backup(true),/복원 실패/);
 await assert.rejects(l.dayRows('2026-10-15'),/복원 실패/);
});
test('scheduler catches up missed previous days once and never marks failed PDF complete',async()=>{
 const {LocalTools,previousDay}=tools(),l=Object.create(LocalTools.prototype),now=new Date(),target=previousDay(now);
 const before=new Date(target+'T12:00:00');before.setDate(before.getDate()-2);
 l.settings={pdf:true,backup:true,time:'00:00',pdfFrom:before.toISOString().slice(0,10)};l.save=()=>{};l.report=()=>{};const saved=[];l.pdf=async date=>saved.push(date);let backups=0;l.backup=async()=>{backups++;l.settings.lastBackupDay=tools().dateKey(new Date());};
 await l.tick();assert.equal(saved.at(-1),target);assert.equal(saved.length,3);await l.tick();assert.equal(saved.length,3);assert.equal(backups,1);
 l.settings.lastPDF=null;l.settings.pdfFrom=target;l.settings.lastBackupDay=null;l.pdf=async()=>{throw Error('permission denied')};await l.tick();assert.equal(l.settings.lastPDF,null);assert.equal(backups,2);
});
test('automatic writes refuse silent fallback when no folder is linked',async()=>{
 const {LocalTools}=tools(),l=Object.create(LocalTools.prototype);await assert.rejects(l.write('test.pdf',new Blob(['x']),true),/폴더/);
});

test('PDF saves yesterday at 09:10 today and follows a changed time on subsequent days',async()=>{
 const RealDate=Date;let clock=new RealDate(2026,9,20,9,9);
 class Clock extends RealDate {constructor(...args){super(...(args.length?args:[clock.getTime()]));}static now(){return clock.getTime();}}
 const {LocalTools}=tools(Clock),l=Object.create(LocalTools.prototype),saved=[];
 l.settings={pdf:true,backup:false,time:'09:10'};l.save=()=>{};l.report=()=>{};l.pdf=async date=>saved.push(date);
 await l.tick();assert.deepEqual(saved,[]);
 clock=new RealDate(2026,9,20,9,10);await l.tick();assert.deepEqual(saved,['2026-10-19']);
 await l.tick();assert.deepEqual(saved,['2026-10-19'],'one PDF per record date');
 l.settings.time='17:30';clock=new RealDate(2026,9,21,9,10);await l.tick();assert.equal(saved.length,1);
 clock=new RealDate(2026,9,21,17,30);await l.tick();assert.deepEqual(saved,['2026-10-19','2026-10-20']);
});

test('PDF yesterday uses the local calendar across year and leap-month boundaries',async()=>{
 for(const [now,target] of [[new Date(2027,0,1,9,10),'2026-12-31'],[new Date(2028,2,1,9,10),'2028-02-29']]) {
   const RealDate=Date;class Clock extends RealDate {constructor(...args){super(...(args.length?args:[now.getTime()]));}static now(){return now.getTime();}}
   const {LocalTools}=tools(Clock),l=Object.create(LocalTools.prototype),saved=[];
   l.settings={pdf:true,backup:false,time:'09:10'};l.save=()=>{};l.report=()=>{};l.pdf=async date=>saved.push(date);
   await l.tick();assert.deepEqual(saved,[target]);
 }
});

test('selected export folder and its actual folder names restore together after relaunch',async()=>{
 const handle={kind:'directory',name:'물리치료현황'},disk=new Map();
 const {LocalTools}=tools(Date,{showDirectoryPicker:async options=>{
   assert.equal(options.startIn,'downloads');
   return {name:'Downloads',getDirectoryHandle:async(name,options)=>{assert.equal(name,handle.name);assert.equal(options.create,true);return handle;}};
 }});
 const l=Object.create(LocalTools.prototype);l.report=()=>{};
 l.store=async(key,value)=>{if(value!==undefined)disk.set(key,value);return disk.get(key);};
 await l.chooseFolder();assert.equal(l.folder,handle);assert.deepEqual(Array.from(l.folderLocation),['Downloads','물리치료현황']);
 const again=Object.create(LocalTools.prototype);again.store=l.store;await again.restoreExportFolder();
 assert.equal(again.folder,handle);assert.deepEqual(Array.from(again.folderLocation),['Downloads','물리치료현황']);
});

test('legacy folder connection remains usable without inventing a parent path',async()=>{
 const {LocalTools}=tools(),l=Object.create(LocalTools.prototype),handle={kind:'directory',name:'기존 저장 폴더'};
 l.store=async key=>key==='folder'?handle:undefined;await l.restoreExportFolder();
 assert.equal(l.folder,handle);assert.equal(l.folderLocation,undefined);
});

test('a failed folder selection save keeps the previous working folder and display location',async()=>{
 const next={kind:'directory',name:'물리치료현황'};
 const {LocalTools}=tools(Date,{showDirectoryPicker:async()=>next}),l=Object.create(LocalTools.prototype);
 const previous={kind:'directory',name:'이전 폴더'};l.folder=previous;l.folderLocation=['이전 폴더'];
 l.store=async()=>{throw Error('disk full');};await assert.rejects(l.chooseFolder(),/disk full/);
 assert.equal(l.folder,previous);assert.deepEqual(l.folderLocation,['이전 폴더']);
});
test('hourly backup executes when interval elapsed and respects on/off toggle',async()=>{
 const {LocalTools}=tools(),l=Object.create(LocalTools.prototype);
 let backups=0;
 l.backup=async()=>{backups++;l.settings.lastBackupTimestamp=Date.now();};
 l.save=()=>{};l.report=()=>{};

 // 백업 꺼짐 (backup: false)
 l.settings={backup:false,backupIntervalType:'hourly',backupIntervalHours:1,lastBackupTimestamp:0};
 await l.tick();
 assert.equal(backups,0);

 // 백업 켜짐, 간격 경과 (lastBackupTimestamp 없음)
 l.settings.backup=true;
 await l.tick();
 assert.equal(backups,1);

 // 방금 백업했으므로 간격(1시간) 미경과로 실행 안 됨
 await l.tick();
 assert.equal(backups,1);

 // 2시간 전 백업으로 변경 시 다시 실행됨
 l.settings.lastBackupTimestamp=Date.now() - 7200000;
 await l.tick();
 assert.equal(backups,2);
});
test('daily backup respects backupTime setting',async()=>{
 const {LocalTools,dateKey}=tools(),l=Object.create(LocalTools.prototype);
 let backups=0;
 l.backup=async()=>{backups++;l.settings.lastBackupDay=dateKey(new Date());};
 l.save=()=>{};l.report=()=>{};

 // 아직 시간이 안 된 경우 (23:59 설정)
 l.settings={backup:true,backupIntervalType:'daily',backupTime:'23:59',lastBackupDay:null};
 await l.tick();
 // 현재 시각이 23:59가 아니면 0이어야 함
 if (`${String(new Date().getHours()).padStart(2,'0')}:${String(new Date().getMinutes()).padStart(2,'0')}` < '23:59') {
   assert.equal(backups,0);
 }

 // 시간이 도달한 경우 (00:00 설정)
 l.settings.backupTime='00:00';
 await l.tick();
 assert.equal(backups,1);

 // 오늘 이미 실행했으면 다시 실행되지 않음
 await l.tick();
 assert.equal(backups,1);
});

test('cleanupOldBackups deletes oldest backups when count exceeds backupMaxCount', async () => {
 const {LocalTools} = tools();
 const l = Object.create(LocalTools.prototype);
 l.settings = { backupMaxCount: 3 };

 // Mock IndexedDB
 const idbFiles = new Map([
   ['backup-2026-10-01T10:00:00.000Z', 'data1'],
   ['backup-2026-10-02T10:00:00.000Z', 'data2'],
   ['backup-2026-10-03T10:00:00.000Z', 'data3'],
   ['backup-2026-10-04T10:00:00.000Z', 'data4'],
   ['backup-2026-10-05T10:00:00.000Z', 'data5']
 ]);
 l.db = async () => ({
   transaction: () => ({
     objectStore: () => ({
       getAllKeys: () => ({
         set onsuccess(fn) { fn({ target: { result: [...idbFiles.keys()] } }); },
         get result() { return [...idbFiles.keys()]; }
       }),
       delete: (key) => { idbFiles.delete(key); }
     })
   })
 });

 // Mock Folder
 const folderFiles = new Map([
   ['PT현황_전체백업_2026-10-01T10-00-00.json', true],
   ['PT현황_전체백업_2026-10-02T10-00-00.json', true],
   ['PT현황_전체백업_2026-10-03T10-00-00.json', true],
   ['PT현황_전체백업_2026-10-04T10-00-00.json', true],
   ['PT현황_전체백업_2026-10-05T10-00-00.json', true]
 ]);
 l.folder = {
   values: async function* () {
     for (const name of folderFiles.keys()) {
       yield { kind: 'file', name };
     }
   },
   removeEntry: async (name) => {
     folderFiles.delete(name);
   }
 };

 // 5개 중 최대 보관 개수 3개 설정이므로 가장 오래된 2개 삭제되어야 함
 await l.cleanupOldBackups();

 assert.equal(idbFiles.size, 3);
 assert.equal(idbFiles.has('backup-2026-10-01T10:00:00.000Z'), false);
 assert.equal(idbFiles.has('backup-2026-10-02T10:00:00.000Z'), false);
 assert.equal(idbFiles.has('backup-2026-10-03T10:00:00.000Z'), true);
 assert.equal(idbFiles.has('backup-2026-10-04T10:00:00.000Z'), true);
 assert.equal(idbFiles.has('backup-2026-10-05T10:00:00.000Z'), true);

 assert.equal(folderFiles.size, 3);
 assert.equal(folderFiles.has('PT현황_전체백업_2026-10-01T10-00-00.json'), false);
 assert.equal(folderFiles.has('PT현황_전체백업_2026-10-02T10-00-00.json'), false);
 assert.equal(folderFiles.has('PT현황_전체백업_2026-10-05T10-00-00.json'), true);
});

test('isWithinWorkHours correctly determines work hours', () => {
 const {LocalTools} = tools();
 const l = Object.create(LocalTools.prototype);

 // 주간 근무: 09:00 ~ 18:00
 assert.equal(l.isWithinWorkHours('08:59', '09:00', '18:00'), false);
 assert.equal(l.isWithinWorkHours('09:00', '09:00', '18:00'), true);
 assert.equal(l.isWithinWorkHours('14:30', '09:00', '18:00'), true);
 assert.equal(l.isWithinWorkHours('18:00', '09:00', '18:00'), true);
 assert.equal(l.isWithinWorkHours('18:01', '09:00', '18:00'), false);
 assert.equal(l.isWithinWorkHours('23:00', '09:00', '18:00'), false);
 assert.equal(l.isWithinWorkHours('03:00', '09:00', '18:00'), false);
});

test('backup pauses outside work hours when workHoursOnly is enabled', async () => {
 const {LocalTools} = tools();
 const l = Object.create(LocalTools.prototype);
 let backups = 0;
 l.backup = async () => { backups++; };
 l.save = () => {};
 l.report = () => {};

 // 현재 시각 가져오기
 const now = new Date();
 const clock = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

 // 1) 현재 시각이 비근무 시간인 설정 (현재 시각 1시간 뒤 출근, 2시간 뒤 퇴근)
 const futureHour = (now.getHours() + 1) % 24;
 const futureHour2 = (now.getHours() + 2) % 24;
 const fakeStart = `${String(futureHour).padStart(2, '0')}:00`;
 const fakeEnd = `${String(futureHour2).padStart(2, '0')}:00`;

 l.settings = {
   backup: true,
   backupIntervalType: 'hourly',
   backupIntervalHours: 1,
   lastBackupTimestamp: 0, // 백업 대상
   workHoursOnly: true,
   workStartTime: fakeStart,
   workEndTime: fakeEnd
 };

 await l.tick();
 // 근무 시간 외이므로 백업되지 않아야 함
 assert.equal(backups, 0);

 // 2) 현재 시각이 근무 시간에 포함되도록 설정 (00:00 ~ 23:59)
 l.settings.workStartTime = '00:00';
 l.settings.workEndTime = '23:59';

 await l.tick();
 // 근무 시간 내이므로 백업 실행되어야 함
 assert.equal(backups, 1);
});

test('device settings dialog renders current app version badge in header', () => {
 function createMockElement(tag = 'div') {
   const el = {
     tagName: tag.toUpperCase(),
     innerHTML: '',
     textContent: '',
     value: '',
     checked: false,
     dataset: {},
     classList: { add() {}, remove() {}, contains() { return false; }, toggle() {} },
     style: {},
     remove() {},
     showModal() {},
     close() {},
     click() {},
     appendChild() {},
     append() {},
     addEventListener() {},
     setAttribute() {},
     closest() { return createMockElement(); },
     querySelector() { return createMockElement(); },
     querySelectorAll() { return []; }
   };
   return el;
 }
 const fakeDoc = {
   createElement(tag) { return createMockElement(tag); },
   body: createMockElement('body')
 };
 const window = { addEventListener() {}, ptSheetClock: { enabled: true } };
 vm.runInNewContext((fs.readFileSync(require.resolve('../device-settings.js'),'utf8')+'\n'+fs.readFileSync(require.resolve('../local-tools.js'),'utf8')), {
   window,
   document: fakeDoc,
   Blob,
   TextEncoder,
   Date,
   localStorage: { getItem() { return null; } },
   setTimeout
 });
 const { LocalTools } = window.PTLocalTools;
 const l = Object.create(LocalTools.prototype);
 l.app = { appVersion: 'v433', getDefaultRowCount() { return 120; } };
 l.settings = {};
 l.status = '';
 l.applySettingsToDialog = () => {};
 l.bindDialogEvents = () => {};
 l.updateScheduleSummary = () => {};
 l.renderHistory = () => {};
 l.renderExportHistory = () => {};
 l.updateUsagePanel = () => {};

 l.open('backup');

 assert.ok(l.dialog, 'dialog should be created');
 assert.equal(l.dialog.className, 'device-settings-dialog', 'dialog should have device-settings-dialog class');
 assert.match(l.dialog.innerHTML, /현재 버전: v433/);
 assert.match(l.dialog.innerHTML, /device-settings-version-badge/);
 assert.match(l.dialog.innerHTML, /data-update-banner/);
});

test('device settings shows update banner and triggers applyUpdate when update is available', async () => {
 function createMockElement(tag = 'div') {
   const el = {
     tagName: tag.toUpperCase(),
     innerHTML: '',
     textContent: '',
     value: '',
     checked: false,
     hidden: true,
     dataset: {},
     classList: { add() {}, remove() {}, contains() { return false; }, toggle() {} },
     style: {},
     remove() {},
     showModal() {},
     close() {},
     click() {},
     appendChild() {},
     append() {},
     addEventListener() {},
     setAttribute() {},
     closest() { return createMockElement(); },
     querySelector() { return createMockElement(); },
     querySelectorAll() { return []; }
   };
   return el;
 }
 const banner = createMockElement('div');
 const applyButton = createMockElement('button');
 let highlighted = false;
 banner.classList.toggle = (name, on) => { if (name === 'has-update') highlighted = on; };
 const fakeDoc = {
   createElement(tag) {
     const el = createMockElement(tag);
     el.querySelector = (sel) => {
       if (sel === '[data-update-banner]') return banner;
       if (sel === '[data-apply-update]') return applyButton;
       return createMockElement();
     };
     el.querySelectorAll = (sel) => {
       if (sel === '[data-apply-update]') return [applyButton];
       return [];
     };
     return el;
   },
   body: createMockElement('body')
 };
 const window = { addEventListener() {}, ptSheetClock: { enabled: true } };
 vm.runInNewContext((fs.readFileSync(require.resolve('../device-settings.js'),'utf8')+'\n'+fs.readFileSync(require.resolve('../local-tools.js'),'utf8')), {
   window,
   document: fakeDoc,
   Blob,
   TextEncoder,
   Date,
   localStorage: { getItem() { return null; } },
   setTimeout
 });
 const { LocalTools } = window.PTLocalTools;
 const l = Object.create(LocalTools.prototype);
 let updateApplied = 0;
 l.app = {
   appVersion: 'v434',
   isUpdateAvailable: true,
   applyUpdate() { updateApplied++; },
   checkForUpdate: async () => true,
   getDefaultRowCount() { return 120; }
 };
 l.settings = {};
 l.status = '';
 l.applySettingsToDialog = () => {};
 l.bindDialogEvents = () => {};
 l.updateScheduleSummary = () => {};
 l.renderHistory = () => {};
 l.renderExportHistory = () => {};
 l.updateUsagePanel = () => {};

 l.open('backup');

 assert.equal(highlighted, true, 'version strip should highlight the available update');
 assert.equal(applyButton.hidden, false, 'one update action should be shown next to the version');

 // 사용자가 지금 새로고침 버튼을 눌렀을 때
 await applyButton.onclick();
 assert.equal(updateApplied, 1, 'applyUpdate should be called');
});

test('initUpdateNotifier listens for pt-app-update-available and displays toolbar dot and header notice button', () => {
 const listeners = {};
 const fakeDoc = {
   createElement(tag) {
     return {
       tagName: tag.toUpperCase(),
       hidden: true,
       classList: { add(cls) { this[cls] = true; } },
       setAttribute() {},
       append() {}
     };
   },
   getElementById() { return null; },
   querySelector(sel) {
     if (sel === '.toolbar-actions-panel-inner') return { prepend() {}, append() {} };
     if (sel === '.date-controls-bar') return { append() {} };
     return null;
   }
 };
 const window = {
   addEventListener(evt, fn) { listeners[evt] = fn; },
   dispatchEvent(e) { if (listeners[e.type]) listeners[e.type](e); }
 };
 vm.runInNewContext((fs.readFileSync(require.resolve('../device-settings.js'),'utf8')+'\n'+fs.readFileSync(require.resolve('../local-tools.js'),'utf8')), {
   window,
   document: fakeDoc,
   Blob, TextEncoder, Date, localStorage: { getItem() { return null; } }, setTimeout
 });
 const { LocalTools } = window.PTLocalTools;
 const l = Object.create(LocalTools.prototype);
 l.updateDot = { hidden: true };
 l.button = { classList: { add() {} }, title: '' };
 l.app = { latestServerVersion: 'v446', isUpdateAvailable: false };
 l.initUpdateNotifier();

 // 업데이트 이벤트 발생 시 알림 닷이 노출되어야 함
 listeners['pt-app-update-available']({ type: 'pt-app-update-available', detail: { version: 'v446' } });
 assert.equal(l.updateDot.hidden, false, 'update dot should become visible');
});

test('tick defers scheduled backup and PDF while user is actively interacting with a cell', async () => {
 const scheduled = [];
 const fakeSetTimeout = (fn, ms) => { scheduled.push({ fn, ms }); return scheduled.length; };
 const window = { addEventListener() {} };
 vm.runInNewContext((fs.readFileSync(require.resolve('../device-settings.js'),'utf8')+'\n'+fs.readFileSync(require.resolve('../local-tools.js'),'utf8')), {
   window, Blob, TextEncoder, Date, localStorage: { getItem() { return null; } }, setTimeout: fakeSetTimeout, clearTimeout() {}
 });
 const { LocalTools, previousDay } = window.PTLocalTools;
 const l = Object.create(LocalTools.prototype);
 let busy = true, backups = 0;
 l.app = { isCellInteractionActive: () => busy };
 l.settings = { pdf: false, backup: true, backupTime: '00:00', lastBackupDay: previousDay(new Date()) };
 l.refreshSettings = () => {};
 l.save = () => {};
 l.report = () => {};
 l.backup = async () => { backups++; l.settings.lastBackupDay = window.PTLocalTools.dateKey(new Date()); };
 await l.tick();
 assert.equal(backups, 0, 'tick must skip backup while cell interaction is active');
 assert.equal(scheduled.length, 1, 'tick must schedule a single deferred retry');
 assert.equal(scheduled[0].ms, 5000);
 await l.tick();
 assert.equal(scheduled.length, 1, 'repeated ticks while busy must not stack retry timers');
 busy = false;
 scheduled[0].fn();
 await new Promise(r => setImmediate(r));
 assert.equal(backups, 1, 'deferred retry must run backup once interaction ends');
});
