import { test } from 'node:test';
import assert from 'node:assert/strict';
import { YamuxConnection, YAMUX } from '../packages/transport/yamux.js';

test('slow consumer grants receive credit only after consumption', () => {
  const outbound = [];
  const inbound = [];
  const client = new YamuxConnection((frame) => outbound.push(frame));
  const server = new YamuxConnection((frame) => inbound.push(frame), { autoConsume: false, client: false });
  let receiver;
  let received = 0;
  server.onStream = (stream) => {
    receiver = stream;
    stream.onData = (bytes) => {
      received += bytes.length;
    };
  };
  const stream = client.openStream();
  const pump = () => {
    while (outbound.length) server.feed(outbound.shift());
    while (inbound.length) client.feed(inbound.shift());
  };
  pump();
  stream.write(new Uint8Array(300 * 1024));
  pump();
  assert.equal(received, 256 * 1024);
  assert.equal(receiver.pendingReceived, 256 * 1024);
  assert.equal(stream.sendBufferLen, 44 * 1024);
  receiver.consume(received);
  pump();
  pump();
  assert.equal(received, 300 * 1024);
  assert.equal(stream.sendBufferLen, 0);
  assert.throws(() => receiver.consume(300 * 1024), RangeError);
});

test('stream and outbound memory quotas fail explicitly', () => {
  const conn = new YamuxConnection(() => true, { maxStreams: 1, maxSendQueue: 65536 });
  const stream = conn.openStream();
  assert.throws(() => conn.openStream(), /quota/);
  stream.sendWindow = 0;
  stream.write(new Uint8Array(65536));
  assert.throws(() => stream.write(new Uint8Array(1)), /queue limit/);
});

test('a blocked SYN fails opening and releases the stream quota without reusing its ID', () => {
  let blocked = true;
  const sent = [];
  const connection = new YamuxConnection(
    (frame) => {
      if (blocked) return false;
      sent.push(frame.slice());
      return true;
    },
    { maxStreams: 1 },
  );
  assert.throws(() => connection.openStream(), /backpressure/);
  assert.equal(connection.streams.size, 0);
  assert.equal(connection.closed, false);
  blocked = false;
  const stream = connection.openStream();
  assert.equal(stream.id, 3);
  assert.equal(sent.length, 1);
  assert.equal(new DataView(sent[0].buffer).getUint32(4), 3);
});

test('a blocked RST retires the connection and rejects other pending writes', async () => {
  const connection = new YamuxConnection((frame) => !(frame[3] & YAMUX.FLAG_RST));
  const first = connection.openStream();
  const other = connection.openStream();
  other.sendWindow = 0;
  const writing = other.writeAsync(new Uint8Array(1));
  first.reset();
  assert.equal(connection.closed, true);
  assert.equal(connection.streams.size, 0);
  await assert.rejects(writing, /closed/);
});

test('a blocked FIN retains closing state until the transport becomes writable', () => {
  let blocked = true;
  const sent = [];
  const connection = new YamuxConnection((frame) => {
    if (blocked && frame[3] & YAMUX.FLAG_FIN) return false;
    sent.push(frame.slice());
    return true;
  });
  const stream = connection.openStream();
  stream.closeWrite();
  assert.equal(connection.closed, false);
  assert.equal(stream.closed, false);
  assert.equal(stream.closing, true);
  assert.equal(sent.length, 1);
  blocked = false;
  connection.resumeWrites();
  assert.equal(stream.closed, true);
  assert.equal(connection.closed, false);
  assert.equal(sent.length, 2);
  assert.equal(sent[1][3], YAMUX.FLAG_FIN);
});

test('an uncertain SYN write failure closes the original connection', async () => {
  let fail = false;
  const connection = new YamuxConnection(() => {
    if (fail) throw new Error('injected transport write failure');
    return true;
  });
  const first = connection.openStream();
  first.sendWindow = 0;
  const rejected = assert.rejects(first.writeAsync(new Uint8Array(1)), /closed/);
  fail = true;
  assert.throws(() => connection.openStream(), /injected transport write failure/);
  assert.equal(connection.closed, true);
  assert.equal(connection.streams.size, 0);
  await rejected;
});

test('closing on GOAWAY discards later frames from the same receive buffer', () => {
  const frames = [];
  const encoder = new YamuxConnection((frame) => frames.push(frame.slice()));
  encoder._sendFrame(YAMUX.TAG_GOAWAY, 0, 0, new Uint8Array(0));
  encoder.openStream();
  const incoming = new Uint8Array(frames[0].length + frames[1].length);
  incoming.set(frames[0]);
  incoming.set(frames[1], frames[0].length);
  const receiver = new YamuxConnection(() => true);
  let opened = 0;
  receiver.onStream = () => opened++;
  receiver.feed(incoming);
  assert.equal(receiver.closed, true);
  assert.equal(opened, 0);
  assert.equal(receiver.streams.size, 0);
  assert.equal(receiver.recvBuf.length, 0);
});

test('exhausted client stream IDs fail before wrapping the wire identifier', () => {
  const sent = [];
  const connection = new YamuxConnection((frame) => sent.push(frame.slice()));
  connection.nextId = 0xffffffff;
  const last = connection.openStream();
  assert.equal(last.id, 0xffffffff);
  assert.equal(new DataView(sent[0].buffer).getUint32(4), 0xffffffff);
  assert.throws(() => connection.openStream(), /ID exhausted/);
  assert.equal(sent.length, 1);
  assert.equal(connection.streams.size, 1);
  assert.equal(connection.streams.get(last.id), last);
  assert.equal(connection.closed, false);
});
