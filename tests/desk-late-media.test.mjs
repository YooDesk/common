import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source=await readFile(new URL('../packages/desk/app.js',import.meta.url),'utf8');
const start=source.indexOf('  function retireMediaStream('),end=source.indexOf('  // protobuf',start);
const generationStart=source.indexOf('  function syncMediaGeneration('),generationEnd=source.indexOf('  var retryDelay',generationStart);
assert(start>=0&&end>start);
const tick=()=>new Promise(setImmediate);

function fixture({automaticClose=true,open,prepare}={}){
  const calls=[],restarts=[],timers=new Set(),input=new AbortController();
  let clockOffset=0;
  class Stream extends EventTarget{
    readyState=1;media=false;deskFirstDecoded=true;url='wss://example.test/desk/stream';closes=0;
    close(){this.closes++;this.readyState=2;if(automaticClose)this.finish();}
    abort(){this.close();}
    finish(){this.readyState=3;this.dispatchEvent(new Event('close'));}
  }
  const original=new Stream(),events={},state={stream:original,sessionId:'original',events,inputController:input,
    mediaReopenSupported:true};
  const scope=vm.createContext({productId:'fixture-brand',state,WebSocket:{OPEN:1,CLOSED:3,mediaAvailable:false},
    AbortController,AbortSignal,performance:{now:()=>performance.now()+clockOffset},connectionWanted:true,connectionGeneration:4,mediaDisabled:false,
    mediaUpgradeAttempted:false,mediaUpgradeRetryAt:0,mediaUpgradeRetryDelay:500,
    mediaTransportGeneration:0,mediaRecoveryController:null,window:Object.assign(new EventTarget(),{'fixture-brand-desk-diagnostics':{}}),
    setTimeout(fn,ms){const id=setTimeout(fn,ms);timers.add(id);return id;},
    clearTimeout(id){timers.delete(id);clearTimeout(id);},resetDecoder(){},
    ensureGeneration(generation){if(generation!==scope.connectionGeneration)throw new DOMException('stale','AbortError');},
    restartConnection(...args){restarts.push(args);},
    requestStreamTicket:prepare || (async()=>({ticket:'fixture-ticket'})),
    async openStream(url,generation,signal,reliableOnly,preparedTicket){
      calls.push({url,generation,reliableOnly,preparedTicket});signal.throwIfAborted();
      if(open)await open(reliableOnly);
      const next=new Stream();next.media=!reliableOnly;next.mediaCarrierGeneration=scope.WebSocket.mediaGeneration||0;
      state.stream=next;
    }});
  vm.runInContext(source.slice(generationStart,generationEnd)+source.slice(start,end),scope);
  return {scope,state,original,events,input,calls,restarts,timers,advanceClock(ms){clockOffset+=ms;}};
}

test('reliable first picture stays until late media is available, then upgrades the same business',async()=>{
  const f=fixture();f.scope.maybeUpgradeMediaStream();assert.equal(f.original.closes,0);
  f.scope.WebSocket.mediaAvailable=true;f.scope.maybeUpgradeMediaStream();await tick();
  assert.equal(f.original.closes,1);assert.equal(f.calls.length,1);assert.equal(f.calls[0].reliableOnly,false);
  assert.equal(f.state.sessionId,'original');assert.equal(f.state.events,f.events);assert(!f.input.signal.aborted);
  assert.equal(f.scope.window['fixture-brand-desk-diagnostics'].mediaUpgrades,1);
  assert.equal(f.scope.window['fixture-brand-desk-diagnostics'].mediaUpgradePreservedBusiness,true);
  assert.equal(f.restarts.length,0);assert.equal(f.timers.size,0);
});

test('new physical media carriers can upgrade repeatedly without reopening the business',async()=>{
  const f=fixture();f.scope.WebSocket.mediaAvailable=true;f.scope.WebSocket.mediaGeneration=1;
  f.scope.maybeUpgradeMediaStream();await tick();assert.equal(f.calls.length,1);
  f.scope.WebSocket.mediaAvailable=false;
  f.scope.recoverMediaStream('wss://example.test/desk/stream',4,false);await tick();
  assert.equal(f.calls.length,2);assert.equal(f.state.stream.media,false);
  f.scope.maybeUpgradeMediaStream();assert.equal(f.calls.length,2);
  f.scope.WebSocket.mediaGeneration=2;f.scope.WebSocket.mediaAvailable=true;
  f.scope.maybeUpgradeMediaStream();await tick();assert.equal(f.calls.length,3);
  assert.equal(f.state.stream.media,true);assert.equal(f.state.sessionId,'original');
  f.scope.disableMediaCarrier({mediaCarrierGeneration:1});
  f.scope.maybeUpgradeMediaStream();assert.equal(f.scope.mediaDisabled,false);
  assert.equal(f.calls.length,3,'late old cleanup cannot create an extra media subscription');
});

