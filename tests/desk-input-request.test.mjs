import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const source=await readFile(new URL('../packages/desk/app.js',import.meta.url),'utf8');
const snippet=source.slice(source.indexOf('  function headers('),source.indexOf('  function showLogin('));
const input='/desk/api/sessions/desk-a/input/';
const stale=()=>Response.json({error:{code:'invalid_request',retryable:true,
  details:{stage:'csrf',field:'x-csrf-token'}}},{status:400});
function fixture(respond){
  const calls=[];let next=0;
  const state={csrf:'cached',accessInstance:'instance-1',sessionId:'desk-a'};
  const context=vm.createContext({state,api:'/desk/api',access:'/access',connectorAccess:true,
    connectionWanted:false,AbortSignal,DOMException,Uint8Array,Blob,navigator:{},
    requestId:()=>`request-${++next}`,fetch:async(url,init)=>{
      calls.push({url,method:init.method,headers:{...init.headers}});
      return respond?respond(url,init,calls.length):Response.json({data:{ok:true}});
    }});
  vm.runInContext(snippet,context);return {context,state,calls};
}
test('input sends one bound POST using cached CSRF without a GET',async()=>{
  const f=fixture();await f.context.request('POST',input,{type:'key'});
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].method,'POST');
  assert.equal(f.calls[0].headers['X-CSRF-Token'],'cached');
  assert.equal(f.calls[0].headers['X-Access-Instance'],'instance-1');
});
test('explicit pre-execution CSRF rejection refreshes once with the same request ID',async()=>{
  const f=fixture((url,init,n)=>n===1?stale():init.method==='GET'?
    Response.json({data:{csrf_token:'rotated'}},{headers:{'X-Access-Instance':'instance-1'}}):Response.json({data:{ok:true}}));
  await f.context.request('POST',input,{type:'key'});
  assert.deepEqual(f.calls.map(c=>c.method),['POST','GET','POST']);
  assert.equal(f.calls[0].headers['X-Request-ID'],f.calls[2].headers['X-Request-ID']);
  assert.equal(f.calls[2].headers['X-CSRF-Token'],'rotated');
  assert.equal(f.calls[2].headers['X-Access-Instance'],'instance-1');
});
test('changed access instance after CSRF rejection cancels instead of replaying',async()=>{
  const f=fixture((url,init,n)=>n===1?stale():Response.json({data:{csrf_token:'other'}},
    {headers:{'X-Access-Instance':'instance-2'}}));
  await assert.rejects(f.context.request('POST',input,{type:'key'}),{name:'AbortError'});
  assert.deepEqual(f.calls.map(c=>c.method),['POST','GET']);assert.equal(f.state.csrf,'cached');
});
test('unknown network outcome and access rejection never replay input',async()=>{
  for(const respond of [()=>{throw new TypeError('network');},()=>Response.json({error:{code:'forbidden'}},{status:403})]){
    const f=fixture(respond);await assert.rejects(f.context.request('POST',input,{type:'key'}));
    assert.equal(f.calls.length,1);
  }
});
test('aborted queued input never reaches fetch',async()=>{
  const f=fixture();const controller=new AbortController();controller.abort();
  await assert.rejects(f.context.request('POST',input,{type:'key'},controller.signal),{name:'AbortError'});
  assert.equal(f.calls.length,0);
});
test('non-input writes retain their session preflight',async()=>{
  const f=fixture((url,init)=>init.method==='GET'?
    Response.json({data:{csrf_token:'fresh'}},{headers:{'X-Access-Instance':'instance-1'}}):Response.json({data:{ok:true}}));
  await f.context.request('POST','/desk/api/sessions/desk-a/endpoint/',{action:'files.list'});
  assert.deepEqual(f.calls.map(c=>c.method),['GET','POST']);
});
test('a second CSRF rejection is returned without another refresh or replay',async()=>{
  const f=fixture((url,init)=>init.method==='GET'?
    Response.json({data:{csrf_token:'rotated'}},{headers:{'X-Access-Instance':'instance-1'}}):stale());
  await assert.rejects(f.context.request('POST',input,{type:'key'}),error=>error.csrfRejected===true);
  assert.deepEqual(f.calls.map(c=>c.method),['POST','GET','POST']);
});
