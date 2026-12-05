import assert from 'node:assert/strict';
import test from 'node:test';
import { textClipboard } from '../packages/viewer/clipboard.js';

function fixture() {
  const state = {
    session: {},
    enabled: true,
    focused: true,
    local: 'local',
    sent: [],
    writes: [],
    keys: 0,
    errors: [],
  };
  const clipboard = {
    readText: async () => state.local,
    writeText: async (text) => {
      state.local = text;
      state.writes.push(text);
    },
  };
  const sync = textClipboard({
    session: () => state.session,
    enabled: () => state.enabled,
    focused: () => state.focused,
    clipboard,
    send: async (text) => {
      state.sent.push(text);
    },
    report: (e) => state.errors.push(e),
  });
  return { state, clipboard, sync };
}
test('automatically synchronizes both directions without echoes, including empty content', async () => {
  const { state, sync } = fixture();
  await sync.sync();
  assert.deepEqual(state.sent, ['local']);
  sync.receive('remote');
  await sync.sync();
  assert.equal(state.local, 'remote');
  await sync.sync();
  assert.deepEqual(state.sent, ['local']);
  state.local = '';
  await sync.sync();
  assert.deepEqual(state.sent, ['local', '']);
  sync.receive('');
  await sync.sync();
  assert.equal(state.local, '');
});
test('readonly and background sessions neither read nor write clipboard', async () => {
  const { state, sync } = fixture();
  state.enabled = false;
  sync.receive('remote');
  await sync.sync();
  assert.deepEqual(state.sent, []);
  assert.deepEqual(state.writes, []);
  state.enabled = true;
  state.focused = false;
  sync.receive('remote');
  await sync.sync();
  assert.deepEqual(state.writes, []);
  state.focused = true;
  await sync.sync();
  assert.equal(state.local, 'remote');
});
test('old reads cannot cross reconnect or a remote copy', async () => {
  const { state, clipboard, sync } = fixture();
  let resolve;
  clipboard.readText = () =>
    new Promise((r) => {
      resolve = r;
    });
  const read = sync.sync();
  state.session = {};
  sync.reset();
  resolve('stale');
  await read;
  assert.deepEqual(state.sent, []);
  const next = sync.sync();
  sync.receive('remote');
  resolve('old-local');
  await next;
  await sync.sync();
  assert.deepEqual(state.sent, []);
  assert.equal(state.local, 'remote');
});
test('paste waits for upload and never emits keys on failure or into a new session', async () => {
  const { state, clipboard, sync } = fixture();
  clipboard.readText = async () => {
    throw Error('permission denied');
  };
  await sync.paste(() => state.keys++);
  assert.equal(state.keys, 0);
  await sync.paste(() => state.keys++, 'native-paste');
  assert.equal(state.keys, 1);
  assert.deepEqual(state.sent, ['native-paste']);
  let resolve;
  clipboard.readText = () =>
    new Promise((r) => {
      resolve = r;
    });
  const work = sync.paste(() => state.keys++);
  state.session = {};
  sync.reset();
  resolve('stale');
  await work;
  assert.equal(state.keys, 1);
});
test('read denial does not block incoming copies; denied writes remain pending for a focus retry', async () => {
  const { state, clipboard, sync } = fixture();
  clipboard.readText = async () => {
    throw Error('denied');
  };
  await sync.sync();
  sync.receive('remote');
  await sync.sync();
  assert.equal(state.local, 'remote');
  clipboard.writeText = async () => {
    throw Error('write denied');
  };
  sync.receive('retry');
  await sync.sync();
  clipboard.writeText = async (text) => {
    state.local = text;
  };
  sync.wake();
  await sync.sync();
  assert.equal(state.local, 'retry');
});
test('copy gesture invalidates an in-flight local read', async () => {
  const { state, clipboard, sync } = fixture();
  let resolve;
  clipboard.readText = () =>
    new Promise((r) => {
      resolve = r;
    });
  const work = sync.sync();
  sync.copiedRemote();
  resolve('old');
  await work;
  assert.deepEqual(state.sent, []);
});
