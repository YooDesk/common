import { productID as defaultProductID } from './product-id.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NegotiationInterrupted, negotiateSession } from '../packages/transport/negotiation.js';
import { ConnectivityError } from '../packages/transport/rtc.js';

const session = Object.freeze({
  session_id: 'original_session_123',
  device_id: 'device',
  capability: 'http',
  target_id: 'backend',
  connection_generation: '1',
  negotiation_generation: '1',
  policy_revision: 'p1',
  signal_url: 'wss://edge.example/signal/',
  relay_url: 'wss://edge.example/relay/',
  device_origin: 'https://edge.example',
  frontend_mode: 'trusted-ui',
  grant: 'old',
  lease_version: '1',
});
const options = {
  origin: 'https://edge.example',
  productID: defaultProductID,
  session,
  path: 'stun',
  csrfToken: 'isolated_csrf_token',
  requestID: 'same-negotiation-request',
};
const next = () => ({
  ...session,
  negotiation_generation: '3',
  lease_version: '2',
  grant: 'new',
  lease_expires_at: new Date(Date.now() + 30000).toISOString(),
});
const response = (data) =>
  new Response(JSON.stringify({ v: 2, request_id: options.requestID, data }));

test('negotiation retries preserve original request identity and accept skipped allocated generations', async () => {
  const calls = [];
  const approved = next();
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: init.body, headers: init.headers });
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.redirect, 'error');
    if (calls.length === 1) throw new Error('response lost');
    return response(approved);
  };
  await assert.rejects(negotiateSession({ ...options, fetchImpl }), /response lost/);
  const result = await negotiateSession({ ...options, fetchImpl });
  assert.deepEqual(calls[0], calls[1]);
  assert.deepEqual(JSON.parse(calls[0].body), {
    expected_negotiation_generation: '1',
    path: 'stun',
  });
  assert.deepEqual(result, approved);
  assert.equal(session.negotiation_generation, '1');
  assert.equal(Object.isFrozen(result), true);
});

test('negotiation denies changed target, physical scope and non-monotonic authority', async () => {
  for (const data of [
    { ...next(), target_id: 'other' },
    { ...next(), connection_generation: '2' },
    { ...next(), negotiation_generation: '1' },
    { ...next(), lease_version: '1' },
    { ...next(), negotiation_generation: 3 },
  ]) {
    await assert.rejects(
      negotiateSession({ ...options, fetchImpl: async () => response(data) }),
      /scope or generation/,
    );
  }
});

test('authorization refusal is not a connectivity failure and pre-abort sends no request', async () => {
  await assert.rejects(
    negotiateSession({ ...options, fetchImpl: async () => new Response('', { status: 403 }) }),
    (error) => !(error instanceof ConnectivityError) && /403/.test(error.message),
  );
  let calls = 0;
  await assert.rejects(
    negotiateSession({ ...options, path: 'invalid', fetchImpl: async () => calls++ }),
    TypeError,
  );
  await assert.rejects(
    negotiateSession({
      ...options,
      signal: AbortSignal.abort(),
      fetchImpl: async () => {
        calls++;
      },
    }),
    { name: 'AbortError' },
  );
  assert.equal(calls, 0);
});

test('interrupted native acceptance requires a fresh session, not ICE fallback', async () => {
  for (const path of ['stun', 'turn', 'websocket']) {
    await assert.rejects(negotiateSession({
      ...options, path,
      fetchImpl: async () => new Response(JSON.stringify({
        v: 2, error: { code: 'remote_negotiation_interrupted' },
      }), { status: 503 }),
    }), error => error instanceof NegotiationInterrupted && !(error instanceof ConnectivityError));
  }
  await assert.rejects(negotiateSession({
    ...options, fetchImpl: async () => new Response('', { status: 400 }),
  }), error => !(error instanceof NegotiationInterrupted) && /400/.test(error.message));
});
