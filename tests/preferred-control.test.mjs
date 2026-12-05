import { productID as defaultProductID } from './product-id.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectPreferredControl } from '../packages/transport/preferred-control.js';
import { ConnectivityError } from '../packages/transport/rtc.js';

const context = {
  origin: 'https://device.example',
  pathPrefix: `/${defaultProductID}/webclient/http/`,
  sessionID: 'session',
  generation: '1',
  capability: 'http',
  targetID: 'backend',
};

test('signaling failure remains visible when original session cleanup also fails', async () => {
  const primary = new Error('remote signaling unavailable');
  const cleanup = new Error('session release timed out');
  let releases = 0;
  await assert.rejects(
    connectPreferredControl({
      context,
      policy: { allowTURN: true, allowWSS: true },
      requestedPath: 'turn',
      async prepare() {
        return { async dispose() { releases++; throw cleanup; } };
      },
      async openSignal() { throw primary; },
    }),
    (error) => {
      assert.equal(error.cause, primary);
      assert.deepEqual(error.errors, [primary, cleanup]);
      assert.match(error.message, /remote signaling unavailable.*session release timed out/);
      return true;
    },
  );
  assert.equal(releases, 1);
});

test('TURN waits for bound server ICE and rejects authority errors before another RTC or WSS dial', async (t) => {
  const original = globalThis.RTCPeerConnection;
  let rtcDials = 0;
  const configurations = [];
  globalThis.RTCPeerConnection = class {
    constructor(configuration) {
      configurations.push(configuration);
      rtcDials++;
      throw new ConnectivityError('isolated direct failure');
    }
  };
  t.after(() => {
    if (original === undefined) delete globalThis.RTCPeerConnection;
    else globalThis.RTCPeerConnection = original;
  });
  const attempts = [];
  const controlled = [];
  let disposed = false;
  class SignalSocket extends EventTarget {
    protocol = 'raccess.signal.v2';
    readyState = 1;
    bufferedAmount = 0;
    constructor(turn) {
      super();
      this.turn = turn;
    }
    addEventListener(type, listener, ...rest) {
      super.addEventListener(type, listener, ...rest);
      if (type === 'message')
        queueMicrotask(() =>
          this.dispatchEvent(
            new MessageEvent('message', {
              data: JSON.stringify({
                v: 2,
                type: 'ice_config_update',
                request_id: 'ice',
                connection_generation: '1',
                session_id: 'session',
                payload: {
                  negotiation_generation: this.turn ? '2' : '1',
                  ice_config: {
                    revision: 'ice-2',
                    policy_revision: this.turn ? 'wrong-policy' : 'p1',
                    expires_at: new Date(Date.now() + 20000).toISOString(),
                    ice_transport_policy: this.turn ? 'relay' : 'all',
                    allow_wss: true,
                    ice_servers: this.turn
                      ? [
                          {
                            urls: ['turn:isolated.example:3478'],
                            username: 'browser',
                            credential: 'isolated-password',
                            credential_expires_at: new Date(Date.now() + 30000).toISOString(),
                          },
                        ]
                      : [{ urls: ['stun:assigned.example:3478'] }],
                  },
                },
              }),
            }),
          ),
        );
    }
    close() {
      this.readyState = 3;
    }
  }
  await assert.rejects(
    connectPreferredControl({
      context,
      policy: { allowTURN: true, allowWSS: true },
      timeoutMs: 1000,
      onControl(control, approved) {
        assert.equal(typeof control.waitForLease, 'function');
        assert.equal(rtcDials, controlled.length);
        controlled.push(approved.context.generation);
      },
      async prepare(path) {
        attempts.push(path);
        const generation = path === 'stun' ? '1' : '2';
        return {
          context: { ...context, generation },
          connectionGeneration: '1',
          configuration: {
            iceTransportPolicy: 'all',
            iceServers: [{ urls: ['stun:caller-supplied.example:3478'] }],
          },
          session: {
            session_id: 'session',
            connection_generation: '1',
            negotiation_generation: generation,
            policy_revision: 'p1',
            lease_expires_at: new Date(Date.now() + 60000).toISOString(),
          },
          dispose() {
            if (path === 'turn') disposed = true;
          },
        };
      },
      async openSignal(approved) {
        return new SignalSocket(approved.context.generation === '2');
      },
    }),
    /ICE snapshot differs/,
  );
  assert.deepEqual(attempts, ['stun', 'turn']);
  assert.deepEqual(controlled, ['1', '2']);
  assert.equal(rtcDials, 1);
  assert.deepEqual(configurations[0].iceServers, [{ urls: ['stun:assigned.example:3478'] }]);
  assert.equal(disposed, true);
});

test('signaling authentication failure stops selection and releases prepared authority', async () => {
  let attempts = 0;
  const disposed = [];
  await assert.rejects(
    connectPreferredControl({
      context,
      policy: { allowTURN: true, allowWSS: true },
      async prepare() {
        attempts++;
        return { context, dispose: (reason) => disposed.push(reason) };
      },
      async openSignal() {
        throw new Error('signaling authorization denied');
      },
    }),
    /authorization denied/,
  );
  assert.equal(attempts, 1);
  assert.deepEqual(disposed, [{ retrying: false }]);
});

test('wrong signaling protocol closes socket and prepared authority without dialing RTC', async () => {
  let closed = false;
  let disposed = false;
  await assert.rejects(
    connectPreferredControl({
      context,
      policy: { allowTURN: true, allowWSS: true },
      prepare: async () => ({
        context,
        connectionGeneration: '1',
        dispose() {
          disposed = true;
        },
      }),
      openSignal: async () => ({
        protocol: 'wrong',
        readyState: 1,
        close() {
          closed = true;
        },
      }),
    }),
    /signaling WebSocket/,
  );
  assert.equal(closed, true);
  assert.equal(disposed, true);
});
