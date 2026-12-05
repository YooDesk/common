import { productID as defaultProductID } from './product-id.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectPreferred } from '../packages/transport/preferred.js';
import { ConnectivityError } from '../packages/transport/rtc.js';

const context = {
  origin: 'https://device.example',
  pathPrefix: `/${defaultProductID}/webclient/http/`,
  sessionID: 'session',
  generation: '1',
  capability: 'http',
  targetID: 'backend',
};

test('unavailable STUN and TURN preparation quietly advance to WSS', async () => {
  const result = await connectPreferred({
    context,
    timeoutMs: 500,
    policy: { allowTURN: true, allowWSS: true },
    async prepare(path) {
      if (path !== 'websocket') throw new ConnectivityError('path unavailable');
      return { context };
    },
    async dial() {
      return { close() {}, selectedPair: async () => ({ local: 'websocket' }) };
    },
  });
  assert.equal(result.path, 'websocket');
  assert.deepEqual(result.attempts.map(({ outcome }) => outcome), [
    'unavailable', 'unavailable', 'connected',
  ]);
  await result.close();
});

test('failed RTC stages consume one budget and leave time for the relay', async () => {
  const attempts = [];
  const budgets = [];
  let version = 0;
  const result = await connectPreferred({
    context,
    timeoutMs: 300,
    policy: { allowTURN: true, allowWSS: true },
    async prepare(path, stage) {
      attempts.push(path);
      budgets.push(stage.remaining());
      return {
        context: { ...context, generation: String(++version) },
        configuration: { iceTransportPolicy: path === 'turn' ? 'relay' : 'all' },
      };
    },
    async dial(path, { signal }) {
      if (path === 'websocket') {
        return { close() {}, selectedPair: async () => ({ local: 'websocket' }) };
      }
      await new Promise((resolve, reject) => {
        const keepAlive = setTimeout(resolve, 400);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(keepAlive);
            reject(signal.reason);
          },
          { once: true },
        );
      });
      assert.fail('RTC attempt received its own full timeout');
    },
  });
  assert.deepEqual(attempts, ['stun', 'turn', 'websocket']);
  assert.ok(
    budgets.every((n) => n > 0 && n <= 105),
    budgets.join(','),
  );
  assert.equal(result.path, 'websocket');
  await result.close();
});

test('failed cleanup retains the dial error and prevents another transport attempt', async () => {
  const primary = new ConnectivityError('initial RTC failure');
  const cleanup = new Error('release unavailable');
  const paths = [];
  await assert.rejects(
    connectPreferred({
      context,
      policy: { allowTURN: true, allowWSS: true },
      async prepare(path) {
        paths.push(path);
        return {
          context: { ...context, generation: '2' },
          configuration: { iceTransportPolicy: 'all', iceServers: [] },
          async dispose() {
            throw cleanup;
          },
        };
      },
      async dial() {
        throw primary;
      },
    }),
    (error) => {
      assert.equal(error.cause, primary);
      assert.deepEqual(error.errors, [primary, cleanup]);
      return true;
    },
  );
  assert.deepEqual(paths, ['stun']);
});

test('explicit transport obeys policy and never silently switches after connectivity failure', async () => {
  for (const requestedPath of ['stun', 'turn', 'websocket']) {
    const calls = [];
    const disposed = [];
    await assert.rejects(
      connectPreferred({
        context,
        requestedPath,
        policy: { allowTURN: true, allowWSS: true },
        async prepare(path) {
          calls.push(path);
          return {
            context,
            configuration: {
              iceTransportPolicy: path === 'turn' ? 'relay' : 'all',
              iceServers: [],
            },
            dispose: (options) => disposed.push(options.retrying),
          };
        },
        async dial() {
          throw new ConnectivityError('unreachable');
        },
      }),
      AggregateError,
    );
    assert.deepEqual(calls, [requestedPath]);
    assert.deepEqual(disposed, [false]);
  }
  for (const requestedPath of ['turn', 'websocket', 'invalid']) {
    await assert.rejects(
      connectPreferred({
        context,
        requestedPath,
        policy: { allowTURN: false, allowWSS: false },
        prepare() {
          assert.fail('forbidden transport reached authority');
        },
      }),
      /policy/,
    );
  }
});

test('approved stages advance generation and release failed resources before proceeding', async () => {
  const events = [];
  const retrying = [];
  let next = 0;
  const result = await connectPreferred({
    context,
    policy: { allowTURN: true, allowWSS: true },
    async prepare(path) {
      events.push('prepare ' + path);
      return {
        context: { ...context, generation: String(++next) },
        configuration: { iceTransportPolicy: path === 'turn' ? 'relay' : 'all', iceServers: [] },
        dispose(options) {
          retrying.push(options.retrying);
          events.push('dispose ' + path);
        },
      };
    },
    async dial(path) {
      events.push('dial ' + path);
      if (path !== 'websocket') throw new ConnectivityError('ICE unreachable');
      return {
        selectedPair: async () => ({ local: 'websocket', remote: 'websocket' }),
        close() {
          events.push('close websocket');
        },
      };
    },
  });
  assert.equal(result.path, 'websocket');
  assert.deepEqual(events, [
    'prepare stun',
    'dial stun',
    'dispose stun',
    'prepare turn',
    'dial turn',
    'dispose turn',
    'prepare websocket',
    'dial websocket',
  ]);
  await result.close();
  await result.close();
  assert.deepEqual(events.slice(-2), ['close websocket', 'dispose websocket']);
  assert.deepEqual(retrying, [true, true, false]);
});

test('authorization and protocol errors never cause another transport attempt', async () => {
  for (const failure of [new Error('grant denied'), new TypeError('unsupported wire protocol')]) {
    let calls = 0;
    let disposed = 0;
    await assert.rejects(
      connectPreferred({
        context,
        policy: { allowTURN: true, allowWSS: true },
        prepare: async () => ({
          context,
          dispose() {
            disposed++;
          },
        }),
        dial: async () => {
          calls++;
          throw failure;
        },
      }),
      (error) => error === failure,
    );
    assert.equal(calls, 1);
    assert.equal(disposed, 1);
  }
});

test('stale generation and mismatched actual candidate types fail closed', async () => {
  let calls = 0;
  await assert.rejects(
    connectPreferred({
      context,
      policy: { allowTURN: true, allowWSS: true },
      prepare: async () => ({ context, configuration: { iceTransportPolicy: 'all' } }),
      dial: async () => {
        calls++;
        throw new ConnectivityError('blocked');
      },
    }),
    /generation/,
  );
  assert.equal(calls, 1);
  let closed = false;
  await assert.rejects(
    connectPreferred({
      context,
      policy: { allowTURN: true, allowWSS: true },
      prepare: async () => ({ context }),
      dial: async () => ({
        selectedPair: async () => ({ local: 'relay', remote: 'relay' }),
        close() {
          closed = true;
        },
      }),
    }),
    /unexpected relay/,
  );
  assert.equal(closed, true);
});
