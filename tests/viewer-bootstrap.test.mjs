import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectViewer } from '../packages/transport/viewer.js';

for (const rejected of [false, true]) {
  test(`page lease during pending business creation: ${rejected ? 'revocation aborts creation' : 'renewal continues'}`, async (t) => {
    const originals = new Map();
    const replace = (key, value) => {
      originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    };
    let timer;
    let interval;
    let cleared = false;
    let releaseClone;
    let enteredClone;
    const cloning = new Promise((resolve) => {
      enteredClone = resolve;
    });
    const clone = new Promise((_, reject) => {
      releaseClone = reject;
    });
    const stopped = new Error('isolated clone failure');
    const keepalives = [];
    replace('location', new URL('https://edge.example/fixture/webclient/648503340/desk/?transport=turn'));
    replace('addEventListener', () => {});
    replace('removeEventListener', () => {});
    replace('setInterval', (callback, milliseconds) => {
      timer = callback;
      interval = milliseconds;
      return 1;
    });
    replace('clearInterval', () => {
      cleared = true;
    });
    replace('fetch', async (url, options = {}) => {
      if (url.endsWith('/keepalive/')) {
        keepalives.push(options);
        return { status: rejected ? 403 : 204 };
      }
      if (options.method === 'POST') {
        options.signal.addEventListener('abort', () => releaseClone(options.signal.reason), {
          once: true,
        });
        enteredClone();
        return clone;
      }
      return {
        ok: true,
        json: async () => ({ v: 2, data: { csrf_token: 'proof', page_id: 'page' } }),
      };
    });
    t.after(() => {
      releaseClone(stopped);
      for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
    });
    const pending = connectViewer('fixture-brand');
    void pending.catch(() => {});
    await cloning;
    assert.equal(interval, 5000, 'page maintenance must leave time before a clipped lease expires');
    assert.equal(
      typeof timer,
      'function',
      'page lease timer starts too late, after business creation',
    );
    await timer();
    assert.equal(keepalives.length, 1);
    assert.equal(keepalives[0].headers['X-fixture-brand-Viewer-Page'], 'page');
    assert.equal(keepalives[0].headers['X-CSRF-Token'], 'proof');
    if (rejected) await assert.rejects(pending, (error) => error.name === 'AbortError');
    else {
      releaseClone(stopped);
      await assert.rejects(pending, (error) => error === stopped);
    }
    assert.equal(cleared, true, 'failed bootstrap leaked page maintenance');
  });
}
