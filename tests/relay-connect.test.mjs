import { productID as defaultProductID } from './product-id.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { connectRelay } from '../packages/transport/relay.js';

const context = {
  sessionID: 'test',
  capability: 'desk',
  targetID: 'test',
  generation: '1',
  origin: 'https://example.com',
  pathPrefix: `/${defaultProductID}/webclient/test/`,
};

function fixture(t, extra = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sockets = [];
  class Socket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = 0;
    sent = [];
    closes = 0;
    constructor() {
      super();
      sockets.push(this);
    }
    send(data) {
      this.sent.push(data);
    }
    close() {
      this.closes++;
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    }
    open() {
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    }
  }
  const original = globalThis.WebSocket;
  globalThis.WebSocket = Socket;
  t.after(() => {
    globalThis.WebSocket = original;
  });
  return {
    sockets,
    start: () =>
      connectRelay({
        url: '/relay',
        context,
        deviceBind: { device: 'test' },
        acceptCarrier: async () => {},
        ...extra,
      }),
  };
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

test('stalled unopened attempt redials and ignores all late events without sending credentials', async (t) => {
  const { sockets, start } = fixture(t);
  const result = start();
  t.mock.timers.tick(5000);
  assert.equal(sockets.length, 2);
  assert.equal(sockets[0].closes, 1);
  sockets[0].open();
  sockets[0].dispatchEvent(new Event('error'));
  sockets[0].dispatchEvent(new Event('close'));
  assert.equal(sockets[0].sent.length, 0);
  sockets[1].open();
  const connection = await result;
  assert.equal(sockets[1].sent.length, 1);
  t.mock.timers.tick(15000);
  assert.equal(sockets.length, 2);
  connection.close();
});

test('all unopened attempts fail at original 15 second deadline with at most three dials', async (t) => {
  const { sockets, start } = fixture(t);
  const result = assert.rejects(start(), /deadline/);
  t.mock.timers.tick(5000);
  t.mock.timers.tick(5000);
  assert.equal(sockets.length, 3);
  t.mock.timers.tick(4999);
  assert.equal(sockets[2].closes, 0);
  t.mock.timers.tick(1);
  await result;
  assert.equal(sockets[2].closes, 1);
  assert.ok(sockets.every((s) => s.sent.length === 0));
  t.mock.timers.tick(15000);
  assert.equal(sockets.length, 3);
});

test('abort retires active dial and prevents redials or late authentication', async (t) => {
  const controller = new AbortController();
  const { sockets, start } = fixture(t, { signal: controller.signal });
  const result = assert.rejects(start(), /cancelled/);
  t.mock.timers.tick(5000);
  controller.abort(new Error('cancelled'));
  sockets[1].open();
  t.mock.timers.tick(20000);
  await result;
  assert.equal(sockets.length, 2);
  assert.ok(sockets.every((s) => s.sent.length === 0));
});

test('opened carrier awaiting binding is not redialed and retains the total deadline', async (t) => {
  const { sockets, start } = fixture(t, { acceptCarrier: () => new Promise(() => {}) });
  const result = assert.rejects(start(), /deadline/);
  sockets[0].open();
  await flush();
  t.mock.timers.tick(5000);
  t.mock.timers.tick(5000);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].sent.length, 1);
  t.mock.timers.tick(5000);
  await result;
});

for (const event of ['error', 'close'])
  test(`${event} fails immediately without redial`, async (t) => {
    const { sockets, start } = fixture(t);
    const result = assert.rejects(start(), /connection/);
    sockets[0].dispatchEvent(new Event(event));
    await result;
    t.mock.timers.tick(20000);
    assert.equal(sockets.length, 1);
  });

test('constructor failure is not retried', async (t) => {
  fixture(t);
  let attempts = 0;
  globalThis.WebSocket = function () {
    attempts++;
    throw new Error('constructor rejected');
  };
  await assert.rejects(connectRelay({ url: '/relay', context }), /constructor rejected/);
  t.mock.timers.tick(20000);
  assert.equal(attempts, 1);
});

test('binding rejection is not retried or authenticated again', async (t) => {
  const { sockets, start } = fixture(t, {
    acceptCarrier: async () => {
      throw new Error('binding rejected');
    },
  });
  const result = assert.rejects(start(), /binding rejected/);
  sockets[0].open();
  await result;
  t.mock.timers.tick(20000);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].sent.length, 1);
});
