import { productID as defaultProductID } from './product-id.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renewSession } from '../packages/transport/session.js';

const session = Object.freeze({
  session_id: 'original_session_123',
  device_id: 'device',
  capability: 'http',
  target_id: 'backend',
  connection_generation: '1',
  negotiation_generation: '1',
  policy_revision: 'p1',
  signal_url: `wss://edge.example/${defaultProductID}/api/v2/sessions/original_session_123/signal/`,
  relay_url: `wss://edge.example/${defaultProductID}/api/v2/sessions/original_session_123/relay/`,
  device_origin: 'https://edge.example',
  frontend_mode: 'trusted-ui',
  grant: 'original',
  lease_version: '1',
  lease_expires_at: new Date(Date.now() + 10000).toISOString(),
});
const requestID = 'same-renewal-request';
const options = {
  origin: 'https://edge.example',
  productID: defaultProductID,
  session,
  csrfToken: 'isolated_csrf_token',
  requestID,
};
const next = () => ({
  ...session,
  grant: 'renewed',
  lease_version: '2',
  lease_expires_at: new Date(Date.now() + 50000).toISOString(),
});
const response = (data) => new Response(JSON.stringify({ v: 2, request_id: requestID, data }));

test('lost HTTP renewal response can retry exact identity without changing original session', async () => {
  const calls = [];
  const applied = next();
  let waits = 0;
  const control = {
    async waitForLease(lease) {
      assert.deepEqual(lease, applied);
      waits++;
    },
  };
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: init.body, headers: init.headers });
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.redirect, 'error');
    if (calls.length === 1) throw new Error('response lost');
    return response(applied);
  };
  await assert.rejects(renewSession({ ...options, control, fetchImpl }), /response lost/);
  const result = await renewSession({ ...options, control, fetchImpl });
  assert.deepEqual(calls[0], calls[1]);
  assert.deepEqual(JSON.parse(calls[0].body), { expected_lease_version: '1' });
  assert.deepEqual(result, applied);
  assert.equal(session.lease_version, '1');
  assert.equal(waits, 1);
  assert.equal(Object.isFrozen(result), true);
});

test('renewal rejects changed scope or skipped version before accepting applied authority', async () => {
  let waits = 0;
  const control = {
    async waitForLease() {
      waits++;
    },
  };
  for (const data of [
    { ...next(), target_id: 'other' },
    { ...next(), negotiation_generation: '2' },
    { ...next(), lease_version: 2 },
    { ...next(), lease_version: '3' },
  ]) {
    await assert.rejects(
      renewSession({ ...options, control, fetchImpl: async () => response(data) }),
      /scope/,
    );
  }
  assert.equal(waits, 0);
});

test('pre-aborted renewal performs no HTTP request', async () => {
  let calls = 0;
  await assert.rejects(
    renewSession({
      ...options,
      signal: AbortSignal.abort(),
      control: { waitForLease() {} },
      fetchImpl: async () => {
        calls++;
      },
    }),
    { name: 'AbortError' },
  );
  assert.equal(calls, 0);
});
