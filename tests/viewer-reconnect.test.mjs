import test from 'node:test';
import assert from 'node:assert/strict';
import { autoReconnect } from '../packages/viewer/reconnect.js';
test('retries once per session with bounded backoff and cancels on explicit close', () => {
  let current,
    delay,
    count = 0;
  const cleared = [];
  const retry = autoReconnect({
    connect: () => count++,
    timer: (fn, ms) => {
      current = fn;
      delay = ms;
      return fn;
    },
    clear: (id) => cleared.push(id),
  });
  retry.retry();
  assert.equal(current, undefined);
  retry.start();
  retry.retry();
  assert.equal(delay, 1000);
  const first = current;
  retry.retry();
  assert.equal(current, first);
  first();
  assert.equal(count, 1);
  retry.retry();
  assert.equal(delay, 2000);
  current();
  for (let i = 0; i < 12; i++) {
    retry.retry();
    assert.ok(delay <= 15000);
    current();
  }
  retry.ready();
  retry.retry();
  assert.equal(delay, 1000);
  const pending = current;
  retry.stop();
  pending();
  assert.equal(count, 14);
  assert.ok(cleared.includes(pending));
});
