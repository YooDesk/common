import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';

const source=await readFile(new URL('../packages/desk/app.js',import.meta.url),'utf8');
const start=source.indexOf('  function ensureDecoder('),end=source.indexOf('  function handleFrame(',start);
assert(start>=0&&end>start);
function fixture(){
  const probes=[],decoders=[],messages=[];let refreshes=0;
  const state={decoderGeneration:0,stream:{readyState:1,send(){}},submitted:new Map(),stats:{frames:0}};
  class Decoder {
    static isConfigSupported(){return new Promise((resolve,reject)=>probes.push({resolve,reject}));}
    constructor(callbacks){this.callbacks=callbacks;decoders.push(this);}
    configure(config){this.config=config;}
  }
  const window={VideoDecoder:Decoder};
  const scope=vm.createContext({productId:'fixture-brand',state,window,canvas:{},captureAllowed:true,fitStage(){},
    ctx:{drawImage(){}},performance,recordVideoOutput(){},traceMediaRecovery(){},focusDeskKeyboard(){},el:()=>({}),
    resetDecoder(){state.decoderGeneration++;state.decoder=null;},
    videoConfig:(frame,format)=>frame.length ? {codec:format==='hevc'?'hev1.1.6.L120.B0':'avc1.640028'} : null,
    say:message=>messages.push(message),refreshVideo:()=>refreshes++,WebSocket:{OPEN:1},AbortSignal,api:'/desk',
    request:async(...args)=>{scope.requests.push(args);},});
  scope.requests=[];
  vm.runInContext(source.slice(start,end),scope);
  return {state,window,probes,decoders,messages,scope,get refreshes(){return refreshes;},
    open:()=>scope.ensureDecoder(1920,1080,new Uint8Array([1]))};
}
test('AV1 color metadata configures the decoder and fences changes with unchanged codec/geometry',()=>{
  const f=fixture();let matrix='bt709';
  f.scope.videoConfig=()=>({codec:'av01.0.08M.08',colorSpace:{matrix,fullRange:false}});
  const first=f.scope.ensureDecoder(1920,1080,new Uint8Array([1]),'av1');
  assert.equal(first.config.colorSpace.matrix,'bt709');
  assert.equal(f.scope.ensureDecoder(1920,1080,new Uint8Array([1]),'av1'),first);
  matrix='smpte170m';
  const next=f.scope.ensureDecoder(1920,1080,new Uint8Array([1]),'av1');
  assert.notEqual(next,first);assert.equal(next.config.colorSpace.matrix,'smpte170m');
});
const settle=()=>new Promise(resolve=>setImmediate(resolve));

test('a decoder generation invalidated by an ordered reset fence cannot draw/count/ACK late output',()=>{
  const f=fixture(),sent=[];let closed=0;
  f.state.stream.send=text=>sent.push(JSON.parse(text));
  f.open();const old=f.decoders[0];
  f.state.decoderGeneration++;
  old.callbacks.output({timestamp:1000,close(){closed++;}});
  assert.equal(closed,1);assert.deepEqual(sent,[]);
  assert.equal(f.window['fixture-brand-desk-diagnostics'].decodedFrames,undefined);
  assert.equal(f.state.stats.frames,0);
});

test('consecutive failures without output reduce the advertised set once',async()=>{
  const f=fixture();f.state.sessionId='same-session';f.state.codecReductionSupported=true;f.state.decoderFormats=['hevc','h264'];
  f.scope.ensureDecoder(1920,1080,new Uint8Array([1]),'hevc');
  f.decoders[0].callbacks.error(new Error('default failed'));
  f.state.decoder=null;f.scope.ensureDecoder(1920,1080,new Uint8Array([1]),'hevc');
  f.decoders[1].callbacks.error(new Error('software failed'));
  await settle();
  assert.equal(f.scope.requests.length,1);
  assert.equal(f.scope.requests[0][1],'/desk/sessions/same-session/endpoint/');
  assert.deepEqual(Array.from(f.scope.requests[0][2].video_codecs),['h264']);
  assert.deepEqual(Array.from(f.state.decoderFormats),['h264']);
  assert.equal(f.state.failedDecoderFormats.hevc,true);
  assert.equal(f.state.sessionId,'same-session');
});

