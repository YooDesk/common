import { productID as defaultProductID } from './product-id.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RemoteHTTP, encodeStreamHeader, scopedURL } from '../packages/transport/http.js';

const context = {
  origin: 'https://device.example',
  pathPrefix: `/${defaultProductID}/webclient/http/`,
  sessionID: 'test-session',
  generation: '1',
  capability: 'http',
  targetID: 'backend',
};
class Stream {
  writes = [];
  consumed = 0;
  resetCount = 0;
  pendingReceived = 0;
  async writeAsync(bytes) {
    this.writes.push(bytes.slice());
  }
  closeWrite() {
    this.onUpload?.();
  }
  reset() {
    this.resetCount++;
    this.onClose?.();
  }
  consume(n) {
    assert.ok(n >= 0 && n <= this.pendingReceived);
    this.pendingReceived -= n;
    this.consumed += n;
  }
  feed(bytes) {
    this.pendingReceived += bytes.length;
    this.onData(bytes);
  }
}
function fixture() {
  const stream = new Stream();
  const mux = { autoConsume: false, openStream: () => stream };
  return { stream, http: new RemoteHTTP(mux, context) };
}
const encode = (value) => new TextEncoder().encode(value);

test('malformed remote context fails before any transport operation', () => {
  const mux = {
    autoConsume: false,
    openStream() {
      assert.fail('invalid context opened a stream');
    },
  };
  for (const value of [
    { ...context, generation: 1 },
    { ...context, origin: 'https://user:secret@device.example' },
    { ...context, sessionID: 'x'.repeat(129) },
    { ...context, pathPrefix: `/${defaultProductID}/admin/` },
  ])
    assert.throws(() => new RemoteHTTP(mux, value), TypeError);
});

test('RAX2 lengths use UTF-8 bytes and scoped URLs reject other devices', () => {
  const h = { kind: 'bind', grant: '测试' };
  const wire = encodeStreamHeader(h);
  assert.equal(new DataView(wire.buffer).getUint32(4), encode(JSON.stringify(h)).length);
  for (const url of [
    `https://other.example/${defaultProductID}/webclient/http/`,
    `/${defaultProductID}/admin/`,
    `/${defaultProductID}/webclient/http/%2e%2e/internal/`,
  ])
    assert.throws(() => scopedURL(url, context));
});

test('streaming chunked request and fragmented response preserve bytes', async () => {
  const { stream, http } = fixture();
  stream.onUpload = () => {
    const response = encode(
      'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n',
    );
    for (let off = 0; off < response.length; off += 3) stream.feed(response.subarray(off, off + 3));
    stream.onClose();
  };
  const response = await http.request(`/${defaultProductID}/webclient/http/upload`, {
    method: 'POST',
    body: 'payload',
  });
  assert.equal(await response.text(), 'hello world');
  assert.equal(response.url, `https://device.example/${defaultProductID}/webclient/http/upload`);
  const uploaded = Buffer.concat(stream.writes.map((bytes) => Buffer.from(bytes)));
  const length = uploaded.readUInt32BE(4);
  assert.equal(JSON.parse(uploaded.subarray(8, 8 + length)).kind, 'http');
  const raw = uploaded.subarray(8 + length).toString();
  assert.match(raw, /transfer-encoding: chunked\r\n/);
  assert.ok(raw.endsWith('7\r\npayload\r\n0\r\n\r\n'));
  assert.equal(stream.pendingReceived, 0);
});

test('slow response consumer withholds body credit', async () => {
  const { stream, http } = fixture();
  const head = encode('HTTP/1.1 200 OK\r\nContent-Length: 65536\r\n\r\n');
  const body = new Uint8Array(65536).fill(42);
  stream.onUpload = () => {
    stream.feed(head);
    stream.feed(body);
  };
  const response = await http.request(`/${defaultProductID}/webclient/http/download`);
  assert.equal(stream.consumed, head.length);
  assert.equal(stream.pendingReceived, body.length);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), body);
  assert.equal(stream.pendingReceived, 0);
});

test('aborted requests reset only their stream and reject pending response', async () => {
  const { stream, http } = fixture();
  const controller = new AbortController();
  const pending = http.request(`/${defaultProductID}/webclient/http/slow`, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(stream.resetCount, 1);
});

test('truncated response fails body consumption', async () => {
  const { stream, http } = fixture();
  stream.onUpload = () => {
    stream.feed(encode('HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nshort'));
    stream.onClose();
  };
  const response = await http.request(`/${defaultProductID}/webclient/http/truncated`);
  await assert.rejects(response.text());
});
