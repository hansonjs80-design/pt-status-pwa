const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
function setup(){
  const store=new Map(), calls=[];
  const ctx=vm.createContext({navigator:{onLine:true},window:{addEventListener(){}},setTimeout:()=>1,
    localStorage:{getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)}});
  for(const name of ['input-health','input-remote']) vm.runInContext(fs.readFileSync(require.resolve('../'+name+'.js'),'utf8'),ctx);
  const d=vm.runInContext('new PTRemoteDiagnostics()',ctx);
  d.rpc=async(method,payload)=>{calls.push(payload);return true;};
  return {d,store,calls,enable:()=>store.set(d.constructor.key,'a'.repeat(64))};
}
test('diagnostics off by default, excludes patient input and local row, deduplicates across reload',async()=>{
  const {d,store,calls,enable}=setup();
  const e={reason:'error',at:Date.now()-1000,row:9329,col:'name',source:'PRIVATE',value:'PRIVATE'};
  d.enqueue(e);
  assert.equal(store.size,0);
  enable();
  d.enqueue({...e,reason:'restored'});
  assert.equal(d.pending().length,0);
  d.enqueue(e);
  await d.flush();
  assert.doesNotMatch(JSON.stringify(calls),/PRIVATE/);
  assert.deepEqual([...calls[0].info],[0,4,5,0,0,0,0]);
  const d2=new d.constructor();
  d2.enqueue({...e,at:e.at+500});
  assert.equal(d2.pending().length,0);
  await d2.flush();
});
test('offline retry keeps numeric fields only, with one pending slot per category',async()=>{
  const {d,store,calls,enable}=setup();enable();
  const e={reason:'search',at:Date.now()-300100};
  d.enqueue(e);
  d.enqueue({...e,at:e.at+299999});
  assert.equal(d.pending()[0].ts,e.at);
  d.enqueue({...e,at:e.at+300000});
  const ok=d.rpc;
  d.rpc=async()=>{throw new Error('offline')};
  await d.flush();
  assert.equal(d.pending().length,1);
  assert.equal(d.backoff,30000);
  const k=d.slot(3);
  store.set(k,JSON.stringify({...JSON.parse(store.get(k)),text:'PRIVATE'}));
  d.rpc=ok;
  await d.flush();
  assert.equal(d.pending().length,0);
  assert.doesNotMatch(JSON.stringify(calls),/PRIVATE/);
  d.enqueue({...e,at:Date.now()});
  assert.equal(d.pending().length,0);
  assert.equal(JSON.parse(store.get(k)).info,undefined);
});
