import assert from 'node:assert/strict';
import test from 'node:test';
import { ByteQueue } from '../packages/transport/byte-queue.js';
import { RemoteHTTP } from '../packages/transport/http.js';
import { RemoteSocket } from '../packages/transport/socket.js';
import { YamuxConnection } from '../packages/transport/yamux.js';
import { connectPreferred } from '../packages/transport/preferred.js';
import { connectPreferredControl } from '../packages/transport/preferred-control.js';
import { DrainPoller } from '../packages/transport/drain-poller.js';
import { ResumableCarrier } from '../packages/transport/resume.js';

const context = {
  origin: 'https://example.test',
  pathPrefix: '/product/webclient/',
  sessionID: 'session',
  generation: '1',
  capability: 'files',
  targetID: 'target',
};

test('tiny queued response pieces share bounded storage and retain their content', () => {
  const queue = new ByteQueue(65536);
  for (let index = 0; index < 65536; index++) queue.push(Uint8Array.of(index % 251));
  assert.equal(queue.length, 4);
  assert.equal(queue.byteLength, 65536);
  assert.throws(() => queue.push(Uint8Array.of(1)), /exceeded/);
  const first = queue.shift();
  for (let index = 0; index < first.length; index++) assert.equal(first[index], index % 251);
  queue.push(new Uint8Array(16384).fill(9));
  assert.equal(first[0], 0);
  queue.clear();
  assert.equal(queue.byteLength, 0);
});

test('slow HTTP readers receive coalesced body chunks without losing receive credit', async () => {
  const mux = new YamuxConnection(() => true, { autoConsume: false });
  const http = new RemoteHTTP(mux, context);
  const pending = http.request('/product/webclient/file');
  const [stream] = mux.streams.values();
  stream._onFrame(0, new TextEncoder().encode('HTTP/1.1 200 OK\r\nContent-Length: 65536\r\n\r\n'));
  const response = await pending;
  for (let index = 0; index < 65536; index++) stream._onFrame(0, Uint8Array.of(index % 251));
  const reader = response.body.getReader();
  let count = 0;
  let bytes = 0;
  for (;;) {
    const result = await reader.read();
    if (result.done) break;
    count++;
    for (const value of result.value) assert.equal(value, bytes++ % 251);
  }
  assert.equal(count, 4);
  assert.equal(bytes, 65536);
  assert.equal(stream.pendingReceived, 0);
  mux._close();
});

function socketFixture(
  stream = { writeAsync: async () => {}, consume() {}, reset() {}, closeWrite() {} },
) {
  const socket = new RemoteSocket(
    { context, header: () => ({ kind: 'http' }), mux: { openStream: () => stream } },
    'wss://example.test/product/webclient/socket',
  );
  socket.readyState = 1;
  return socket;
}

function closeEvents(t) {
  if (globalThis.CloseEvent) return;
  globalThis.CloseEvent = class extends Event {
    constructor(type, values) {
      super(type);
      Object.assign(this, values);
    }
  };
  t.after(() => {
    delete globalThis.CloseEvent;
  });
}

test('empty WebSocket messages cannot create an unbounded promise queue', async () => {
  const socket = socketFixture();
  for (let index = 0; index < 1024; index++) socket.send('');
  assert.throws(() => socket.send(''), /queue limit/);
  await socket._sendChain;
  assert.equal(socket._applicationMessages, 0);
  assert.equal(socket.bufferedAmount, 0);
});

test('wire queue saturation retires the socket and discards retained frames', async (t) => {
  closeEvents(t);
  const socket = socketFixture();
  for (let index = 0; index < 1025; index++) socket._driver.io.emit('data', Uint8Array.of(1));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(socket.readyState, 3);
  assert.equal(socket._wire.length, 0);
  assert.equal(socket.bufferedAmount, 0);
});

test('a completed in-flight write cannot make closed-socket accounting negative', async (t) => {
  closeEvents(t);
  let finish;
  const stream = { writeAsync: async () => {}, consume() {}, reset() {}, closeWrite() {} };
  const socket = socketFixture(stream);
  await socket._header;
  stream.writeAsync = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  socket._wire.push(new Uint8Array(10));
  socket._wireBytes = 10;
  const draining = socket._drain();
  await new Promise((resolve) => setImmediate(resolve));
  socket._finish(1006, '', false);
  finish();
  await draining;
  assert.equal(socket.bufferedAmount, 0);
});