test('a prepared replacement media carrier bypasses an unnecessary reliable reopen',async()=>{
  const f=fixture();f.original.media=true;f.original.mediaCarrierGeneration=1;f.original.finish();
  f.scope.WebSocket.mediaAvailable=true;f.scope.WebSocket.mediaGeneration=2;
  f.scope.recoverMediaStream(f.original.url,4,false);await tick();
  assert.deepEqual(f.calls.map(call=>call.reliableOnly),[false]);
  assert.equal(f.state.stream.mediaCarrierGeneration,2);assert.equal(f.restarts.length,0);
  assert.equal(f.state.sessionId,'original');assert.equal(f.timers.size,0);
});

test('media readiness notification promotes without waiting for the heartbeat',async()=>{
  const f=fixture();f.scope.WebSocket.mediaAvailable=true;f.scope.WebSocket.mediaGeneration=1;
  f.scope.window.dispatchEvent(new Event('transportmediachange'));await tick();
  assert.equal(f.calls.length,1);assert.equal(f.state.stream.media,true);
  assert.equal(f.restarts.length,0);assert.equal(f.timers.size,0);
});

test('a reliable socket must produce a picture before media readiness can retire it',async()=>{
  const f=fixture();f.original.deskFirstDecoded=false;
  f.scope.WebSocket.mediaAvailable=true;f.scope.WebSocket.mediaGeneration=1;
  f.scope.window.dispatchEvent(new Event('transportmediachange'));await tick();
  assert.equal(f.original.closes,0);assert.equal(f.calls.length,0);
  f.original.deskFirstDecoded=true;f.scope.maybeUpgradeMediaStream();await tick();
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].reliableOnly,false);
  assert.equal(f.state.sessionId,'original');assert.equal(f.restarts.length,0);
});

test('slow upgrade authorization keeps the original picture until its ticket is prepared',async()=>{
  let release;
  const f=fixture({prepare:()=>new Promise(resolve=>{release=resolve;})});
  f.scope.WebSocket.mediaAvailable=true;f.scope.WebSocket.mediaGeneration=1;
  f.scope.maybeUpgradeMediaStream();await tick();
  assert.equal(f.state.stream,f.original);assert.equal(f.original.closes,0);assert.equal(f.calls.length,0);
  release({ticket:'prepared-once'});await tick();
  assert.equal(f.original.closes,1);assert.equal(f.calls.length,1);
  assert.equal(f.state.sessionId,'original');assert.equal(f.restarts.length,0);
});

test('media loss during ticket preparation keeps the working reliable picture',async()=>{
  let release;
  const f=fixture({prepare:()=>new Promise(resolve=>{release=resolve;})});
  f.scope.WebSocket.mediaAvailable=true;f.scope.WebSocket.mediaGeneration=1;
  f.scope.maybeUpgradeMediaStream();
  f.scope.WebSocket.mediaAvailable=false;
  release({ticket:'late-ticket'});
  await tick();
  assert.equal(f.state.stream,f.original);
  assert.equal(f.original.closes,0);
  assert.equal(f.calls.length,0);
  assert.equal(f.restarts.length,0);
});

test('temporary ticket failure retains the working picture and retries the same generation after backoff',async()=>{
  let attempts=0;
  const f=fixture({prepare:async()=>{
    if(++attempts===1)throw new Error('authorization transport unavailable');
    return {ticket:'recovered-ticket'};
  }});
  f.scope.WebSocket.mediaAvailable=true;f.scope.WebSocket.mediaGeneration=1;
  f.scope.maybeUpgradeMediaStream();await tick();f.scope.maybeUpgradeMediaStream();await tick();
  assert.equal(attempts,1);assert.equal(f.original.closes,0);assert.equal(f.state.stream,f.original);
  assert.equal(f.calls.length,0);assert.equal(f.restarts.length,0);assert.equal(f.timers.size,0);
  f.advanceClock(500);
  f.scope.maybeUpgradeMediaStream();await tick();
  assert.equal(attempts,2);
  assert.equal(f.calls.length,1);
  assert.equal(f.state.stream.media,true);
  assert.equal(f.state.sessionId,'original');
});

