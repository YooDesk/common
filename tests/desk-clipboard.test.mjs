import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';

const source = await readFile(
  new URL('../packages/desk/desk-clipboard.js', import.meta.url),
  'utf8',
);

test('Desk factories from two brands share a window without replacing each other', async () => {
  const families = ['chat', 'clipboard', 'extensions', 'files'];
  const scripts = await Promise.all(families.map((family) => readFile(
    new URL(`../packages/desk/desk-${family}.js`, import.meta.url), 'utf8',
  )));
  const window = {};
  const dataset = { productId: 'first-brand' };
  const context = vm.createContext({ window, document: { documentElement: { dataset } } });
  for (const script of scripts) vm.runInContext(script, context);
  const first = { ...window };
  dataset.productId = 'second-brand';
  for (const script of scripts) vm.runInContext(script, context);
  assert.equal(Object.keys(window).length, 8);
  for (const family of families) {
    assert.equal(typeof window[`first-brand-desk-${family}`], 'function');
    assert.equal(window[`first-brand-desk-${family}`], first[`first-brand-desk-${family}`]);
    assert.equal(typeof window[`second-brand-desk-${family}`], 'function');
  }
});

function clipboardFrame(text) {
  const bytes = text === undefined ? new Uint8Array() : new TextEncoder().encode(text);
  const frame = new Uint8Array(16 + bytes.length);
  frame.set([89, 68, 67, 49]);
  new DataView(frame.buffer).setUint32(4, text === undefined ? 0 : 1, true);
  frame.set(bytes, 16);
  return new ReadableStream({start(controller) { controller.enqueue(frame); controller.close(); }});
}
function fixture({
  readonly = false,
  read = undefined,
  readItems = undefined,
  write = undefined,
  request = undefined,
} = {}) {
  const value = {
    local: 'local-start',
    remote: 'remote-start',
    seen: undefined,
    posts: [],
    inputs: [],
    errors: [],
    hidden: false,
  };
  const state = {
    sessionId: 'first',
    readonly,
    capabilities: { clipboard_read: true, clipboard_write: true },
  };
  const window = { addEventListener() {} };
  const document = {
    documentElement: {dataset: {productId: 'fixture-brand'}},
    get hidden() {
      return value.hidden;
    },
    hasFocus: () => !value.hidden,
    addEventListener() {},
  };
  const navigator = {
    clipboard: {
      read: readItems,
      readText: read || (async () => value.local),
      writeText:
        write ||
        (async (text) => {
          value.local = text;
        }),
    },
  };
  const context = vm.createContext({
    window,
    document,
    navigator,
    crypto: webcrypto,
    TextEncoder,
    TextDecoder,
    AbortController,
    Uint8Array,
    Uint8ClampedArray,
    setTimeout,
    clearTimeout,
    btoa,
    atob,
  });
  vm.runInContext(source, context);
  const api = window['fixture-brand-desk-clipboard']({
    state,
    api: '/desk/api',
    say: (message) => value.errors.push(message),
    sendInputBatch: async (bodies) => value.inputs.push(...bodies),
    request:
      request ||
      (async (method, url, body) => {
        if (method === 'POST') {
          value.posts.push({ url, body });
          assert(body instanceof Uint8Array);
          value.remote = new TextDecoder().decode(body.subarray(16));
          return { applied: true };
        }
        if (value.remote === value.seen) return clipboardFrame();
        value.seen = value.remote;
        return clipboardFrame(value.remote);
      }),
  });
  return { api, state, value, window };
}

test('automatic clipboard transfers both ways without sending its own echo', async () => {
  const f = fixture();
  try {
    f.api.start();
    await f.api.sync();
    assert.equal(f.value.remote, 'local-start');
    f.value.local = 'copied-locally';
    await f.api.sync();
    assert.equal(f.value.remote, 'copied-locally');
    f.value.remote = 'copied-remotely';
    await f.api.sync();
    assert.equal(f.value.local, 'copied-remotely');
    const posts = f.value.posts.length;
    await f.api.sync();
    await f.api.sync();
    assert.equal(f.value.posts.length, posts);
    f.value.local = '';
    await f.api.sync();
    assert.equal(f.value.remote, '');
  } finally {
    f.api.stop();
  }
});

test('Chromium empty format items clear a previously synchronized clipboard', async () => {
  let empty = false;
  const f = fixture({
    readItems: async () =>
      empty
        ? [{ types: [] }]
        : [{ types: ['text/plain'], getType: async () => ({ text: async () => 'local-start' }) }],
  });
  try {
    f.api.start();
    await f.api.sync();
    empty = true;
    await f.api.sync();
    assert.equal(f.value.remote, '');
  } finally {
    f.api.stop();
  }
});