test('actual decoder output clears the consecutive failure count',async()=>{
  const f=fixture();f.state.sessionId='session';f.state.codecReductionSupported=true;f.state.decoderFormats=['hevc','h264'];
  f.scope.ensureDecoder(1920,1080,new Uint8Array([1]),'hevc');
  f.decoders[0].callbacks.error(new Error('first failure'));
  f.state.decoder=null;f.scope.ensureDecoder(1920,1080,new Uint8Array([1]),'hevc');
  f.decoders[1].callbacks.output({timestamp:1000,close(){}});
  f.decoders[1].callbacks.error(new Error('later unrelated failure'));
  await settle();assert.equal(f.scope.requests.length,0);
  assert.equal(f.state.decoderFailureBursts.hevc,1);
});

test('a late capability-update response cannot modify a replacement session',async()=>{
  const f=fixture();let finish;
  f.scope.request=()=>new Promise(resolve=>{finish=resolve;});
  f.state.sessionId='old';f.state.codecReductionSupported=true;f.state.decoderFormats=['hevc','h264'];
  f.scope.ensureDecoder(1920,1080,new Uint8Array([1]),'hevc');
  f.decoders[0].callbacks.error(new Error('default failure'));
  f.state.decoder=null;f.scope.ensureDecoder(1920,1080,new Uint8Array([1]),'hevc');
  f.decoders[1].callbacks.error(new Error('software failure'));
  f.state.sessionId='replacement';f.state.decoderFormats=['av1','h264'];
  const refreshes=f.refreshes;finish();await settle();
  assert.deepEqual(Array.from(f.state.decoderFormats),['av1','h264']);
  assert.equal(f.refreshes,refreshes);
});

test('decoder reuse requires the same format and configuration',()=>{
  const f=fixture(), first=f.open();
  assert.equal(f.scope.ensureDecoder(1920,1080,new Uint8Array(), 'h264'),first);
  assert.equal(f.scope.ensureDecoder(1920,1080,new Uint8Array(), 'hevc'),null);
  assert.equal(f.state.decoder,first);
  assert.equal(f.scope.ensureDecoder(1280,720,new Uint8Array(),'h264'),null);
  assert.equal(f.state.decoder,first);
  const next=f.scope.ensureDecoder(1920,1080,new Uint8Array([1]),'hevc');
  assert.notEqual(next,first);
  assert.equal(f.state.decoderFormat,'hevc');
});

for(const change of ['generation','stream'])test(`old decoder callbacks cannot change a replacement ${change}`,async()=>{
  const f=fixture();f.open();
  if(change==='generation'){f.state.decoderGeneration++;f.state.decoder=null;f.open();}
  else f.state.stream={readyState:1};
  f.probes[0].resolve({supported:false});
  f.decoders[0].callbacks.error(new Error('retired decoder'));
  await settle();
  assert.equal(f.window['fixture-brand-desk-diagnostics'].codecSupported,null);
  assert.equal(f.window['fixture-brand-desk-diagnostics'].decodeErrors,undefined);
  assert.equal(f.state.softwareDecoderCodecs,undefined);
  assert.deepEqual(f.messages,[]);assert.equal(f.refreshes,0);
});

test('current decoder reports support and real failures still request recovery',async()=>{
  const f=fixture();f.open();f.probes[0].resolve({supported:true});await settle();
  assert.equal(f.window['fixture-brand-desk-diagnostics'].codecSupported,true);
  f.decoders[0].callbacks.error(new Error('current decoder'));
  assert.equal(f.window['fixture-brand-desk-diagnostics'].decodeErrors,1);assert.equal(f.refreshes,1);
  f.state.decoder=null;f.open();
  assert.equal(f.decoders[1].config.hardwareAcceleration,'prefer-software');
  f.decoders[1].callbacks.error(new Error('software failure'));
  f.state.decoder=null;f.open();
  assert.equal(f.decoders[2].config.hardwareAcceleration,'prefer-software');
  f.scope.ensureDecoder(1920,1080,new Uint8Array([1]),'hevc');
  assert.equal(f.decoders[3].config.hardwareAcceleration,undefined);
});

test('support-query rejection is observed without claiming decoder failure',async()=>{
  const f=fixture();f.open();f.probes[0].reject(new Error('query failed'));await settle();
  assert.equal(f.window['fixture-brand-desk-diagnostics'].codecSupportCheckFailed,true);
  assert.equal(f.window['fixture-brand-desk-diagnostics'].codecSupported,null);
  assert.equal(f.window['fixture-brand-desk-diagnostics'].decodeErrors,undefined);assert.equal(f.refreshes,0);
  f.state.decoder=null;f.open();
  f.state.decoderGeneration++;f.probes[1].reject(new Error('old query'));await settle();
  assert.equal(f.window['fixture-brand-desk-diagnostics'].codecSupportCheckFailed,false);
});
