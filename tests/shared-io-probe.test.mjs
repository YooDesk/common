import test from 'node:test';
import assert from 'node:assert/strict';
import {installSharedIOProbe} from '../../scripts/desk_acceptance/shared_io_probe.mjs';
import {encodeFragmentV2} from '../packages/transport/media-wire-v2.js';

function fixture(){
  const previous=globalThis.window;
  globalThis.window={RTCPeerConnection:class extends EventTarget {},
    __sharedMedia:{startUTC:1000,frames:new Map(),bytes:0}};
  installSharedIOProbe();
  const peer=new window.RTCPeerConnection(),channel=new EventTarget();
  channel.protocol='raccess.media-critical.v2';
  const event=new Event('datachannel');event.channel=channel;peer.dispatchEvent(event);
  return {sample:window.__sharedMedia,restore(){if(previous===undefined)delete globalThis.window;else globalThis.window=previous;},
    send(message,created,offset=0,length=39){
      const body=new Uint8Array(39),view=new DataView(body.buffer);
      body.set([0x82,37,89,77,87,50,3]);view.setUint32(10,1);view.setBigUint64(14,BigInt(message));
      view.setBigUint64(30,BigInt(created));body[38]=42;
      const bytes=encodeFragmentV2({flow:1,epoch:1,message:BigInt(message),required:0n,flags:3,total:39,
        offset,data:body.subarray(offset,Math.min(39,offset+length))});
      channel.dispatchEvent(new MessageEvent('message',{data:bytes.buffer}));
    }};
}

test('meter excludes old traffic and reconstructs fragmented/reordered timestamps without counting envelope overhead',()=>{
  const f=fixture();try{
    f.send(1,1499);assert.equal(f.sample.bytes,0);
    for(let offset=5;offset<39;offset++)f.send(2,1500,offset,1);
    assert.equal(f.sample.bytes,0,'missing timestamp prefix must not count old data as fresh');
    for(let offset=0;offset<5;offset++)f.send(2,1500,offset,1);
    assert.equal(f.sample.bytes,39,'count only the original Backend WS bytes, excluding 40-byte fragment metadata');
    f.send(3,2000);assert.equal(f.sample.bytes,78);
  }finally{f.restore();}
});

test('meter retains at most 64 bounded message prefixes under a long stream',()=>{
  const f=fixture();try{
    for(let id=1;id<=1000;id++)f.send(id,2000);
    assert.equal(f.sample.frames.size,64);
    assert.equal(f.sample.bytes,39*1000);
    for(const entry of f.sample.frames.values()){
      assert.equal(entry.prefix.byteLength,46);assert.equal(entry.present.byteLength,46);
    }
  }finally{f.restore();}
});

test('binary probe forwards an owned cancellation signal without changing legacy arguments',async()=>{
  const f=fixture();
  try{
    let argumentsSeen;
    window.createDeskFiles=()=>({});
    window.createDeskFiles({request:(...args)=>{argumentsSeen=args;return Promise.resolve();},
      api:'/api/v2',state:{sessionId:'owned'}});
    const signal=new AbortController().signal;
    await window.__sharedBinary(new Blob(['synthetic']),7,signal);
    assert.equal(argumentsSeen[3],signal);assert.equal(argumentsSeen[4],false);assert.equal(argumentsSeen[5],7);
    await window.__sharedBinary(new Blob(['synthetic']),7);assert.equal(argumentsSeen[3],undefined);
  }finally{f.restore();}
});
