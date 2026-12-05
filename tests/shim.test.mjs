import { productID as defaultProductID } from './product-id.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installShim } from '../packages/transport/shim.js';

test('shim routes only the selected device and restores native APIs', async () => {
  const calls = [];
  class NativeSocket {
    static OPEN = 1;
    constructor(url) {
      this.url = url;
      calls.push('native socket');
    }
  }
  const nativeFetch = async () => {
    calls.push('native fetch');
    return new Response('native');
  };
  const global = { fetch: nativeFetch, WebSocket: NativeSocket };
  const link = {
    http: {
      context: { origin: 'https://device.example', pathPrefix: `/${defaultProductID}/webclient/http/` },
      request: async () => {
        calls.push('SDK fetch');
        return new Response('SDK');
      },
    },
    openSocket: () => {
      calls.push('SDK socket');
      return {};
    },
  };
  const remove = installShim(link, { global });
  assert.equal(await (await global.fetch(`/${defaultProductID}/webclient/http/file`)).text(), 'SDK');
  assert.equal(await (await global.fetch('https://other.example/file')).text(), 'native');
  new global.WebSocket(`wss://device.example/${defaultProductID}/webclient/http/ws`);
  new global.WebSocket('wss://other.example/ws');
  assert.equal(global.WebSocket.OPEN, 1);
  assert.throws(() => installShim(link, { global }), /already installed/);
  remove();
  assert.equal(global.fetch, nativeFetch);
  assert.equal(global.WebSocket, NativeSocket);
  assert.deepEqual(calls, ['SDK fetch', 'native fetch', 'SDK socket', 'native socket']);
});

test('SDK failures propagate without resending matched requests through native APIs', async () => {
  let nativeCalls = 0;
  const global = {
    fetch: () => {
      nativeCalls++;
    },
    WebSocket: class {},
  };
  const failure = new Error('transport failed');
  const link = {
    http: {
      context: { origin: 'https://device.example', pathPrefix: `/${defaultProductID}/webclient/http/` },
      request: async () => {
        throw failure;
      },
    },
  };
  const remove = installShim(link, { global });
  await assert.rejects(
    global.fetch(`/${defaultProductID}/webclient/http/upload`, { method: 'POST', body: 'one write' }),
    (error) => error === failure,
  );
  assert.equal(nativeCalls, 0);
  remove();
});