test('drain polling coalesces wakeups, backs off and resets after progress', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(Math, 'random', () => 1);
  let polls = 0;
  const poller = new DrainPoller(() => {
    polls++;
    poller.wait();
  });
  for (let index = 0; index < 100; index++) poller.wait();
  t.mock.timers.tick(3);
  assert.equal(polls, 0);
  t.mock.timers.tick(1);
  assert.equal(polls, 1);
  t.mock.timers.tick(7);
  assert.equal(polls, 1);
  t.mock.timers.tick(1);
  assert.equal(polls, 2);
  poller.reset();
  t.mock.timers.tick(1000);
  assert.equal(polls, 2);
  poller.wait();
  t.mock.timers.tick(4);
  assert.equal(polls, 3);
  poller.reset();
});

test('resumable frames are admitted before serialization and replay after unblocking', () => {
  let writable = false;
  const frames = [];
  const carrier = new ResumableCarrier(
    () => {},
    () => {},
  );
  const link = carrier.attach(
    (frame) => {
      frames.push(frame);
      return true;
    },
    { canSend: () => writable },
  );
  carrier.write(Uint8Array.of(1, 2, 3));
  for (let index = 0; index < 100; index++) link.flush();
  assert.equal(frames.length, 0);
  writable = true;
  link.flush();
  assert.equal(frames.length, 2);
  assert.deepEqual([...frames[1].subarray(11)], [1, 2, 3]);
  carrier.close();
});

test('yamux preflight backpressure retains data without publishing a frame', () => {
  let writable = true;
  const frames = [];
  const mux = new YamuxConnection(
    (frame) => {
      frames.push(frame);
      return true;
    },
    { canSendFrame: () => writable },
  );
  const stream = mux.openStream();
  writable = false;
  stream.write(Uint8Array.of(1, 2, 3));
  assert.equal(frames.length, 1);
  assert.equal(stream.sendBufferLen, 3);
  assert.equal(mux.closed, false);
  writable = true;
  mux.resumeWrites();
  assert.deepEqual([...frames[1].subarray(12)], [1, 2, 3]);
  assert.equal(stream.sendBufferLen, 0);
  mux._close();
});

test('a throwing link close still disposes its prepared authorization', async () => {
  let disposed = false;
  await assert.rejects(
    connectPreferred({
      context,
      policy: { allowTURN: false, allowWSS: false },
      prepare: async () => ({
        context,
        dispose: async () => {
          disposed = true;
        },
      }),
      dial: async () => ({
        selectedPair: async () => {
          throw new Error('pair failed');
        },
        close() {
          throw new Error('close failed');
        },
      }),
    }),
    (error) => error instanceof AggregateError && error.cause.message === 'pair failed',
  );
  assert.equal(disposed, true);
});

test('late preparation cannot replace the selected control or its lease owner', async () => {
  const sockets = [];
  const maintained = [];
  const disposed = [];
  let completeOld;
  const keepAlive = setTimeout(() => {}, 2000);
  class Socket extends EventTarget {
    protocol = 'raccess.signal.v2';
    readyState = 1;
    bufferedAmount = 0;
    send(text) {
      const message = JSON.parse(text);
      queueMicrotask(() =>
        this.dispatchEvent(
          new MessageEvent('message', {
            data: JSON.stringify({ ...message, type: 'relay_ready' }),
          }),
        ),
      );
    }
    close() {
      this.readyState = 3;
    }
  }
  try {
    const link = await connectPreferredControl({
      context,
      policy: { allowTURN: false, allowWSS: true },
      timeoutMs: 200,
      prepare: async (path) => {
        const generation = path === 'stun' ? '1' : '2';
        const approved = {
          context: { ...context, generation },
          connectionGeneration: '1',
          session: { id: generation },
          dispose: async () => disposed.push(generation),
        };
        if (path === 'stun')
          await new Promise((resolve) => {
            completeOld = resolve;
          });
        return approved;
      },
      openSignal: async () => {
        const socket = new Socket();
        sockets.push(socket);
        return socket;
      },
      onControl: (control, approved) => maintained.push(approved.context.generation),
      dial: async () => ({
        selectedPair: async () => ({ local: 'websocket', remote: 'websocket' }),
        close() {},
      }),
    });
    completeOld();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(maintained, ['2']);
    assert.equal(sockets.length, 1);
    assert.equal(sockets[0].readyState, 1);
    assert.equal(link.session.id, '2');
    assert.deepEqual(disposed, ['1']);
    await link.close();
    assert.deepEqual(disposed, ['1', '2']);
  } finally {
    clearTimeout(keepAlive);
  }
});
