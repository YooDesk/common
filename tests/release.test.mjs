import { productID as defaultProductID } from './product-id.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { releaseSession } from '../packages/transport/release.js';

const session = {
  session_id: 'original_session_123',
  negotiation_generation: '2',
  grant: 'never-send',
};
const options = {
  origin: 'https://edge.example',
  productID: defaultProductID,
  session,
  csrfToken: 'isolated_csrf_token',
  requestID: 'old-resource-cleanup',
};

test('cleanup sends only the original generation and never whole-session DELETE', async () => {
  let calls = 0;
  await releaseSession({
    ...options,
    fetchImpl: async (url, init) => {
      calls++;
      assert.equal(
        url,
        `https://edge.example/${defaultProductID}/api/v2/sessions/original_session_123/release/`,
      );
      assert.equal(init.method, 'POST');
      assert.equal(init.credentials, 'same-origin');
      assert.equal(init.redirect, 'error');
      assert.deepEqual(JSON.parse(init.body), { expected_negotiation_generation: '2' });
      assert.equal(init.body.includes(session.grant), false);
      return new Response(null, { status: 204 });
    },
  });
  assert.equal(calls, 1);
});

test('generation cleanup rejects authorization errors and pre-abort sends nothing', async () => {
  await assert.rejects(
    releaseSession({ ...options, fetchImpl: async () => new Response('', { status: 401 }) }),
    /401/,
  );
  let calls = 0;
  await assert.rejects(
    releaseSession({ ...options, timeoutMs: 5001, fetchImpl: async () => calls++ }),
    TypeError,
  );
  await assert.rejects(
    releaseSession({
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
