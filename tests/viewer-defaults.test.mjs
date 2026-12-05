import { productID as defaultProductID } from './product-id.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {viewerDefaults} from '../packages/transport/viewer-defaults.js';
test('public RDP selects one policy-approved path before Windows authentication',()=>{
  const defaults=query=>viewerDefaults(defaultProductID,query,`/${defaultProductID}/webclient/rdp/`);
  assert.equal(defaults('').requestedPath,undefined);
  assert.equal(defaults('').carrierLanes,false);
  for(const path of ['stun','turn','websocket','resume'])assert.equal(defaults(`?transport=${path}`).requestedPath,path);
  assert.equal(viewerDefaults(defaultProductID,'',`/${defaultProductID}/webclient/ssh/`).requestedPath,'resume');
});
test('Desk defaults to v2 expiry profile', () => {
  for (const productID of [defaultProductID, 'custom-host', 'ssh', 'desk']) {
    const pathname = `/${productID}/webclient/desk/`;
    assert.deepEqual(viewerDefaults(productID, '', pathname), {carrierLanes:true, mediaRecoveryProfile:'dependency2-expiry2000', requestedPath:undefined});
    assert.equal(viewerDefaults(productID,'?transport=turn',pathname).requestedPath, 'turn');
  }
});
test('historical and WSS selections remain available; other products keep their defaults', () => {
  for (const query of ['?carrier_lanes=0','?transport=wss','?transport=resume']) {
    assert.equal(viewerDefaults(defaultProductID,query,`/${defaultProductID}/webclient/desk/`).carrierLanes, false);
    assert.equal(viewerDefaults(defaultProductID,query,`/${defaultProductID}/webclient/desk/`).mediaRecoveryProfile, 'legacy200');
  }
  for (const productID of [defaultProductID,'desk']) for (const business of ['ssh','vnc','rdp','webservice'])
    assert.equal(viewerDefaults(productID,'',`/${productID}/webclient/${business}/`).carrierLanes,false);
});

test('only the current branded Desk entry selects lanes by default', () => {
  for (const pathname of ['', '/other/webclient/desk/', `/${defaultProductID}/webclient/assets/desk/`, `/${defaultProductID}/webclient/desk/extra`])
    assert.equal(viewerDefaults(defaultProductID,'',pathname).carrierLanes,false);
  assert.equal(viewerDefaults(defaultProductID,'?carrier_lanes=1',`/${defaultProductID}/webclient/desk/`).carrierLanes,true);
});
