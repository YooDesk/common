import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const source=await readFile(new URL('../packages/desk/app.js',import.meta.url),'utf8');
const start=source.indexOf('  var connectionWanted = false;'),end=source.indexOf('  // protobuf ',start);
assert(start>=0&&end>start);
function fixture(){
  const requests=[], timers=[], callbacks=[], storage=new Map();let release,entered,reloads=0;
  const gate=new Promise(resolve=>release=resolve),posted=new Promise(resolve=>entered=resolve);
  const state={sessionId:null,stream:null,readonly:false,capabilities:{pointer:true,keyboard:true}};
  let serial=0;
  const context=vm.createContext({productId:'fixture-brand',state,api:'/desk',window:new EventTarget(),navigator:{onLine:true},AbortController,AbortSignal,DOMException,Promise,performance,
    connectorAccess:false, document:{documentElement:{dataset:{}}},location:{pathname:'/desk/',href:'https://device.example/desk/',reload(){reloads++;}},
    viewerRecoveryTransport:null, viewerRecoveryCredential:'', intranetSession:false,
    viewerEntryFetch:async()=>({ok:true,headers:{get:()=> 'text/html'}}),
    sessionStorage:{getItem:key=>storage.get(key),setItem:(key,value)=>storage.set(key,value)},
    setTimeout:(callback,delay)=>{callbacks.push(callback);timers.push(delay);return timers.length;},clearTimeout(){},setStatus(){},say(){},el:()=>({value:'0'}),updateReadonlyControl(){},
    loadCapabilities:async()=>{},loadDisplays:async()=>{},message:{textContent:''},
    disconnect:()=>{state.sessionId=null;state.stream=null;return Promise.resolve();},
    request:async(method,url)=>{requests.push({method,url});if(method==='POST'&&url==='/desk/sessions/'){serial+=1;if(serial===1){entered();await gate;}return {business_session_id:`s${serial}`};}return {};},
  });
  const metricsStart=source.indexOf('  var videoOutputGaps = [];');
  vm.runInContext(source.slice(metricsStart,source.indexOf('  function ensureDecoder(',metricsStart)),context);
  vm.runInContext(source.slice(start,end),context);
  const openEvents=context.openEvents;
  context.openEvents=async()=>{};context.waitForStream=async()=>{state.stream={readyState:1};};context.connectionWanted=true;
  return {context,state,requests,release,posted,timers,callbacks,storage,reloads:()=>reloads,openEvents};
}

test('incompatible recording component closes the attached intranet transport without recovery', async()=>{
  const {context,timers}=fixture();
  let closes=0,uninstall;
  context.connectorAccess=true;
  context.document.readyState='complete';
  context.document.getElementById=()=>({dataset:{}});
  context.window['fixture-brand-transport-ready']=Promise.resolve({
    async close(options){closes++;uninstall=options.uninstall;throw new Error('close failed');},
    reconnect(){assert.fail('unexpected recovery');},
  });
  vm.runInContext(source.slice(source.indexOf('  async function initializeViewer('),source.indexOf('  var transportReady =')),context);
  await assert.rejects(context.initializeViewer({intranet:{}}),/请更新受控端录屏组件/);
  context.recoverViewerTransport();
  assert.equal(closes,1);
  assert.equal(uninstall,false);
  assert.equal(context.viewerRecoveryTransport,null);
  assert.deepEqual(timers,[]);
});

test('Desk heartbeat uses authenticated events while the video writer is busy',()=>{
  const {context,state}=fixture();
  const sent=[];let tick,restarts=0,now=1000;
  Object.assign(context,{setInterval:fn=>{tick=fn;},performance:{now:()=>now},el:()=>null,WebSocket:{OPEN:1},restartConnection:()=>{restarts++;}});
  context.window['fixture-brand-desk-diagnostics']={};
  state.stats={frames:0,bytes:0,since:0,ping:null};
  state.stream={readyState:1,send:()=>{throw new Error('video write must not carry heartbeat');}};
  state.events={readyState:1,send:message=>sent.push(JSON.parse(message))};
  context.lastPong=now;
  const end=source.indexOf('  function teardown()');
  const start=source.lastIndexOf('  setInterval(function () {',end);
  vm.runInContext(source.slice(start,end),context);
  tick();
  assert.equal(sent[0].type,'ping');assert.equal(restarts,0);
  now=9001;tick();assert.equal(restarts,1,'the original eight-second heartbeat deadline remains enforced');
  context.WebSocket.resumable=true;
  now=61000;tick();assert.equal(restarts,1,'carrier recovery can outlast the original heartbeat deadline');
  context.lastPong=now;
  now=76001;tick();assert.equal(restarts,1,'a pong after recovery resets the deadline');
  now=136001;tick();assert.equal(restarts,2,'the resumable heartbeat still has a deadline');
});