test('a new local copy immediately after remote synchronization is never swallowed as an echo', async () => {
  let replaceAfterWrite = false;
  const f = fixture({
    readItems: async () => [
      { types: ['text/plain'], getType: async () => ({ text: async () => f.value.local }) },
    ],
    write: async (text) => {
      f.value.local = replaceAfterWrite ? 'new-copy-after-remote-write' : text;
    },
  });
  try {
    f.api.start();
    await f.api.sync();
    replaceAfterWrite = true;
    f.value.remote = 'copied-remotely';
    await f.api.sync();
    await f.api.sync();
    assert.equal(f.value.remote, 'new-copy-after-remote-write');
  } finally {
    f.api.stop();
  }
});

test('readonly and background viewers never upload or write the local clipboard while hidden', async () => {
  const f = fixture({ readonly: true });
  try {
    f.api.start();
    await f.api.sync();
    assert.equal(f.value.local, 'remote-start');
    assert.equal(f.value.posts.length, 0);
    f.value.hidden = true;
    f.value.remote = 'changed-in-background';
    await f.api.sync();
    assert.equal(f.value.local, 'remote-start');
    f.value.hidden = false;
    await f.api.sync();
    assert.equal(f.value.local, 'changed-in-background');
    assert.equal(f.value.posts.length, 0);
  } finally {
    f.api.stop();
  }
});

test('failed local writes retain the remote content for a later permitted attempt', async () => {
  let blocked = true;
  const f = fixture({
    readonly: true,
    write: async (text) => {
      if (blocked) throw new Error('permission denied');
      f.value.local = text;
    },
  });
  try {
    f.api.start();
    await f.api.sync();
    assert.equal(f.window['fixture-brand-desk-diagnostics'].clipboardSync.state, 'blocked');
    assert.equal(f.value.local, 'local-start');
    blocked = false;
    await f.api.sync();
    assert.equal(f.value.local, 'remote-start');
    assert.equal(f.window['fixture-brand-desk-diagnostics'].clipboardSync.state, 'active');
  } finally {
    f.api.stop();
  }
});

test('an old asynchronous clipboard read cannot upload into a new session', async () => {
  let resolveRead;
  let first = true;
  const pending = new Promise((resolve) => {
    resolveRead = resolve;
  });
  const f = fixture({
    read: async () => {
      if (first) {
        first = false;
        return pending;
      }
      return 'new-session-value';
    },
  });
  try {
    f.api.start();
    const old = f.api.sync();
    f.api.stop();
    f.state.sessionId = 'second';
    f.api.start();
    await f.api.sync();
    resolveRead('old-session-value');
    await old;
    assert.equal(f.value.remote, 'new-session-value');
    assert(f.value.posts.every((post) => post.url.includes('/second/')));
  } finally {
    f.api.stop();
  }
});

test('paste uses the target platform modifier and honors the current shortcut callback', async () => {
  for (const [os, modifier] of [['windows', 4], ['linux', 4], ['macos', 18]]) {
    const f = fixture();
    f.state.platform = {os};
    try {
      f.api.start();
      await f.api.sync();
      await f.api.paste();
      assert.deepEqual(f.value.inputs.map(input => [input.control || input.layout, input.down]),
        [[modifier, true], ['v', true], ['v', false], [modifier, false]]);
      f.value.inputs.length = 0;
      await f.api.paste(() => [{control: 18, down: true}, {control: 18, down: false}]);
      assert.deepEqual(f.value.inputs.map(input => [input.control, input.down]), [[18, true], [18, false]]);
    } finally {
      f.api.stop();
    }
  }
});

test('paste sends complete keys after synchronization and sends nothing after a failed upload', async () => {
  const f = fixture();
  try {
    f.api.start();
    await f.api.sync();
    f.value.local = 'for-paste';
    await f.api.paste();
    assert.equal(f.value.remote, 'for-paste');
    assert.deepEqual(
      f.value.inputs.map((input) => [input.control || input.layout, input.down]),
      [
        [4, true],
        ['v', true],
        ['v', false],
        [4, false],
      ],
    );
    f.value.remote = 'host-copy';
    f.api.copiedRemote();
    await f.api.sync('remote');
    await f.api.paste();
    assert.equal(f.value.remote, 'host-copy');
  } finally {
    f.api.stop();
  }
  const denied = fixture({
    request: async (method) => {
      if (method === 'POST') throw new Error('write rejected');
      return clipboardFrame();
    },
  });
  try {
    denied.api.start();
    await denied.api.sync();
    await denied.api.paste();
    assert.equal(denied.value.inputs.length, 0);
  } finally {
    denied.api.stop();
  }
});
