import { productID as defaultProductID } from './product-id.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {resourceURL, relayDecoder, installResourceBridge, prepareResourceBridge} from '../packages/transport/resource-bridge.js';

const origin = 'https://gateway.example';
const prefix = `/${defaultProductID}/webclient/`;

test('worker registration is reused only within the same product scope', async () => {
  const registrations = [];
  const serviceWorker = {register: async (url, options) => { registrations.push([url, options.scope]); return {}; }};
  const context = {navigator: {serviceWorker}};
  context.parent = context;
  const first = prepareResourceBridge('first-brand', context);
  assert.equal(prepareResourceBridge('first-brand', context), first);
  const second = prepareResourceBridge('second-brand', context);
  assert.notEqual(first, second);
  await Promise.all([first, second]);
  assert.deepEqual(registrations, [
    ['/first-brand/webclient/transport-worker.js', '/first-brand/webclient/'],
    ['/second-brand/webclient/transport-worker.js', '/second-brand/webclient/'],
  ]);
});

test('resource forwarding excludes business APIs, foreign origins and owner routing metadata', () => {
  const url = resourceURL(`${origin}${prefix}rdp/?viewer=1&target=local&asset_owner=metadata`, origin, prefix);
  assert.equal(url.searchParams.get('target'), 'local');
  assert.equal(url.searchParams.has('asset_owner'), false);
  for (const value of [`https://other.example/${defaultProductID}/webclient/assets/app.css`,
    `${prefix}rdp/api/v2/sessions/`, `${prefix}rdp/`, `${prefix}assets/../ssh/api/v2/sessions/`])
    assert.throws(() => resourceURL(value, origin, prefix));
});

test('only relay decoder binaries retain the existing native static path', () => {
  const wasm = new URL(`${prefix}assets/ironrdp/ironrdp_bg.wasm.gz`, origin);
  assert.equal(relayDecoder(wasm, 'stun', prefix), false);
  assert.equal(relayDecoder(wasm, 'turn', prefix), true);
  assert.equal(relayDecoder(new URL(`${prefix}assets/rdp.js`, origin), 'turn', prefix), false);
  assert.equal(relayDecoder(new URL(wasm.href+'?unexpected=1'), 'turn', prefix), false);
});

test('relay viewers do not move static assets into the metered business carrier', async () => {
  for (const path of ['turn','websocket']) {
    await installResourceBridge({state:{path}}, {});
  }
});

const workerSource = await readFile(new URL('../packages/transport/resource-worker.js', import.meta.url), 'utf8');
function harness() {
  const listeners = new Map(), clients = new Map(), requests = [], ports = new Map();
  const context = vm.createContext({URL, Response, setTimeout, clearTimeout, Map, Set, Number,
    fetch: async request => { requests.push(request.url); return new Response('native'); },
    self: {
      registration: {scope: origin + prefix},
      clients: {
        get: async id => clients.get(id),
        matchAll: async () => [...clients.values()],
        claim: async () => {},
      },
      skipWaiting: async () => {},
      addEventListener: (type, callback) => listeners.set(type, callback),
    },
  });
  vm.runInContext(workerSource, context);
  async function bind(owner, clientId, result) {
    clients.set(clientId, {id:clientId,frameType:'top-level',url:origin+prefix+'rdp/'});
    const port = {
      close() {},
      postMessage(message) { ports.set(clientId, message.url); queueMicrotask(() => this.onmessage({data:{id:message.id,...result}})); },
    };
    let pending;
    listeners.get('message')({data:{type:'viewer.resource.bind',owner},source:{id:clientId},ports:[port],waitUntil(value){pending=value;}});
    await pending;
  }
  async function fetchResource(owner, clientId, path = 'assets/app.css') {
    clients.set(clientId, {id:clientId,frameType:'nested',url:origin+prefix+'rdp/?viewer=1&asset_owner='+owner});
    let pending;
    listeners.get('fetch')({request:{url:origin+prefix+path,method:'GET',mode:'same-origin',headers:new Headers()},clientId,respondWith(value){pending=value;}});
    return pending;
  }
  return {bind,fetchResource,requests,ports,listeners,clients};
}

test('two embedded viewers route resource reads to their own live device connection', async () => {
  const fixture = harness();
  const first = '11111111-1111-4111-8111-111111111111';
  const second = '22222222-2222-4222-8222-222222222222';
  await fixture.bind(first,'parent-a',{status:200,headers:[],body:new TextEncoder().encode('device-a')});
  await fixture.bind(second,'parent-b',{status:200,headers:[],body:new TextEncoder().encode('device-b')});
  assert.equal(await (await fixture.fetchResource(first,'frame-a')).text(),'device-a');
  assert.equal(await (await fixture.fetchResource(second,'frame-b')).text(),'device-b');
  assert.equal(fixture.requests.length,0);
  assert.equal(fixture.ports.size,2);
});

test('an owner connection failure never falls back to the gateway resource path', async () => {
  const fixture = harness();
  const owner = '11111111-1111-4111-8111-111111111111';
  await fixture.bind(owner,'parent',{error:'closed'});
  assert.equal((await fixture.fetchResource(owner,'frame')).status,502);
  assert.equal(fixture.requests.length,0);
});

test('closed owner windows and malformed routing selectors fail without a gateway request', async () => {
  const fixture = harness();
  const owner = '11111111-1111-4111-8111-111111111111';
  await fixture.bind(owner,'parent',{status:200,headers:[],body:new Uint8Array()});
  fixture.clients.delete('parent');
  assert.equal((await fixture.fetchResource(owner,'frame')).status,502);
  assert.equal((await fixture.fetchResource('invalid','frame')).status,502);
  assert.equal((await fixture.fetchResource('','frame')).status,502);
  assert.equal(fixture.requests.length,0);
});

test('native fallback is rejected for ordinary scripts even if requested by the owner', async () => {
  const fixture = harness();
  const owner = '11111111-1111-4111-8111-111111111111';
  await fixture.bind(owner,'parent',{native:true});
  assert.equal((await fixture.fetchResource(owner,'frame')).status,502);
  assert.equal(fixture.requests.length,0);
  assert.equal(await (await fixture.fetchResource(owner,'frame','assets/ironrdp/ironrdp_bg.wasm.gz')).text(),'native');
  assert.equal(fixture.requests.length,1);
});

test('worker restart recovery wakes all concurrent resource reads with one discovery', async () => {
  const fixture = harness();
  const owner = '11111111-1111-4111-8111-111111111111';
  await fixture.bind(owner,'parent',{status:200,headers:[],body:new TextEncoder().encode('restored')});
  let closing;
  fixture.listeners.get('message')({data:{type:'viewer.resource.close',owner},source:{id:'parent'},ports:[],waitUntil(value){closing=value;}});
  await closing;
  let discoveries=0;
  fixture.clients.get('parent').postMessage=()=>{
    discoveries++;
    void fixture.bind(owner,'parent',{status:200,headers:[],body:new TextEncoder().encode('restored')});
  };
  const responses=await Promise.all([fixture.fetchResource(owner,'frame-a'),fixture.fetchResource(owner,'frame-b')]);
  assert.deepEqual(await Promise.all(responses.map(response=>response.text())),['restored','restored']);
  assert.equal(discoveries,1);
  assert.equal(fixture.requests.length,0);
});