test('events setup waits for open and cancellation closes only its socket',async()=>{
  const f=fixture(),sockets=[];
  f.context.URL=URL;f.context.location={origin:'https://device.example'};
  f.context.WebSocket=class{constructor(){sockets.push(this);}close(){this.closed=true;}};
  const abort=new AbortController();
  let ready=false;
  const opening=f.openEvents('/events',0,abort.signal).then(()=>{ready=true;});
  await new Promise(setImmediate);
  assert.equal(ready,false);assert.equal(sockets.length,1);
  sockets[0].onopen();await opening;assert.equal(ready,true);
  const nextAbort=new AbortController();
  const canceled=f.openEvents('/events',0,nextAbort.signal);
  await new Promise(setImmediate);nextAbort.abort();
  await assert.rejects(canceled,{name:'AbortError'});assert.equal(sockets[1].closed,true);
});

test('an idle close stops the viewer even when the stream closes before events', async () => {
  for (const streamFirst of [false, true]) {
    const {context, state, openEvents} = fixture();
    let cleared = 0, closed = 0, stopped = 0;
    Object.assign(context, {
      URL, location: {origin: 'https://device.example'}, connectorAccess: true, intranetSession: true,
      WebSocket: class {close() {}}, clearRefreshProof() {}, stopAccessRenewal() {stopped++;},
      canvas: {width: 20, height: 10}, ctx: {clearRect() {cleared++;}},
      stopConnection() {context.connectionWanted = false; return Promise.resolve();},
      viewerRecoveryTransport: {close(options) {assert.equal(options.uninstall, false); closed++;}},
    });
    if (streamFirst) {
      context.request = async () => { throw Object.assign(new Error('input_idle_timeout'), {status: 403}); };
      await context.runConnection();
    } else {
      const opening = openEvents('/events', 0, new AbortController().signal);
      await new Promise(setImmediate);
      state.events.onopen();
      await opening;
      state.events.onmessage({data: JSON.stringify({type: 'session.closed', payload: {reason: 'input_idle_timeout'}})});
    }
    await new Promise(setImmediate);
    assert.equal(context.connectionWanted, false);
    assert.deepEqual([cleared, closed, stopped], [1, 1, 1]);
  }
});

function mediaFixture() {
  const f=fixture(),sockets=[];let reset=0,refresh=0;
  class Socket extends EventTarget {
    static OPEN=1;
    static mediaAvailable=true;
    constructor(url,protocols){super();this.url=url;this.protocols=protocols;this.media=protocols.some(p=>/^raccess\.media-ws\.v[12]$/.test(p));this.readyState=0;this.mediaEpoch=2;sockets.push(this);}
    close(){this.readyState=3;this.onclose?.();}
    discardMedia(){this.discarded=true;}
  }
  Object.assign(f.context,{WebSocket:Socket,URL,URLSearchParams,viewerQuery:new URLSearchParams(),location:{origin:'https://device.example'},
    resetDecoder(){reset++;},refreshVideo(){refresh++;},clipboard:{start(){}},chat:{start(){}},
    request:async(method,url)=>{f.requests.push({method,url});return {ticket:'ticket-'+f.requests.length};}});
  f.state.sessionId='business-stays';
  return {...f,sockets,reset:()=>reset,refresh:()=>refresh};
}

