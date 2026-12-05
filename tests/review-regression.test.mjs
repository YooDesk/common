import assert from 'node:assert/strict';
import test from 'node:test';
import { installShim } from '../packages/transport/shim.js';
import { YamuxConnection, YAMUX } from '../packages/transport/yamux.js';
import { RemoteHTTP } from '../packages/transport/http.js';
import { ResumableCarrier } from '../packages/transport/resume.js';

test('an old shim remover cannot unregister its replacement', () => {
  const global = { fetch() {}, WebSocket: class {} };
  const link = { http: { context: { origin: 'https://example.test', pathPrefix: '/product/webclient/' } } };
  const first = installShim(link, { global });
  first();
  const second = installShim(link, { global });
  first();
  assert.throws(() => installShim(link, { global }), /already installed/);
  second();
  installShim(link, { global })();
});

test('cancelling an unread response after both FINs refunds shared credit once', () => {
  const mux = new YamuxConnection(() => true, { autoConsume: false });
  const budget = mux.spareReceiveCredit;
  const stream = mux.openStream();
  stream._onFrame(0, new Uint8Array(65536));
  stream.consume(65536);
  stream._onFrame(0, new Uint8Array(65536));
  stream.closeWrite();
  stream._onFrame(YAMUX.FLAG_FIN, new Uint8Array());
  assert.equal(mux.spareReceiveCredit, 0);
  stream.reset();
  stream.reset();
  assert.equal(mux.spareReceiveCredit, budget);
});

function frame(tag, flags, stream, length, payload = new Uint8Array()) {
  const wire = new Uint8Array(12 + payload.length);
  const view = new DataView(wire.buffer);
  wire[1] = tag;
  view.setUint16(2, flags);
  view.setUint32(4, stream);
  view.setUint32(8, length);
  wire.set(payload, 12);
  return wire;
}

test('fragmented frames preserve retained payloads when the parser buffer is reused', () => {
  const mux = new YamuxConnection(() => true);
  const stream = mux.openStream();
  const received = [];
  stream.onData = (bytes) => received.push(bytes);
  const wire = frame(0, 0, stream.id, 8192, new Uint8Array(8192).fill(7));
  let allocations = 0;
  let previous = mux.recvBuf;
  for (const byte of wire) {
    mux.feed(Uint8Array.of(byte));
    if (previous !== mux.recvBuf) allocations++;
    previous = mux.recvBuf;
  }
  assert(allocations < 8);
  mux.feed(frame(0, 0, stream.id, 8192, new Uint8Array(8192).fill(9)));
  assert.equal(received.length, 2);
  assert(received[0].every((byte) => byte === 7));
  assert(received[1].every((byte) => byte === 9));
});

test('peer stream IDs and initial credit cannot overwrite or overflow local streams', () => {
  for (const tag of [0, 1]) {
    for (const id of [0, 1, 3]) {
      const mux = new YamuxConnection(() => true);
      mux.openStream();
      mux.feed(frame(tag, YAMUX.FLAG_SYN, id, 0));
      assert.equal(mux.closed, true);
    }
  }
  const mux = new YamuxConnection(() => true);
  mux.feed(frame(1, YAMUX.FLAG_SYN, 2, 0xffffffff));
  assert.equal(mux.closed, true);
});

test('a WindowUpdate reset retires its stream without granting credit', () => {
  const mux = new YamuxConnection(() => true);
  const stream = mux.openStream();
  const credit = stream.sendWindow;
  mux.feed(frame(1, YAMUX.FLAG_RST, stream.id, 500));
  assert.equal(stream.closed, true);
  assert.equal(stream.sendWindow, credit);
  assert.equal(mux.streams.has(stream.id), false);
  assert.equal(mux.closed, false);
});

test('terminal transport cancellation stops a pending upload after the response finishes', async () => {
  const mux = new YamuxConnection(() => true, { autoConsume: false });
  const http = new RemoteHTTP(mux, {
    origin: 'https://example.test', pathPrefix: '/product/webclient/',
    sessionID: 'session', generation: '1', capability: 'files', targetID: 'target',
  });
  let cancelled = false;
  const upload = new ReadableStream({ cancel() { cancelled = true; } });
  const response = http.request('https://example.test/product/webclient/upload', {
    method: 'POST', body: upload, duplex: 'half',
  });
  await new Promise((resolve) => setImmediate(resolve));
  const [stream] = mux.streams.values();
  stream._onFrame(0, new TextEncoder().encode('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n'));
  assert.equal((await response).status, 200);
  assert.equal(cancelled, false);
  mux._close();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cancelled, true);
  assert.equal(upload.locked, false);
});

test('resumable ACK cursors retain only unacknowledged bytes across replacement', () => {
  const carrier = new ResumableCarrier(() => {}, () => {});
  const sent = [];
  const link = carrier.attach((wire) => { sent.push(wire); return true; });
  for (let index = 0; index < 1500; index++) assert(carrier.write(Uint8Array.of(index % 251)));
  const ack = (offset) => {
    const wire = new Uint8Array(11);
    wire[0] = 1;
    new DataView(wire.buffer).setBigUint64(1, BigInt(offset));
    return wire;
  };
  for (let offset = 1; offset <= 1200; offset++) link.receive(ack(offset));
  const before = sent.length;
  link.flush();
  assert.equal(sent.length, before);
  const replayed = [];
  const replacement = carrier.attach((wire) => { if (wire[0] === 0) replayed.push(wire[11]); return true; });
  replacement.flush();
  assert.deepEqual(replayed, Array.from({ length: 300 }, (_, index) => (index + 1200) % 251));
  replacement.receive(ack(1500));
  carrier.close();
});

test('queued writes resolve in order and termination rejects only remaining writers', async () => {
  const mux = new YamuxConnection(() => true);
  const stream = mux.openStream();
  stream.sendWindow = 0;
  const completed = [];
  const pending = Array.from({ length: 1500 }, (_, index) =>
    stream.writeAsync(Uint8Array.of(index % 251)).then(
      () => { completed.push(index); return true; },
      () => false,
    ));
  stream._addCredit(1200);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(completed, Array.from({ length: 1200 }, (_, index) => index));
  stream.reset();
  const results = await Promise.all(pending);
  assert(results.slice(0, 1200).every(Boolean));
  assert(results.slice(1200).every((success) => !success));
});
