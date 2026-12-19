import { productID as defaultProductID } from './product-id.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {deskPolicy, rememberViewerDevice} from '../packages/transport/viewer-entry.js';

test('desktop capture follows only the authorized target', () => {
  const watermark = {actor: 'Operator', device: 'Desk', device_ip: '', viewer_ip: ''};
  const policy = target_id => deskPolicy({capability: 'webservice', target_id}, watermark);
  assert.throws(() => deskPolicy({capability: 'webservice', target_id: 'intranet-desk'}));
  assert.equal(policy('local'), null);
  assert.equal(policy('intranet-desk').capture, false);
  assert.equal(policy('intranet-desk-capture').capture, true);
  assert.throws(() => policy('intranet-desk?capture=true'));
});

function page(path) {
  const calls = [];
  const location = new URL(path, 'https://gateway.example');
  const state = {bookmark: 'existing'};
  const context = {location, history: {state, replaceState(...args) { calls.push(args); }}};
  context.parent = context;
  return {context, calls, state};
}

test('each top-level viewer keeps the authorized device for a fresh reload', () => {
  for (const protocol of ['desk', 'vnc', 'ssh', 'rdp']) {
    const {context, calls, state} = page(`/${defaultProductID}/webclient/${protocol}/?viewer=1&transport=stun&target=local-${protocol}#position`);
    rememberViewerDevice(defaultProductID, '648503340', context);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], state);
    const next = new URL(calls[0][2], context.location);
    assert.equal(next.href, `https://gateway.example/${defaultProductID}/webclient/648503340/${protocol}/`);
  }
});

test('opening a clean bookmark does not trigger a second navigation', () => {
  for (const protocol of ['desk', 'vnc', 'ssh', 'rdp']) {
    const {context, calls} = page(`/${defaultProductID}/webclient/648503340/${protocol}/`);
    rememberViewerDevice(defaultProductID, '648503340', context);
    assert.equal(calls.length, 0);
  }
});

test('invalid codes never expose an internal device selector', () => {
  for (const code of [undefined, 'internal-device-id', '012345678', '1234567890', 123456789, '123456789/ssh']) {
    const {context, calls} = page(`/${defaultProductID}/webclient/desk/?gateway=1&viewer=1`);
    rememberViewerDevice(defaultProductID, code, context);
    assert.equal(calls.length, 0);
  }
});

test('child frames and unrelated pages do not rewrite navigation', () => {
  for (const path of [`/${defaultProductID}/webclient/`, '/other/webclient/vnc/', `/${defaultProductID}/webclient/assets/vnc/`]) {
    const {context, calls} = page(path);
    rememberViewerDevice(defaultProductID, '648503340', context);
    assert.equal(calls.length, 0);
  }
  const {context, calls} = page(`/${defaultProductID}/webclient/vnc/`);
  context.parent = {};
  rememberViewerDevice(defaultProductID, '648503340', context);
  assert.equal(calls.length, 0);
});
