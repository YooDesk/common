import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SignalControl } from '../packages/transport/signaling.js';

class Socket extends EventTarget {
  protocol = 'raccess.signal.v2';
  readyState = 1;
  bufferedAmount = 0;
  sent = [];
  send(text) {
    this.sent.push(JSON.parse(text));
  }
  close(code) {
    this.code = code;
    this.readyState = 3;
  }
  receive(message) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
  }
}
const binding = { connectionGeneration: '1', sessionID: 'session', negotiationGeneration: '2' };
const offer = { type: 'offer', sdp: 'v=0\r\n' };

function iceAuthority() {
  const session = {
    session_id: 'session',
    connection_generation: '1',
    negotiation_generation: '2',
    policy_revision: 'p1',
    lease_expires_at: new Date(Date.now() + 60000).toISOString(),
  };
  const message = {
    v: 2,
    type: 'ice_config_update',
    request_id: 'ice',
    connection_generation: '1',
    session_id: 'session',
    payload: {
      negotiation_generation: '2',
      ice_config: {
        revision: 'ice-2',
        policy_revision: 'p1',
        expires_at: new Date(Date.now() + 30000).toISOString(),
        ice_transport_policy: 'relay',
        allow_wss: true,
        ice_servers: [
          {
            urls: ['turn:isolated.example:3478'],
            username: 'browser-only',
            credential: 'isolated-browser-password',
            credential_expires_at: new Date(Date.now() + 40000).toISOString(),
          },
        ],
      },
    },
  };
  return { session, message };
}

test('browser ICE is bound to session authority before or after the wait and remains immutable', async () => {
  for (const early of [true, false]) {
    const socket = new Socket();
    const control = new SignalControl(socket, binding);
    const { session, message } = iceAuthority();
    if (early) socket.receive(message);
    const pending = control.waitForICE(session);
    if (!early) socket.receive(message);
    const ice = await pending;
    assert.equal(ice.ice_servers[0].username, 'browser-only');
    assert.throws(() => ice.ice_servers[0].urls.push('turn:other.example'));
    assert.throws(() => {
      ice.ice_servers[0].credential = 'changed';
    });
    socket.receive({
      ...message,
      payload: { ice_config: message.payload.ice_config, negotiation_generation: '2' },
    });
    assert.equal(socket.readyState, 1);
    const duplicate = structuredClone(message);
    duplicate.payload.ice_config = Object.fromEntries(
      Object.entries(duplicate.payload.ice_config).reverse(),
    );
    const server = duplicate.payload.ice_config.ice_servers[0];
    duplicate.payload.ice_config.ice_servers[0] = Object.fromEntries(Object.entries(server).reverse());
    socket.receive(duplicate);
    assert.equal(socket.readyState, 1);
    control.close();
  }
});

test('stale negotiation, policy, expiry and conflicting browser ICE never authorize a wait', async () => {
  for (const kind of ['generation', 'policy', 'lease-expiry', 'credential-expiry', 'conflict']) {
    const socket = new Socket();
    const control = new SignalControl(socket, binding);
    const { session, message } = iceAuthority();
    if (kind === 'generation') message.payload.negotiation_generation = '1';
    if (kind === 'policy') message.payload.ice_config.policy_revision = 'other';
    if (kind === 'lease-expiry')
      session.lease_expires_at = new Date(Date.now() + 10000).toISOString();
    if (kind === 'credential-expiry')
      message.payload.ice_config.ice_servers[0].credential_expires_at = '2001-01-01T00:00:00Z';
    if (kind === 'conflict') {
      socket.receive(message);
      message.payload.ice_config.ice_servers[0].credential = 'different-password';
      socket.receive(message);
    }
    const pending = control.waitForICE(session);
    if (kind !== 'conflict') socket.receive(message);
    await assert.rejects(pending, /stale|differs|conflicting/);
    control.close();
  }
});

test('ICE waits bound capacity, reject falsy aborts, release timeouts and stop on close', async () => {
  const socket = new Socket();
  const control = new SignalControl(socket, binding);
  const { session } = iceAuthority();
  await assert.rejects(control.waitForICE({ ...session, session_id: 'other' }), /original session/);
  const abort = new AbortController();
  const waiters = Array.from({ length: 8 }, () =>
    control.waitForICE(session, { signal: abort.signal }),
  );
  const settled = Promise.allSettled(waiters);
  await assert.rejects(control.waitForICE(session), /bounded/);
  abort.abort(false);
  for (const result of await settled) {
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason, false);
  }
  await assert.rejects(control.waitForICE(session, { timeoutMs: 5 }), /timed out/);
  const pending = control.waitForICE(session);
  control.close();
  await assert.rejects(pending, /closed/);
});
function answer(request) {
  return { ...request, type: 'answer' };
}

