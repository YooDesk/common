import { test } from 'node:test';
import assert from 'node:assert/strict';
import { turnRendererJob, installTurnCleanup } from './turn-fixture-lifecycle.mjs';

test('TURN renderer receives only needed fields and never reads the host cookie token', () => {
  const job = {
    initial: { session_id: 'fixture-session' },
    csrf: 'fixture-csrf',
    backend: 'http://127.0.0.1:1',
    download_sha256: 'fixed',
    turn_ip: '127.0.0.1',
    business_first: true,
    get token() {
      throw new Error('HttpOnly cookie token accessed');
    },
    extra: 'host-only-sentinel',
    spki: 'host-only-pin',
  };
  const renderer = turnRendererJob(job);
  assert.deepEqual(Object.keys(renderer).sort(), [
    'backend',
    'business_first',
    'csrf',
    'download_sha256',
    'initial',
    'turn_ip',
  ]);
  assert.equal(JSON.stringify(renderer).includes('host-only'), false);
});

test('cleanup waits maintenance and tries every close and release despite earlier failure', async () => {
  installTurnCleanup();
  const previous = globalThis.location;
  globalThis.location = { origin: 'https://fixture.example.test' };
  try {
    const events = [];
    let finished;
    const maintenance = new Promise((resolve) => {
      finished = resolve;
    });
    const close = (name, fail = false) => ({
      close: async () => {
        events.push(name);
        if (fail) throw new Error('private raw failure');
      },
    });
    const session = { session_id: 'fixture-session', lease_version: '2' };
    const status = await globalThis.__cleanupTurnFixture({
      sdk: {
        releaseSession: async (options) => {
          events.push('release');
          assert.equal(options.session, session);
          assert.equal(options.csrfToken, 'fixture-csrf');
        },
      },
      session,
      csrf: 'fixture-csrf',
      maintenance,
      stopMaintenance: {
        abort: () => {
          events.push('stop');
          finished();
        },
      },
      socket: close('socket', true),
      link: close('link', true),
      control: close('control'),
      signal: close('signal'),
    });
    assert.deepEqual(events, ['stop', 'socket', 'link', 'control', 'signal', 'release']);
    assert.deepEqual(status.failed, ['socket', 'link']);
    assert.equal(status.releaseRequestSucceeded, true);
    assert.equal(JSON.stringify(status).includes('private raw failure'), false);
  } finally {
    globalThis.location = previous;
    delete globalThis.__cleanupTurnFixture;
  }
});

test('partial initialization still releases known session and records failed release', async () => {
  installTurnCleanup();
  const previous = globalThis.location;
  globalThis.location = { origin: 'https://fixture.example.test' };
  try {
    const status = await globalThis.__cleanupTurnFixture({
      sdk: {
        releaseSession: async () => {
          throw new Error('private details');
        },
      },
      session: { session_id: 'fixture' },
    });
    assert.deepEqual(status, {
      failed: ['release'],
      releaseAttempted: true,
      releaseRequestSucceeded: false,
    });
  } finally {
    globalThis.location = previous;
    delete globalThis.__cleanupTurnFixture;
  }
});
