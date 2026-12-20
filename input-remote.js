// Numeric wire format v1. Preserve order across releases. No row, text, URL or stack.
class PTRemoteDiagnostics {
  static key = 'PT_DIAG_SENDER_V1';
  static readerKey = 'PT_DIAG_READER_V1';
  static kinds = ['error','rejection','slow','search','lost','manual','storage'];
  static focus = ['sheet','armed','editing','search','body','other'];
  static sources = ['cell-editor','app','sheet-keyboard','patient-search-dialog','cloud-sync','app-events','table-view','autocomplete','input-health'];
  static flags = ['composing','guarded','search','suggestions','pulling','pushing','pending'];
  static valid(key) { return typeof key === 'string' && /^[a-f0-9]{64}$/.test(key); }
  static pack(raw) {
    const e = PTInputHealth.sanitize(raw);
    const kind = this.kinds.indexOf(e?.reason);
    if (kind < 0) return null;
    return {ts:e.at,kind,info:[e.version,PTInputHealth.columns.indexOf(e.col)+1,this.focus.indexOf(e.focus),
      this.flags.reduce((n,k,i)=>n | (Number(e[k])<<i),0),e.delay,this.sources.indexOf(e.source)+1,e.line]};
  }
  static format(e) {
    const [v,c,f,b,ms,s,line] = e.details;
    const flags = ['한글 조합','입력 보호','검색','자동완성','수신','전송','동기화 대기'].filter((_,i)=>b & (1<<i));
    return [new Date(e.occurred).toLocaleString('ko-KR'),'PC-'+e.device,'v'+v,
      PTInputHealth.reasons[this.kinds[e.reason]],PTInputHealth.columns[c-1],this.focus[f],
      ...flags,ms && ms+'ms',s && this.sources[s-1]+':'+line].filter(Boolean).join(' · ');
  }
  // Pin both credentials to the intended project, independent of editable sync settings.
  async rpc(method,body) {
    const response = await fetch(DEFAULT_SUPABASE_URL+'/rest/v1/rpc/pt_diag_'+method,{
      method:'POST',cache:'no-store',credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',
      headers:{apikey:DEFAULT_SUPABASE_KEY,'Content-Type':'application/json'},
      body:JSON.stringify(body),signal:AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error([401,403].includes(response.status) ? '키의 종류와 사용 권한을 확인하세요.' :
      response.status===404 ? '진단 서버 설정이 필요합니다.' : '진단 서버 응답 오류');
    return response.json();
  }
  config() {
    try {
      const token=localStorage.getItem(PTRemoteDiagnostics.key);
      return PTRemoteDiagnostics.valid(token) ? token : null;
    } catch { return null; }
  }
  start() {
    if (this.started) return;
    this.started=true;
    window.addEventListener('online',()=>this.schedule());
    window.addEventListener('storage',e=>{ if (e.key===PTRemoteDiagnostics.key) this.schedule(); });
    this.schedule();
  }
  slot(i) { return PTRemoteDiagnostics.key+'.'+i; }
  read(i) {
    try {
      const raw=JSON.parse(localStorage.getItem(this.slot(i)));
      if (!raw || !Number.isSafeInteger(raw.ts)) return null;
      if (raw.ts<Date.now()-2592000000 || raw.ts>Date.now()+300000 || (raw.sent && raw.ts<=Date.now()-300000)) {
        localStorage.removeItem(this.slot(i));
        return null;
      }
      if (raw.sent===true) return {ts:raw.ts,kind:i,sent:true};
      if (
          !Array.isArray(raw.info) || raw.info.length!==7 || !raw.info.every((n,j)=>Number.isInteger(n) &&
            n>=0 && n<=[999999,10,5,127,60000,9,100000][j])) return null;
      return {ts:raw.ts,kind:i,info:raw.info,sent:raw.sent===true};
    } catch { return null; }
  }
  enqueue(entry) {
    if (!this.config()) return;
    const event=PTRemoteDiagnostics.pack(entry);
    if (!event) return;
    const old=this.read(event.kind);
    if (old && event.ts-old.ts<300000) return;
    localStorage.setItem(this.slot(event.kind),JSON.stringify(event));
    this.schedule();
  }
  pending() {
    return PTRemoteDiagnostics.kinds.map((_,i)=>this.read(i)).filter(e=>e && !e.sent);
  }
  schedule() {
    if (this.timer || this.busy || !this.config() || !this.pending().length) return;
    this.timer=setTimeout(()=>{ this.timer=null; void this.flush(); },this.backoff || 250);
  }
  async flush() {
    const token=this.config();
    if (!token || this.busy || navigator.onLine===false) return;
    this.busy=true;
    try {
      for (const {ts,kind,info} of this.pending()) {
        if (token!==this.config()) break;
        const ok=await this.rpc('send',{token,ts,kind,info});
        if (typeof ok!=='boolean') throw new Error();
        if (token===this.config() && this.read(kind)?.ts===ts)
          localStorage.setItem(this.slot(kind),JSON.stringify({ts,sent:true}));
      }
      this.backoff=0;
    } catch { this.backoff=Math.min(1800000,(this.backoff || 15000)*2); }
    finally { this.busy=false; this.schedule(); }
  }
  bind(panel) {
    const get=k=>panel.querySelector('[data-diag-'+k+']');
    const key=get('key'), msg=get('status'), report=get('report');
    if (!key) return;
    const remember=get('remember'), forget=get('forget');
    const savedReader=()=>{
      try {
        const value=localStorage.getItem(PTRemoteDiagnostics.readerKey);
        return PTRemoteDiagnostics.valid(value) ? value : '';
      } catch { return ''; }
    };
    const refreshReader=()=>{
      const saved=!!savedReader();
      remember.checked=saved;
      forget.hidden=!saved;
      get('state').textContent=saved ? '관리자 조회 키 저장됨' : '';
    };
    refreshReader();
    const status=()=>{msg.textContent=this.config() ? '전송 키 저장됨 · 대기 '+this.pending().length+'건' : '이 기기에서 전송 꺼짐';};
    status();
    const take=()=>{const token=key.value.trim();key.value='';return token;};
    let cursor=null;
    get('save').onclick=async()=>{
      const token=take();
      if (!PTRemoteDiagnostics.valid(token)) {msg.textContent='PC 전송 키를 확인하세요.';return;}
      get('save').disabled=get('stop').disabled=true;
      try {
        const device=await this.rpc('verify',{token});
        if (!Number.isInteger(device) || !key.isConnected || !panel.closest('dialog')?.open) throw new Error();
        if (this.config() && this.config()!==token) {
          PTRemoteDiagnostics.kinds.forEach((_,i)=>localStorage.removeItem(this.slot(i)));
        }
        localStorage.setItem(PTRemoteDiagnostics.key,token);
        this.backoff=0;
        this.schedule();
        status();
        msg.textContent+=" · PC-"+device;
      } catch { msg.textContent='전송 키를 저장하지 못했습니다. 연결과 키를 확인하세요.'; }
      finally {get('save').disabled=get('stop').disabled=false;}
    };
    get('stop').onclick=()=>{
      localStorage.removeItem(PTRemoteDiagnostics.key);
      PTRemoteDiagnostics.kinds.forEach((_,i)=>localStorage.removeItem(this.slot(i)));
      status();
    };
    const load=async more=>{
      const typed=take(), previous=savedReader();
      const token=typed || previous;
      const save=typed && remember.checked;
      if (!PTRemoteDiagnostics.valid(token)) {msg.textContent='관리자 조회 키를 입력하세요.';return;}
      const dialog=panel.closest('dialog');
      const generation=++request;
      get('read').disabled=get('more').disabled=true;
      report.value='';
      msg.textContent='조회 중…';
      try {
        const data=await this.rpc('read',{token,before_id:more ? cursor : null});
        if (generation!==request || !dialog?.open || !key.isConnected) return;
        if (!Array.isArray(data)) throw new Error('응답 형식을 확인하세요.');
        report.value=data.map(e=>PTRemoteDiagnostics.format(e)).join('\n') || '조회된 기록이 없습니다.';
        cursor=data.length===50 ? data.at(-1).id : null;
        msg.textContent='최근 30일 · 수신 순서 · '+data.length+'건';
        if (save && remember.checked && savedReader()===previous) {
          try {
            localStorage.setItem(PTRemoteDiagnostics.readerKey,token);
            refreshReader();
          } catch { msg.textContent+=' · 관리자 키 저장 실패'; }
        }
      } catch (err) { if (generation===request) msg.textContent='조회 실패 · '+err.message; }
      finally {if (generation===request) {get('read').disabled=false; get('more').disabled=!cursor;}}
    };
    let request=0;
    get('read').onclick=()=>load(false);
    get('more').onclick=()=>load(true);
    const reset=()=>{ request++;cursor=null;key.value=report.value='';get('more').disabled=true;get('read').disabled=false;refreshReader();status(); };
    forget.onclick=()=>{
      try {
        localStorage.removeItem(PTRemoteDiagnostics.readerKey);
        reset();
        msg.textContent='이 브라우저의 관리자 조회 키를 삭제했습니다.';
      } catch { refreshReader();msg.textContent='관리자 키를 삭제하지 못했습니다.'; }
    };
    remember.onchange=()=>{ if (!remember.checked && savedReader()) forget.onclick(); };
    panel.closest('dialog')?.addEventListener('close',reset,{once:true});
    get('box').ontoggle=()=>{if (!get('box').open) reset();else status();};
  }
}
