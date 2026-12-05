import { productID } from './product-id.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { productBrowserLifecycle } from './product-browser-lifecycle.mjs';

test('evaluation deadline closes the renderer and retires exact known sessions once', async () => {
  const calls = [],
    callbacks = new Map();
  let rejectEvaluation,
    closed = 0;
  const pending = new Promise((_, reject) => {
    rejectEvaluation = reject;
  });
  const lifecycle = productBrowserLifecycle();
  await lifecycle.attach(
    {
      exposeFunction: async (name, callback) => callbacks.set(name, callback),
      close: async () => {
        closed++;
        rejectEvaluation(new Error('actual renderer closed'));
      },
    },
    {
      request: {
        delete: async (url, options) => {
          calls.push({ url, options });
          return { status: () => 204, dispose: async () => {} };
        },
      },
    },
    'https://fixture.example',
  );
  callbacks.get('registerProductSession')('first-session', 'private-csrf');
  callbacks.get('registerProductSession')('second-session', 'private-csrf');
  callbacks.get('forgetProductSession')('first-session');
  await assert.rejects(lifecycle.wait(pending, 5));
  const cleanup = await lifecycle.close();
  assert.deepEqual(cleanup, { pageClosed: true, released: 1, pending: 0 });
  assert.equal(closed, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `https://fixture.example/${productID}/api/v2/sessions/second-session/`);
  assert.equal(calls[0].options.maxRedirects, 0);
  assert.equal(calls[0].options.headers['X-CSRF-Token'], 'private-csrf');
  assert.ok(!JSON.stringify(cleanup).includes('private-csrf'));
});

test('failed release remains pending and cleanup cannot grow its scope', async () => {
  const lifecycle = productBrowserLifecycle({ maximumSessions: 1 });
  await lifecycle.attach(
    { exposeFunction: async () => {}, close: async () => {} },
    { request: { delete: async () => ({ status: () => 503, dispose: async () => {} }) } },
    'https://fixture.example',
  );
  lifecycle.register('original', 'csrf');
  assert.throws(() => lifecycle.register('replacement', 'csrf'));
  assert.throws(() => lifecycle.register('../arbitrary', 'csrf'));
  const cleanup = await lifecycle.close();
  assert.deepEqual(cleanup, { pageClosed: true, released: 0, pending: 1 });
  assert.throws(() => lifecycle.register('original', 'csrf'));
});

test('parent revocation removes only the need for subsequent logical release', async () => {
  const lifecycle = productBrowserLifecycle();
  await lifecycle.attach(
    { exposeFunction: async () => {}, close: async () => {} },
    {
      request: {
        delete: async () => {
          throw new Error('must not release revoked parent again');
        },
      },
    },
    'https://fixture.example',
  );
  lifecycle.register('original', 'csrf');
  lifecycle.forget('original', true);
  assert.deepEqual(await lifecycle.close(), { pageClosed: true, released: 0, pending: 0 });
});
