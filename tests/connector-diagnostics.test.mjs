import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { connectorDiagnostics } from './connector-diagnostics.mjs';

test('Connector QA counts errors across pages without reading raw errors or response bodies', () => {
  const diagnostics = connectorDiagnostics();
  const local = new EventEmitter(), viewer = new EventEmitter();
  diagnostics.observeContext(local, 'http://127.0.0.1:1234/');
  diagnostics.observeContext(viewer);
  const page = new EventEmitter(), guest = new EventEmitter();
  local.emit('page', page); viewer.emit('page', guest);
  const secret = { get message() { throw new Error('fixture-secret must not be read'); } };
  const response = (url, status, method) => ({
    url: () => url, status: () => status, request: () => ({ method: () => method }),
    json() { throw new Error('untrusted diagnostic body must not be read'); },
  });
  for (let i = 0; i < 10000; i++) {
    page.emit('pageerror', secret); guest.emit('pageerror', secret);
    guest.emit('requestfailed', secret);
    page.emit('response', response('http://127.0.0.1:1234/private?fixture-secret', 503, 'POST'));
    guest.emit('response', response('https://viewer.test/private', 401, 'fixture-secret'));
  }
  // Similar prefix is a different authority and must not be a local error.
  page.emit('response', response('http://127.0.0.1:12345/', 503, 'GET'));
  const snapshot = diagnostics.snapshot();
  assert.equal(snapshot.pageErrors, 20000);
  assert.equal(snapshot.localErrors, 10000);
  assert.equal(snapshot.requestFailures, 10000);
  assert.equal(snapshot.responses.length, 64);
  assert.equal(JSON.stringify(snapshot).includes('fixture-secret'), false);
  snapshot.responses[0].method = 'injected';
  assert.equal(diagnostics.snapshot().responses[0].method, 'POST');
});
