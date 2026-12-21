import { productID as defaultProductID } from './product-id.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLeaseGate, renewalDelay, maintainSessionLease } from '../packages/transport/lease.js';

test('relay confirmation and lease publication cannot overlap in either order', async () => {
  const gate = createLeaseGate();
  const confirmed = Promise.withResolvers();
  const published = Promise.withResolvers();
  const events = [];
  const first = gate.bind(async () => { await confirmed.promise; events.push('confirmed'); });
  const renewal = gate.renew(async () => { events.push('renew'); await published.promise; events.push('published'); });
  const next = gate.bind(() => events.push('next'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, []);
  confirmed.resolve();
  await first;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ['confirmed', 'renew']);
  published.resolve();
  await Promise.all([renewal, next]);
  assert.deepEqual(events, ['confirmed', 'renew', 'published', 'next']);
});

test('failed candidate does not block renewal; rejected renewal stops a queued bind', async () => {
  const gate = createLeaseGate();
  await assert.rejects(gate.bind(() => { throw Error('candidate'); }), /candidate/);
  const renewal = gate.renew(() => { throw Error('expired'); });
  const bind = gate.bind(() => assert.fail('stale bind'));
  await Promise.all([assert.rejects(renewal, /expired/), assert.rejects(bind, /expired/)]);
  await assert.rejects(gate.bind(() => assert.fail('late bind')), /expired/);
});

const session = {
  session_id: 'original_session_123',
  device_id: 'device',
  capability: 'http',
  target_id: 'backend',
  connection_generation: '1',
  negotiation_generation: '3',
  policy_revision: 'p1',
  signal_url: 'wss://edge.example/signal/',
  relay_url: 'wss://edge.example/relay/',
  device_origin: 'https://edge.example',
  frontend_mode: 'trusted-ui',
  grant: 'original',
  lease_version: '3',
  lease_expires_at: new Date(Date.now() + 40000).toISOString(),
};
const options = {
  origin: 'https://edge.example',
  productID: defaultProductID,
  session,
  csrfToken: 'isolated_csrf_token',
};

function owner() {
  const listeners = new Set();
  return {
    closed: 0,
    waitForLease: async () => {},
    onClose(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      this.closed++;
      for (const listener of listeners) listener(new Error('closed'));
    },
    get listeners() {
      return listeners.size;
    },
  };
}

test('one lost renewal confirmation retries the same request while original authority remains valid', async () => {
  const control = owner();
  const abort = new AbortController();
  const requests = [];
  let updates = 0;
  const finished = new Error('test complete');
  const task = maintainSessionLease({
    ...options,
    control,
    signal: abort.signal,
    intervalMs: 1000,
    timeoutMs: 10,
    fetchImpl: async (_url, init) => {
      assert.equal(control.closed, 0);
      requests.push({ id: init.headers['X-Request-ID'], body: init.body });
      if (requests.length === 1)
        return new Promise((_resolve, reject) =>
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }),
        );
      return new Response(
        JSON.stringify({
          v: 2,
          request_id: init.headers['X-Request-ID'],
          data: {
            ...session,
            grant: 'renewed',
            lease_version: '4',
            lease_expires_at: new Date(Date.parse(session.lease_expires_at) + 10000).toISOString(),
          },
        }),
      );
    },
    onUpdate: () => {
      updates++;
      abort.abort(finished);
    },
  });
  await assert.rejects(task, (error) => error === finished);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(updates, 1);
  assert.equal(control.closed, 1);
  assert.equal(control.listeners, 0);
});

test('renewal confirmation retry is bounded to one attempt', async () => {
  const control = owner();
  let calls = 0;
  await assert.rejects(
    maintainSessionLease({
      ...options,
      control,
      intervalMs: 1000,
      timeoutMs: 10,
      fetchImpl: async (_url, init) => {
        calls++;
        return new Promise((_resolve, reject) =>
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }),
        );
      },
    }),
    { name: 'LeaseRenewalTimeout' },
  );
  assert.equal(calls, 2);
  assert.equal(control.closed, 1);
});

test('expired original authority cannot be prolonged by a renewal retry', async () => {
  const control = owner();
  let calls = 0;
  await assert.rejects(
    maintainSessionLease({
      ...options,
      session: { ...session, lease_expires_at: new Date(Date.now() + 5050).toISOString() },
      control,
      intervalMs: 1000,
      timeoutMs: 10,
      fetchImpl: async (_url, init) => {
        calls++;
        return new Promise((_resolve, reject) =>
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }),
        );
      },
    }),
    { name: 'LeaseRenewalTimeout' },
  );
  assert.equal(calls, 1);
  assert.equal(control.closed, 1);
});

test('lease scheduling stays anchored to request time and ignores later wall-clock rollback', (t) => {
  const schedule = {
    expiresAt: new Date(120000).toISOString(),
    anchorWall: 100000,
    anchorMono: 500,
    attemptMono: 1000,
    nowMono: 1500,
    intervalMs: 10000,
  };
  assert.equal(renewalDelay(schedule), 9500);
  t.mock.method(Date, 'now', () => 0);
  assert.equal(renewalDelay(schedule), 9500);
  assert.equal(renewalDelay({ ...schedule, nowMono: 12000 }), 0);
  assert.throws(() => renewalDelay({ ...schedule, intervalMs: 300001 }), /schedule/);
});

