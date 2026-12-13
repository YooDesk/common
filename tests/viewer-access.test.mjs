import { productID as defaultProductID } from './product-id.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source =
  (await readFile(new URL('../packages/viewer/access.js', import.meta.url), 'utf8')).replaceAll(
    'export ',
    '',
  ) + '\nglobalThis.api = { initAccess, request };';

function harness(parentTransport) {
  let now = 0,
    next = 0,
    csrf = 'initial',
    deadline = 3600000;
  let revoked = false,
    disconnected = 0,
    renewals = 0,
    writes = 0;
  let instance = 'instance-A';
  const timers = new Map(),
    elements = new Map(),
    listeners = new Map();
  const windowEvents = new Map();
  let lock = Promise.resolve();
  const info = () => ({ csrf_token: csrf, expires_at: new Date(deadline).toISOString() });
  const response = (status, data, identity = instance) => ({
    headers: { get: () => identity },
    status,
    ok: status === 200,
    json: async () => (status === 200 ? { data } : { error: { message: 'expired' } }),
  });
  const context = vm.createContext({
    Date: class extends Date {
      static now() {
        return now;
      }
    },
    Event,
    DOMException,
    Blob,
    ArrayBuffer,
    URL,
    URLSearchParams,
    AbortSignal,
    crypto: { randomUUID: () => `request-${++next}` },
    document: {
      documentElement: { dataset: { productId: defaultProductID, capability: 'vnc' } },
      body: { classList: { add() {}, remove() {} } },
      getElementById(id) {
        if (!elements.has(id))
          elements.set(id, {
            dataset: {},
            querySelector() {
              return { disabled: false };
            },
            addEventListener() {},
          });
        return elements.get(id);
      },
      addEventListener(name, fn) {
        listeners.set(name, fn);
      },
      dispatchEvent(event) {
        listeners.get(event.type)?.(event);
      },
    },
    window: {
      addEventListener(name, fn) {
        windowEvents.set(name, fn);
      },
    },
    location: {
      hash: '',
      search: '',
      pathname: `/${defaultProductID}/webclient/vnc/`,
      origin: 'https://viewer.example',
      reload() {},
    },
    self: { origin: 'https://viewer.example' },
    navigator: {
      locks: {
        request(_name, _options, fn) {
          const result = lock.then(fn);
          lock = result.catch(() => {});
          return result;
        },
      },
    },
    setTimeout(fn, delay) {
      const id = ++next;
      timers.set(id, { fn, at: now + delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    async fetch(url, options) {
      if (revoked || now >= deadline || now >= 12 * 3600000) return response(401);
      if (options.method === 'POST') {
        if (
          options.headers['X-Access-Instance'] &&
          options.headers['X-Access-Instance'] !== instance
        )
          return response(403);
        if (options.headers['X-CSRF-Token'] !== csrf)
          return {
            status: 400,
            ok: false,
            json: async () => ({
              error: {
                code: 'invalid_request',
                retryable: true,
                details: { stage: 'csrf', field: 'x-csrf-token' },
                message: 'invalid csrf token',
              },
            }),
          };
        if (url.endsWith('/session/renew/')) {
          renewals++;
          csrf = `renewed-${renewals}`;
          deadline = Math.min(now + 3600000, 12 * 3600000);
        } else if (url.endsWith('/logout/')) revoked = true;
        else writes++;
      }
      return response(200, info());
    },
  });
  if (parentTransport) {
    context.location.search = '?gateway=1&viewer=1';
    context.window.parent = {
      location: context.location,
      [`${context.document.documentElement.dataset.productId}-transport-ready`]: parentTransport,
    };
  }
  vm.runInContext(source, context);
  return {
    api: context.api,
    intercept(handler) {
      const original = context.fetch;
      context.fetch = (...args) => handler(original, ...args);
    },
    timers,
    elements,
    windowEvents,
    start: () =>
      context.api.initAccess(
        async () => {},
        async () => {
          disconnected++;
        },
      ),
    rotateElsewhere() {
      csrf = 'other-tab';
    },
    loginElsewhere() {
      instance = 'instance-B';
      csrf = 'new-session';
    },
    revoke() {
      revoked = true;
    },
    get disconnected() {
      return disconnected;
    },
    get renewals() {
      return renewals;
    },
    get writes() {
      return writes;
    },
    async advance(target) {
      for (;;) {
        const entry = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!entry || entry[1].at > target) break;
        timers.delete(entry[0]);
        now = entry[1].at;
        await entry[1].fn();
      }
      now = target;
    },
  };
}

test('open viewer renews beyond one hour and writes use rotated CSRF across tabs', async () => {
  const h = harness();
  await h.start();
  await h.advance(2 * 3600000);
  assert.ok(h.renewals > 1);
  assert.equal(h.disconnected, 0);
  h.rotateElsewhere();
  await Promise.all([
    h.api.request('/business/', { method: 'POST', body: {} }),
    h.api.request(`/${defaultProductID}/webclient/access/v2/session/renew/`, { method: 'POST' }),
  ]);
  assert.equal(h.writes, 1);
});

test('revocation stops renewal and disconnects without reviving the session', async () => {
  const h = harness();
  await h.start();
  h.revoke();
  await h.advance(3600000);
  assert.equal(h.disconnected, 1);
  assert.equal(h.renewals, 0);
  assert.equal(h.timers.size, 0);
});

test('renewal preserves absolute expiry and logout cancels scheduled renewal', async () => {
  const h = harness();
  await h.start();
  await h.advance(12 * 3600000 + 1000);
  assert.equal(h.disconnected, 1);
  assert.equal(h.timers.size, 0);
  const logout = harness();
  await logout.start();
  await logout.elements.get('logout').onclick();
  await logout.advance(3600000);
  assert.equal(logout.renewals, 0);
  assert.equal(logout.timers.size, 0);
});

test('a delayed page restore cannot restart renewal after logout', async () => {
  const fixture = harness();
  await fixture.start();
  fixture.windowEvents.get('pagehide')();
  let resume;
  fixture.intercept((send, url, options) => {
    const response = send(url, options);
    if (resume || !url.endsWith('/session/')) return response;
    return new Promise(resolve => { resume = () => resolve(response); });
  });
  const restoring = fixture.windowEvents.get('pageshow')({ persisted: true });
  await new Promise(resolve => setImmediate(resolve));
  await fixture.elements.get('logout').onclick();
  resume();
  await restoring;
  assert.equal(fixture.timers.size, 0);
  assert.equal(fixture.disconnected, 1);
});

test('back-forward cache pauses timers and restores renewal on pageshow', async () => {
  const h = harness();
  await h.start();
  h.windowEvents.get('pagehide')();
  assert.equal(h.timers.size, 0);
  await h.windowEvents.get('pageshow')({ persisted: true });
  await h.advance(300000);
  assert.equal(h.renewals, 1);
});

const csrfFailure = () => ({
  status: 400,
  ok: false,
  json: async () => ({
    error: {
      code: 'invalid_request',
      message: 'invalid csrf token',
      retryable: true,
      details: { stage: 'csrf', field: 'x-csrf-token' },
    },
  }),
});

test('only a definite CSRF rejection is resent once with the original request id', async () => {
  const h = harness();
  await h.start();
  const ids = [];
  h.intercept((send, url, options) => {
    if (url === '/business/') {
      ids.push(options.headers['X-Request-ID']);
      if (ids.length === 1) return csrfFailure();
    }
    return send(url, options);
  });
  await h.api.request('/business/', { method: 'POST', body: {} });
  assert.equal(h.writes, 1);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
});

test('uncertain network failures and ordinary business errors are never resent', async () => {
  for (const failure of [
    () => {
      throw new TypeError('network interrupted');
    },
    () => ({
      status: 400,
      ok: false,
      json: async () => ({ error: { code: 'invalid_request', message: 'bad body' } }),
    }),
  ]) {
    const h = harness();
    await h.start();
    let attempts = 0;
    h.intercept((send, url, options) => {
      if (url === '/business/') {
        attempts++;
        return failure();
      }
      return send(url, options);
    });
    await assert.rejects(h.api.request('/business/', { method: 'POST', body: {} }));
    assert.equal(attempts, 1);
  }
});

test('a second CSRF rejection is surfaced rather than retried indefinitely', async () => {
  const h = harness();
  await h.start();
  let attempts = 0;
  h.intercept((send, url, options) => {
    if (url === '/business/') {
      attempts++;
      return csrfFailure();
    }
    return send(url, options);
  });
  await assert.rejects(h.api.request('/business/', { method: 'POST', body: {} }));
  assert.equal(attempts, 2);
});

test('cancelling a write aborts its pending session preflight and sends no business write', async () => {
  const h = harness();
  await h.start();
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  h.intercept(
    (_send, _url, options) =>
      new Promise((_resolve, reject) => {
        entered();
        options.signal.addEventListener('abort', () => reject(options.signal.reason), {
          once: true,
        });
      }),
  );
  const controller = new AbortController();
  const pending = h.api.request('/business/', {
    method: 'POST',
    body: {},
    signal: controller.signal,
  });
  await started;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(h.writes, 0);
});

test('another login during CSRF refresh cancels the old operation instead of submitting it to the new session', async () => {
  const h = harness();
  await h.start();
  let attempts = 0;
  h.intercept((send, url, options) => {
    if (url === '/business/') {
      attempts++;
      h.loginElsewhere();
      return csrfFailure();
    }
    return send(url, options);
  });
  await assert.rejects(h.api.request('/business/', { method: 'POST', body: {} }), {
    name: 'AbortError',
  });
  assert.equal(attempts, 1);
  assert.equal(h.writes, 0);
});

test('the original instance header protects a request whose Cookie changes after the session preflight', async () => {
  const h = harness();
  await h.start();
  let attempts = 0;
  h.intercept((send, url, options) => {
    if (url === '/business/') {
      attempts++;
      assert.equal(options.headers['X-Access-Instance'], 'instance-A');
      h.loginElsewhere();
    }
    return send(url, options);
  });
  await assert.rejects(h.api.request('/business/', { method: 'POST', body: {} }), { status: 403 });
  assert.equal(attempts, 1);
  assert.equal(h.writes, 0);
});

test('an embedded viewer reuses the parent transport and still checks its access session', async () => {
  let attached = 0;
  const transport = {
    productID: defaultProductID,
    origin: 'https://viewer.example',
    state: { path: 'turn' },
    attach() { attached++; },
  };
  const fixture = harness(Promise.resolve(transport));
  let sessions = 0;
  fixture.intercept((send, url, options) => {
    if (url.endsWith('/session/')) sessions++;
    return send(url, options);
  });
  await fixture.start();
  assert.equal(attached, 1);
  assert.equal(sessions, 1);
  fixture.revoke();
  await assert.rejects(fixture.api.request('/business/'), { status: 401 });
});

test('an embedded viewer rejects a parent transport for another identity', async () => {
  for (const identity of [
    { productID: 'other', origin: 'https://viewer.example' },
    { productID: defaultProductID, origin: 'https://other.example' },
  ]) {
    const fixture = harness(Promise.resolve({
      ...identity,
      attach() { assert.fail('must not attach a mismatched transport'); },
    }));
    await assert.rejects(fixture.api.request('/business/'), /viewer transport identity changed/);
  }
});

test('a failed parent connection is reported without creating another transport', async () => {
  const fixture = harness(Promise.reject(new Error('parent connection closed')));
  await assert.rejects(fixture.api.request('/business/'), /parent connection closed/);
});

test('a new login detected by the first preflight prevents sending any old business operation', async () => {
  const h = harness();
  await h.start();
  h.loginElsewhere();
  await assert.rejects(h.api.request('/business/', { method: 'POST', body: {} }), {
    name: 'AbortError',
  });
  assert.equal(h.writes, 0);
});