test('media epochs reject late reset notices and a closed media flow reopens only video with a fresh ticket',async()=>{
  const f=mediaFixture(),abort=new AbortController();
  const opening=f.context.openStream('/stream',0,abort.signal);
  await new Promise(setImmediate);
  const first=f.sockets[0];assert.equal(first.media,true);first.readyState=1;first.onopen();await opening;
  first.dispatchEvent(new Event('mediareset'));assert.equal(f.reset(),1);
  first.onmessage({data:JSON.stringify({type:'video_reset',media_epoch:2})});assert.equal(f.reset(),1);
  first.onmessage({data:JSON.stringify({type:'video_reset',media_epoch:3})});assert.equal(f.reset(),2);assert(first.discarded);
  first.dispatchEvent(new Event('mediagap'));assert.equal(f.refresh(),1);
  first.close();await new Promise(setImmediate);
  assert.equal(f.sockets.length,2);assert.equal(f.sockets[1].media,false);assert.equal(f.state.sessionId,'business-stays');
  f.sockets[1].readyState=1;f.sockets[1].onopen();await new Promise(setImmediate);
  assert.equal(f.state.stream,f.sockets[1]);
  assert.deepEqual(f.requests.map(r=>r.url),['/desk/sessions/business-stays/stream-tickets/','/desk/sessions/business-stays/stream-tickets/']);
});

test('failed initial media negotiation falls back once without recreating the business session',async()=>{
  const f=mediaFixture(),abort=new AbortController();
  const opening=f.context.openStream('/stream',0,abort.signal);
  await new Promise(setImmediate);f.sockets[0].onerror();await new Promise(setImmediate);
  assert.equal(f.sockets.length,2);assert.equal(f.sockets[1].media,false);
  f.sockets[1].readyState=1;f.sockets[1].onopen();await opening;
  assert.equal(f.state.sessionId,'business-stays');assert.equal(f.requests.length,2);
});

for(const profile of ['dependency2','dependency2-expiry2000'])test(`explicit ${profile} requests only v2 and falls back to reliable video in the same business session`,async()=>{
  const f=mediaFixture(),abort=new AbortController();
  f.context.viewerQuery.set('media_profile',profile);
  const opening=f.context.openStream('/stream',0,abort.signal);
  await new Promise(setImmediate);
  assert(f.sockets[0].protocols.includes('raccess.media-ws.v2'));
  assert(!f.sockets[0].protocols.includes('raccess.media-ws.v1'));
  f.sockets[0].onerror();await new Promise(setImmediate);
  assert.equal(f.sockets.length,2);
  assert.equal(f.sockets[1].media,false);
  f.sockets[1].readyState=1;f.sockets[1].onopen();await opening;
  assert.equal(f.state.sessionId,'business-stays');
  assert.equal(f.requests.length,2);
});
// 服务器已经创建会话但 POST 响应晚到时，模式切换必须释放该资源，且只有一个连接任务。
test('a late session creation is deleted before the replacement connects',async()=>{
  const f=fixture();const old=f.context.runConnection();await f.posted;
  f.context.restartConnection();
  const duplicate=f.context.runConnection();await duplicate;
  assert.equal(f.requests.filter(r=>r.method==='POST').length,1);
  f.release();await old;
  assert(f.requests.some(r=>r.method==='DELETE'&&r.url==='/desk/sessions/s1/'));
  assert.equal(f.state.sessionId,null);
  await f.context.runConnection();
  assert.equal(f.state.sessionId,'s2');
});
// 退出期间到达的创建响应也必须关闭，不能恢复流或触发新的连接。
test('logout during session creation never resumes the stream',async()=>{
  const f=fixture();const attempt=f.context.runConnection();await f.posted;
  f.context.connectionWanted=false;f.context.connectionGeneration+=1;f.context.connectionController.abort();
  f.release();await attempt;
  assert.equal(f.state.sessionId,null);
  assert(f.requests.some(r=>r.method==='DELETE'&&r.url==='/desk/sessions/s1/'));
  await f.context.runConnection();assert.equal(f.requests.filter(r=>r.method==='POST').length,1);
});