test('long authorization uses minute-scale maintenance while short authorization renews before expiry', () => {
  const schedule = { anchorWall: 0, anchorMono: 0, attemptMono: 0, nowMono: 0 };
  assert.equal(renewalDelay({ ...schedule, expiresAt: new Date(900000).toISOString() }), 300000);
  assert.equal(renewalDelay({ ...schedule, expiresAt: new Date(20000).toISOString() }), 15000);
});

test('maintenance rejects a duplicate owner without closing the original and aborts promptly', async () => {
  const control = owner();
  const abort = new AbortController();
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
  };
  const task = maintainSessionLease({ ...options, control, signal: abort.signal, fetchImpl });
  await assert.rejects(
    maintainSessionLease({ ...options, control, fetchImpl }),
    /already maintained/,
  );
  assert.equal(control.closed, 0);
  abort.abort();
  await assert.rejects(task, { name: 'AbortError' });
  assert.equal(calls, 0);
  assert.equal(control.closed, 1);
  assert.equal(control.listeners, 0);
});

test('maintenance advances from returned authority and fails closed on rejected renewal', async () => {
  const control = owner();
  let calls = 0;
  const updates = [];
  let csrf = 'isolated_csrf_token';
  const fetchImpl = async (_url, init) => {
    calls++;
    assert.equal(
      init.headers['X-CSRF-Token'],
      calls === 1 ? 'isolated_csrf_token' : 'refreshed_csrf_token',
    );
    assert.equal(JSON.parse(init.body).expected_lease_version, calls === 1 ? '3' : '4');
    if (calls === 2) return new Response('', { status: 403 });
    return new Response(
      JSON.stringify({
        v: 2,
        request_id: init.headers['X-Request-ID'],
        data: {
          ...session,
          grant: 'renewed',
          lease_version: '4',
          lease_expires_at: new Date(Date.parse(session.lease_expires_at) + 10000).toISOString(),
        },
      }),
    );
  };
  await assert.rejects(
    maintainSessionLease({
      ...options,
      control,
      intervalMs: 1000,
      fetchImpl,
      csrfToken: () => csrf,
      onUpdate: (value) => {
        updates.push(value);
        csrf = 'refreshed_csrf_token';
      },
    }),
    /403/,
  );
  assert.equal(updates.length, 1);
  assert.equal(updates[0].lease_version, '4');
  assert.equal(control.closed, 1);
  assert.equal(control.listeners, 0);
});

test('explicit handoff pauses without closing the original control or extending authority', async () => {
  const control = owner();
  const handoff = new AbortController();
  let calls = 0;
  const task = maintainSessionLease({
    ...options,
    control,
    handoffSignal: handoff.signal,
    fetchImpl: async () => {
      calls++;
    },
  });
  handoff.abort();
  assert.deepEqual(await task, session);
  assert.equal(control.closed, 0);
  assert.equal(control.listeners, 0);
  assert.equal(calls, 0);
});

test('cancellation takes priority over a simultaneous lease handoff', async () => {
  const control = owner();
  const handoff = new AbortController();
  const cancel = new AbortController();
  const reason = new Error('viewer closed');
  const task = maintainSessionLease({
    ...options, control, signal: cancel.signal, handoffSignal: handoff.signal,
    fetchImpl: async () => assert.fail('unexpected renewal'),
  });
  handoff.abort();
  cancel.abort(reason);
  await assert.rejects(task, error => error === reason);
  assert.equal(control.closed, 1);
  assert.equal(control.listeners, 0);
});

test('handoff waits for confirmed in-flight authority and never masks a refused renewal', async () => {
  for (const accepted of [true, false]) {
    const control = owner();
    const handoff = new AbortController();
    let enter, release;
    const entered = new Promise((resolve) => {
      enter = resolve;
    });
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    let finished = false;
    const task = maintainSessionLease({
      ...options,
      control,
      intervalMs: 1000,
      handoffSignal: handoff.signal,
      fetchImpl: async (_url, init) => {
        enter();
        await gate;
        if (!accepted) return new Response('', { status: 403 });
        return new Response(
          JSON.stringify({
            v: 2,
            request_id: init.headers['X-Request-ID'],
            data: {
              ...session,
              lease_version: '4',
              grant: 'confirmed',
              lease_expires_at: new Date(
                Date.parse(session.lease_expires_at) + 10000,
              ).toISOString(),
            },
          }),
        );
      },
    });
    task.then(
      () => {
        finished = true;
      },
      () => {
        finished = true;
      },
    );
    await entered;
    handoff.abort();
    await Promise.resolve();
    assert.equal(finished, false);
    release();
    if (accepted) {
      assert.equal((await task).lease_version, '4');
      assert.equal(control.closed, 0);
    } else {
      await assert.rejects(task, /403/);
      assert.equal(control.closed, 1);
    }
    assert.equal(control.listeners, 0);
  }
});
