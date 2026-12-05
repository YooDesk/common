import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source=await readFile(new URL('../packages/desk/app.js',import.meta.url),'utf8');
const start=source.indexOf('  function restartConnection('),end=source.indexOf('  async function runConnection(',start);
const wiring=source.split('\n').find(line=>line.includes("el('display').addEventListener('change'"));
assert(start>=0&&end>start&&wiring);
function fixture(){
  let listener;const calls=[],controller=new AbortController();
  const scope=vm.createContext({productId:'fixture-brand',connectionWanted:true,connectorAccess:false,
    connectionGeneration:3,connectionController:controller,retryDelay:8000,streamOpenedAt:null,lastPong:100,
    performance:{now:()=>1000},window:{'fixture-brand-desk-diagnostics':{}},navigator:{onLine:true},
    disconnect(){calls.push('disconnect');},setStatus(){},scheduleConnection(delay){calls.push(delay);},
    el(id){assert.equal(id,'display');return {addEventListener(type,fn){assert.equal(type,'change');listener=fn;}};}});
  vm.runInContext(source.slice(start,end)+'\n'+wiring,scope);
  return {scope,calls,controller,change:()=>listener(new Event('change'))};
}
test('a requested display change aborts old work and schedules immediately despite prior failure backoff',()=>{
  const f=fixture();f.change();assert.deepEqual(f.calls,['disconnect',0]);
  assert(f.controller.signal.aborted);assert.equal(f.scope.connectionGeneration,4);
  assert.equal(f.scope.retryDelay,500);assert.equal(f.scope.window['fixture-brand-desk-diagnostics'].lastReconnectReason,'display_changed');
});
test('actual unexpected disconnects retain their existing bounded backoff',()=>{
  const f=fixture();f.scope.restartConnection(true,'events_closed');
  assert.deepEqual(f.calls,['disconnect',8000]);assert.equal(f.scope.retryDelay,10000);
});
test('display selection after the user stops does not restart a connection',()=>{
  const f=fixture();f.scope.connectionWanted=false;f.change();
  assert.deepEqual(f.calls,[]);assert(!f.controller.signal.aborted);assert.equal(f.scope.connectionGeneration,3);
});