test('consecutive unexpected failures back off and a user restart stays immediate',()=>{
  const {context,timers}=fixture();
  context.restartConnection(true);
  context.restartConnection(true);
  context.restartConnection(true);
  assert.deepEqual(timers,[500,1000,2000]);
  context.restartConnection();
  context.restartConnection(true);
  assert.deepEqual(timers.slice(-2),[0,500]);
});
test('an unexpected restart during setup retains its delay after cleanup',async()=>{
  const f=fixture();
  f.context.performance={now:()=>100};
  const old=f.context.runConnection();
  await f.posted;
  f.context.restartConnection(true);
  f.release();
  await old;
  assert.equal(f.timers.at(-1),500);
});

test('a closed intranet transport cannot restart as an ordinary guest',()=>{
  const f=fixture();
  f.context.connectorAccess=true;
  f.context.intranetSession=true;
  f.context.recoverViewerTransport();
  assert.equal(f.context.connectionWanted,false);
  assert.deepEqual(f.timers,[]);
  assert.equal(f.reloads(),0);
});

test('a closed Repeater transport reopens the viewer entry instead of retrying its stale session',async()=>{
  const f=fixture();
  f.context.connectorAccess=true;
  f.context.document.documentElement.dataset.transportState='closed';
  f.context.restartConnection(true,'stream_closed');
  f.context.restartConnection(true,'events_closed');
  await f.context.runConnection();
  assert.deepEqual(f.timers,[1000]);
  assert.equal(f.requests.length,0);
  await Promise.all([f.callbacks[0](), f.callbacks[0]()]);
  assert.equal(f.reloads(),1);
  assert.equal(f.storage.get(f.context.transportRecoveryKey),'1');
});

test('transport recovery waits for network and stops after a bounded number of page attempts',async()=>{
  const f=fixture();
  f.context.connectorAccess=true;
  f.context.navigator.onLine=false;
  f.context.recoverViewerTransport();
  assert.equal(f.timers.length,0);
  f.context.navigator.onLine=true;
  f.context.resumeViewerTransportRecovery(0);
  await f.callbacks[0]();
  assert.equal(f.reloads(),1);
  f.context.stopViewerTransportRecovery();
  f.storage.set(f.context.transportRecoveryKey,'9');
  f.context.recoverViewerTransport();
  assert.deepEqual(f.timers,[0,15000]);
  await f.callbacks[1]();
  assert.equal(f.storage.get(f.context.transportRecoveryKey),'10');
  f.context.stopViewerTransportRecovery();
  f.context.recoverViewerTransport();
  assert.deepEqual(f.timers,[0,15000]);
});

test('an unavailable gateway entry is retried without navigating the existing page to an error',async()=>{
  const f=fixture();
  f.context.connectorAccess=true;
  f.context.viewerEntryFetch=async()=>({ok:false,status:503});
  f.context.recoverViewerTransport();
  await f.callbacks[0]();
  assert.equal(f.reloads(),0);
  assert.deepEqual(f.timers,[1000,2000]);
  f.context.viewerEntryFetch=async()=>({ok:false,status:403});
  await f.callbacks[1]();
  assert.equal(f.reloads(),0);
  assert.equal(f.context.connectionWanted,false);
  assert.deepEqual(f.timers,[1000,2000]);
});

test('connector restart installs a fresh transport and restores access in the same page', async()=>{
  const f=fixture();
  f.context.connectorAccess=true;
  f.state.sessionId='old-desk';
  f.context.viewerRecoveryCredential='test-only';
  const next={state:{path:'websocket'}};
  let closed=false, restored=false;
  f.context.disconnect=async()=>{closed=true;f.state.sessionId=null;};
  f.context.viewerRecoveryTransport={async reconnect(signal){
    assert(closed);
    assert(!signal.aborted);
    return next;
  }};
  f.context.login=async(credential,recovering)=>{
    assert.equal(credential,'test-only');
    assert.equal(recovering,true);
    assert.equal(await f.context.transportReady,next.state);
    restored=true;
    f.context.stopViewerTransportRecovery();
  };
  f.context.recoverViewerTransport();
  await f.callbacks[0]();
  assert(restored);
  assert.equal(f.reloads(),0);
  assert.equal(f.context.viewerRecoveryTransport,next);
});
