import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';
const source = await readFile(new URL('../packages/desk/app.js', import.meta.url), 'utf8');
const start = source.indexOf('  var keyboardLockVersion =');
const end = source.indexOf('  canvas.tabIndex =', start);
assert(start > 0 && end > start);
function fixture(lock = async () => {}) {
  const canvas = {},
    diagnostic = {},
    button = {},
    calls = [],
    errors = [];
  const state = {
    sessionId: 's',
    inputVersion: 0,
    readonly: false,
    modePending: false,
    capabilities: { keyboard: true },
  };
  const document = {
    fullscreenElement: {},
    activeElement: canvas,
    hidden: false,
    focused: true,
    hasFocus() {
      return this.focused;
    },
    addEventListener() {},
  };
  const context = vm.createContext({productId:'fixture-brand',
    state,
    document,
    canvas,
    window: { 'fixture-brand-desk-diagnostics': diagnostic, addEventListener() {} },
    navigator: {
      keyboard: {
        lock: async (...args) => {
          calls.push(args);
          await lock();
        },
        unlock() {
          calls.push('unlock');
        },
      },
    },
    el: () => button,
    say: (message) => errors.push(message),
    queueMicrotask,
  });
  vm.runInContext(source.slice(start, end), context);
  return {
    context,
    state,
    document,
    diagnostic,
    button,
    calls,
    errors,
    async update() {
      context.updateKeyboardLock();
      await context.keyboardLockTail;
    },
  };
}
test('full screen control locks every available key and releases on view, focus loss, fullscreen exit and disconnect', async () => {
  const f = fixture();
  await f.update();
  assert.equal(f.diagnostic.keyboardLocked, true);
  assert.deepEqual(f.calls[1], []);
  const count = f.calls.length;
  await f.update();
  assert.equal(f.calls.length, count);
  for (const [disable, enable] of [
    [() => (f.state.readonly = true), () => (f.state.readonly = false)],
    [() => (f.state.modePending = true), () => (f.state.modePending = false)],
    [() => (f.document.focused = false), () => (f.document.focused = true)],
    [() => (f.document.activeElement = {}), () => (f.document.activeElement = f.context.canvas)],
    [() => (f.document.fullscreenElement = null), () => (f.document.fullscreenElement = {})],
    [() => (f.state.sessionId = null), () => (f.state.sessionId = 'new')],
  ]) {
    disable();
    await f.update();
    assert.equal(f.diagnostic.keyboardLocked, false);
    enable();
    await f.update();
    assert.equal(f.diagnostic.keyboardLocked, true);
  }
});
test('late permission completion unlocks before a newer session may lock', async () => {
  let resolve;
  const gate = new Promise((r) => (resolve = r));
  const f = fixture(() => gate);
  f.context.updateKeyboardLock();
  await Promise.resolve();
  f.state.sessionId = null;
  f.context.updateKeyboardLock();
  f.state.sessionId = 'new';
  f.state.inputVersion++;
  f.context.updateKeyboardLock();
  resolve();
  await f.context.keyboardLockTail;
  assert.equal(f.diagnostic.keyboardLocked, true);
  const locks = f.calls.map((c, i) => (Array.isArray(c) ? i : -1)).filter((i) => i >= 0);
  assert.equal(locks.length, 2);
  assert.equal(f.calls[locks[1] - 1], 'unlock');
});
test('permission denial is visible and unsupported browsers never claim success', async () => {
  const f = fixture(async () => {
    throw new Error('permission denied');
  });
  await f.update();
  assert.equal(f.diagnostic.keyboardLocked, false);
  assert.equal(f.diagnostic.keyboardLockError, 'permission denied');
  assert.equal(f.errors.length, 1);
  const g = fixture();
  delete g.context.navigator.keyboard;
  await g.update();
  assert.equal(g.diagnostic.keyboardLockSupported, false);
  assert.equal(g.diagnostic.keyboardLocked, false);
  assert.equal(g.calls.length, 0);
});
