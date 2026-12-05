import { test } from 'node:test';
import assert from 'node:assert/strict';
import { remoteDiagnostics } from './remote-diagnostics.mjs';

test('remote diagnostics bound hostile traces and never retain arbitrary text', () => {
  const diagnostics = remoteDiagnostics();
  const secret = 'fixture-secret-grant';
  for (let i = 0; i < 10000; i++) {
    diagnostics.console('error', secret);
    diagnostics.console('info', 'resume-step:probe-failed:Error:' + secret);
    diagnostics.console('info', 'resume-step:initial-bound');
    diagnostics.pageError();
    diagnostics.created(String(i), `wss://example.test/${secret}/signal/?token=${secret}`);
    diagnostics.handshake(String(i), 101);
    diagnostics.fault({ type: secret + i, payload: { negotiation_generation: secret + i } });
  }
  const snapshot = diagnostics.snapshot();
  assert.equal(snapshot.resumeSteps.length, 64);
  assert.equal(snapshot.socketHandshakes.length, 64);
  assert.equal(snapshot.trackedSockets, 64);
  assert.equal(snapshot.untrackedSockets, 9936);
  assert.equal(snapshot.socketErrors, 10000);
  assert.equal(snapshot.pageErrors, 10000);
  assert.deepEqual(snapshot.faultMessages, { 'other/other': 10000 });
  assert.equal(JSON.stringify(snapshot).includes(secret), false);
});

test('closed sockets release tracking and snapshots cannot extend retained traces', () => {
  const diagnostics = remoteDiagnostics();
  for (let i = 0; i < 1000; i++) {
    diagnostics.created(String(i), 'wss://example.test/relay/');
    diagnostics.handshake(String(i), 101);
    diagnostics.closed(String(i));
  }
  diagnostics.console('info', 'resume-step:switch-turn');
  diagnostics.console('info', 'resume-step:probe-failed');
  diagnostics.fault({ type: 'answer', payload: { negotiation_generation: '2' } });
  const snapshot = diagnostics.snapshot();
  assert.equal(snapshot.trackedSockets, 0);
  assert.equal(snapshot.untrackedSockets, 0);
  assert.deepEqual(snapshot.resumeSteps, ['switch-turn', 'probe-failed']);
  snapshot.resumeSteps.push('injected');
  snapshot.faultMessages.extra = 1;
  assert.equal(diagnostics.snapshot().resumeSteps.length, 2);
  assert.deepEqual(diagnostics.snapshot().faultMessages, { 'answer/2': 1 });
});
