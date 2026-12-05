import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { launchFixture } from './fixture-process.mjs';

test('hung fixture wait is aborted and cleanup waits for actual process close', { timeout: 5000 }, async () => {
  const fixture = launchFixture(process.execPath, { args: ['-e', 'setInterval(()=>{},1000)'], budgetMs: 100 });
  try {
    await assert.rejects(once(fixture.child.stdout, 'data', { signal: fixture.signal }), { name: 'AbortError' });
  } finally { await fixture.finish(false); }
  assert.ok(fixture.child.exitCode !== null || fixture.child.signalCode !== null);
  assert.equal(fixture.child.stdout.destroyed, true);
});

test('early child exit cancels protocol wait and is still reaped', { timeout: 5000 }, async () => {
  const fixture = launchFixture(process.execPath, { args: ['-e', 'process.exit(7)'] });
  try {
    await assert.rejects(once(fixture.child.stdout, 'data', { signal: fixture.signal }), { name: 'AbortError' });
  } finally { assert.deepEqual(await fixture.finish(false), [7, null]); }
});

test('successful child exit is checked without unnecessary termination', { timeout: 5000 }, async () => {
  const fixture = launchFixture(process.execPath, { args: ['-e', 'process.stdout.write("ready\\n")'] });
  await once(fixture.child.stdout, 'data', { signal: fixture.signal });
  assert.deepEqual(await fixture.finish(true), [0, null]);
  assert.equal(fixture.child.killed, false);
});