test('signaling correlates reversed answers and buffers candidates until subscription', async () => {
  const socket = new Socket();
  const control = new SignalControl(socket, binding);
  const first = control.exchangeOffer(offer);
  const second = control.exchangeOffer({ ...offer, sdp: 'second' });
  socket.receive(answer(socket.sent[1]));
  socket.receive(answer(socket.sent[0]));
  assert.equal((await first).sdp, offer.sdp);
  assert.equal((await second).sdp, 'second');
  socket.receive({
    ...socket.sent[0],
    type: 'ice_candidate',
    payload: { candidate: null, negotiation_generation: '2' },
  });
  const seen = [];
  const unsubscribe = control.onCandidate((candidate) => seen.push(candidate));
  assert.deepEqual(seen, [null]);
  unsubscribe();
  control.close();
});

test('aborted requests ignore late answers and release request slots', async () => {
  const socket = new Socket();
  const control = new SignalControl(socket, binding);
  const abort = new AbortController();
  const request = control.exchangeOffer(offer, { signal: abort.signal });
  abort.abort();
  await assert.rejects(request, { name: 'AbortError' });
  socket.receive(answer(socket.sent[0]));
  const next = control.exchangeOffer(offer);
  socket.receive(answer(socket.sent[1]));
  await next;
  control.close();
});

test('wrong negotiation closes signaling and rejects all pending requests', async () => {
  const socket = new Socket();
  const control = new SignalControl(socket, binding);
  const request = control.exchangeOffer(offer);
  const wrong = answer(socket.sent[0]);
  wrong.payload.negotiation_generation = '1';
  socket.receive(wrong);
  await assert.rejects(request, /stale/);
  assert.equal(socket.code, 4008);
});

test('output quota and pre-abort never send an offer', async () => {
  const socket = new Socket();
  const control = new SignalControl(socket, binding);
  socket.bufferedAmount = 128 * 1024;
  await assert.rejects(control.exchangeOffer(offer), /output limit/);
  await assert.rejects(control.exchangeOffer(offer, { signal: AbortSignal.abort() }));
  assert.equal(socket.sent.length, 0);
  control.close();
});

test('lease updates advance version and reject conflicting or stale authority', () => {
  const socket = new Socket();
  const control = new SignalControl(socket, binding);
  const lease = {
    grant: 'signed-grant',
    lease_version: '9007199254740992001',
    lease_expires_at: new Date(Date.now() + 60000).toISOString(),
  };
  const update = {
    v: 2,
    type: 'lease_update',
    request_id: 'renew',
    connection_generation: '1',
    session_id: 'session',
    payload: lease,
  };
  socket.receive({
    ...update,
    payload: {
      ...lease,
      lease_version: '9007199254740992000',
      lease_expires_at: new Date(Date.now() + 30000).toISOString(),
    },
  });
  socket.receive(update);
  assert.deepEqual(control.lease, lease);
  socket.receive(update);
  assert.equal(socket.readyState, 1);
  socket.receive({ ...update, payload: { ...lease, grant: 'conflicting-grant' } });
  assert.equal(socket.code, 4008);
});

test('applied lease wait handles update before or after HTTP response and rejects conflicts', async () => {
  const socket = new Socket();
  const control = new SignalControl(socket, binding);
  const lease = {
    grant: 'signed',
    lease_version: '2',
    lease_expires_at: new Date(Date.now() + 60000).toISOString(),
  };
  const pending = control.waitForLease(lease);
  socket.receive({
    v: 2,
    type: 'lease_update',
    request_id: 'renew',
    connection_generation: '1',
    session_id: 'session',
    payload: lease,
  });
  assert.deepEqual(await pending, lease);
  assert.deepEqual(await control.waitForLease(lease), lease);
  await assert.rejects(control.waitForLease({ ...lease, grant: 'different' }), /differs/);
  const abort = new AbortController();
  const future = { ...lease, lease_version: '3' };
  const cancelled = control.waitForLease(future, { signal: abort.signal });
  abort.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  const stopped = control.waitForLease(future);
  control.close();
  await assert.rejects(stopped, /closed/);
});

test('ICE waits preserve a null abort reason and release the waiter slot', async () => {
  const control = new SignalControl(new Socket(), binding);
  const { session } = iceAuthority();
  for (let attempt = 0; attempt < 9; attempt++) {
    const abort = new AbortController();
    const pending = control.waitForICE(session, { signal: abort.signal });
    abort.abort(null);
    await assert.rejects(pending, (reason) => reason === null);
  }
  control.close();
});

test('falsy abort reasons reject applied lease waits instead of reporting success', async () => {
  const socket = new Socket();
  const control = new SignalControl(socket, binding);
  const abort = new AbortController();
  const pending = control.waitForLease(
    {
      grant: 'signed',
      lease_version: '2',
      lease_expires_at: new Date(Date.now() + 60000).toISOString(),
    },
    { signal: abort.signal },
  );
  abort.abort(0);
  await assert.rejects(pending, (reason) => reason === 0);
  control.close();
});

test('signaling termination notifies transport owners once and supports unsubscribe', () => {
  const socket = new Socket();
  const control = new SignalControl(socket, binding);
  let notified = 0;
  let removed = 0;
  control.onClose(() => notified++);
  const unsubscribe = control.onClose(() => removed++);
  unsubscribe();
  socket.dispatchEvent(new Event('close'));
  control.close();
  assert.equal(notified, 1);
  assert.equal(removed, 0);
  control.onClose(() => notified++);
  assert.equal(notified, 2);
});
