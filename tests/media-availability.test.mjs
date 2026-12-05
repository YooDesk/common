import test from 'node:test';
import assert from 'node:assert/strict';
import {connectPreferred} from '../packages/transport/preferred.js';
import {installShim} from '../packages/transport/shim.js';

test('RDP decoder GETs use the page asset route; business and modified requests stay scoped',async()=>{
  const origin='https://device.example',pathPrefix='/desk/webclient/';
  const asset=new URL(`${pathPrefix}assets/ironrdp/ironrdp_bg.wasm.gz`,origin);
  const global={location:new URL(`${pathPrefix}rdp/`,origin),WebSocket:class {},URL,fetch:async()=>'page'};
  const link={path:'websocket',http:{context:{origin,pathPrefix,capability:'webservice'},request:async()=>'tunnel'}};
  const remove=installShim(link,{global});
  try {
    assert.equal(await global.fetch(asset),'page');
    link.path='stun';assert.equal(await global.fetch(asset),'tunnel');
    link.path='turn';assert.equal(await global.fetch(asset),'page');
    assert.equal(await global.fetch(asset.href+'?other'),'tunnel');
    assert.equal(await global.fetch(asset,{method:'POST'}),'tunnel');
    assert.equal(await global.fetch(`${pathPrefix}rdp/api/v2/sessions/`),'tunnel');
    global.location=new URL(`${pathPrefix}ssh/`,origin);assert.equal(await global.fetch(asset),'tunnel');
  } finally {remove();}
});

test('shim forwards media readiness and unsubscribes when removed',()=>{
  let notify,removed=0,events=0;
  const global=Object.assign(new EventTarget(),{WebSocket:class {},fetch(){},Event});
  global.addEventListener('transportmediachange',()=>events++);
  const link={http:{context:{origin:'https://device.example',pathPrefix:'/desk/'}},
    onMediaChange(listener){notify=listener;return ()=>{removed++;notify=null;};}};
  const remove=installShim(link,{global});notify();assert.equal(events,1);
  remove();assert.equal(removed,1);assert.equal(notify,null);
});

test('late Native media capability remains live through transport selection and the iframe shim',async()=>{
  let available=false;
  const context={origin:'https://device.example',pathPrefix:'/desk/webclient/',sessionID:'session',capability:'desk',targetID:'local',generation:'1'};
  const link=await connectPreferred({context,policy:{allowTURN:false,allowWSS:false},
    prepare:async()=>({context,configuration:{iceTransportPolicy:'all',iceServers:[]}}),
    dial:async()=>({http:{context},get mediaAvailable(){return available;},selectedPair:async()=>({local:'host',remote:'host'}),close(){}})});
  const global={WebSocket:class {},fetch(){}};
  const original=global.WebSocket,remove=installShim(link,{global});
  try {
    assert.equal(global.WebSocket.mediaAvailable,false);
    available=true;assert.equal(global.WebSocket.mediaAvailable,true);
    available=false;assert.equal(global.WebSocket.mediaAvailable,false);
  } finally {remove();await link.close();}
  assert.equal(global.WebSocket,original);
});