test('media loss consumes its prepared recovery ticket once without another authorization wait',async()=>{
  const ticket={ticket:'one-use-fixture',expires_at:new Date(Date.now()+30000).toISOString()};let preparations=0;
  const f=fixture({prepare:async()=>{preparations++;return ticket;}});
  f.original.media=true;
  f.scope.primeStreamRecoveryTicket(f.original,4,f.input.signal);await tick();
  f.scope.recoverMediaStream(f.original.url,4,false);await tick();
  assert.equal(preparations,1);assert.equal(f.calls.length,1);
  assert.equal(f.calls[0].preparedTicket,ticket);assert.equal(f.calls[0].reliableOnly,true);
  assert.equal(f.scope.takeStreamRecoveryTicket(f.original,4),null);
  assert.equal(f.state.sessionId,'original');assert.equal(f.restarts.length,0);
});

test('late recovery tickets cannot cross a business connection generation',async()=>{
  let release;
  const f=fixture({prepare:()=>new Promise(resolve=>{release=resolve;})});
  f.scope.primeStreamRecoveryTicket(f.original,4,f.input.signal);
  f.scope.connectionGeneration=5;
  release({ticket:'stale-fixture',expires_at:new Date(Date.now()+30000).toISOString()});await tick();
  assert.equal(f.scope.takeStreamRecoveryTicket(f.original,5),null);
  assert.equal(f.calls.length,0);
});

test('recovery prefetch authorization rejection closes instead of retaining an unauthorized stream',async()=>{
  const f=fixture({prepare:async()=>{throw Object.assign(new Error('revoked'),{status:403});}});
  f.scope.primeStreamRecoveryTicket(f.original,4,f.input.signal);await tick();
  assert.equal(f.restarts.length,1);assert.equal(f.restarts[0][1],'media_ticket_authorization_failed');
  assert.equal(f.scope.takeStreamRecoveryTicket(f.original,4),null);assert.equal(f.calls.length,0);
});

test('old video must close before a new subscription; repeated heartbeats cannot duplicate promotion',async()=>{
  const f=fixture({automaticClose:false});f.scope.WebSocket.mediaAvailable=true;
  f.scope.maybeUpgradeMediaStream();f.scope.maybeUpgradeMediaStream();await tick();assert.equal(f.calls.length,0);
  assert.equal(f.original.closes,1);f.original.finish();await tick();
  f.scope.maybeUpgradeMediaStream();await tick();assert.equal(f.calls.length,1);assert.equal(f.timers.size,0);
});

test('a failed media promotion falls back to reliable video without replacing business or input',async()=>{
  const f=fixture({open:async reliable=>{if(!reliable)throw new Error('media failed');}});
  f.scope.WebSocket.mediaAvailable=true;f.scope.maybeUpgradeMediaStream();await tick();
  assert.deepEqual(f.calls.map(call=>call.reliableOnly),[false,true]);
  assert.equal(f.state.sessionId,'original');assert(!f.input.signal.aborted);assert.equal(f.restarts.length,0);
  assert.equal(f.scope.mediaDisabled,true);assert.equal(f.timers.size,0);
});

test('stopping while retiring the old stream cannot open a replacement for the stale generation',async()=>{
  const f=fixture({automaticClose:false});f.scope.WebSocket.mediaAvailable=true;f.scope.maybeUpgradeMediaStream();
  f.scope.connectionWanted=false;f.scope.connectionGeneration++;
  f.scope.mediaRecoveryController.abort();await tick();f.original.finish();await tick();
  assert.equal(f.calls.length,0);assert.equal(f.restarts.length,0);assert.equal(f.timers.size,0);
});

test('explicit media failure and unavailable or stopped transports do not trigger promotion',()=>{
  for(const field of ['mediaDisabled','connectionWanted']){
    const f=fixture();f.scope.WebSocket.mediaAvailable=true;f.scope[field]=field==='mediaDisabled';
    f.scope.maybeUpgradeMediaStream();assert.equal(f.original.closes,0);assert.equal(f.calls.length,0);
  }
});

test('authorization denial is not retried as a reliable video subscription',async()=>{
  const f=fixture({open:async()=>{throw Object.assign(new Error('denied'),{status:403});}});
  f.scope.WebSocket.mediaAvailable=true;f.scope.maybeUpgradeMediaStream();await tick();
  assert.equal(f.calls.length,1);assert.equal(f.restarts.length,1);assert.equal(f.timers.size,0);
});

test('older transport sockets keep their reliable stream rather than attempting an unsafe replacement',()=>{
  const f=fixture();f.scope.WebSocket.mediaAvailable=true;f.original.abort=undefined;
  f.scope.maybeUpgradeMediaStream();assert.equal(f.original.closes,0);assert.equal(f.calls.length,0);
});

test('a server without explicit stream re-subscription support keeps its reliable video',()=>{
  const f=fixture();f.scope.WebSocket.mediaAvailable=true;delete f.state.mediaReopenSupported;
  f.scope.maybeUpgradeMediaStream();assert.equal(f.original.closes,0);assert.equal(f.calls.length,0);
});
