import { productID as defaultProductID } from './product-id.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { RemoteSocket } from '../packages/transport/socket.js';

test('SDK WebSocket client masks application frames', async () => {
  const writes = [];
  const stream = {
    async writeAsync(bytes) {
      writes.push(Buffer.from(bytes));
    },
    consume() {},
    reset() {},
    closeWrite() {},
  };
  const http = {
    context: { origin: 'https://device.example', pathPrefix: `/${defaultProductID}/webclient/http/` },
    mux: { openStream: () => stream },
    header: (path) => ({ kind: 'http', path }),
  };
  const socket = new RemoteSocket(http, `wss://device.example/${defaultProductID}/webclient/http/ws`);
  await new Promise((resolve) => setImmediate(resolve));
  const request = Buffer.concat(writes.slice(1)).toString();
  const key = /sec-websocket-key: ([^\r]+)\r\n/i.exec(request)[1];
  const accept = createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  stream.onData(
    Buffer.from(
      `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    ),
  );
  assert.equal(socket.readyState, socket.OPEN);
  const count = writes.length;
  const backing = new Uint8Array([99, 11, 22, 33, 88]);
  socket.send(backing.subarray(1, 4));
  // noVNC 在 send 返回后立即复用发送缓冲；原生 WebSocket 已在调用时取快照。
  backing.fill(0);
  await new Promise((resolve) => setImmediate(resolve));
  const frame = Buffer.concat(writes.slice(count));
  assert.equal(frame[0], 0x82);
  assert.equal(frame[1], 0x83, 'client binary frame must carry MASK');
  assert.deepEqual(
    [...frame.subarray(6)].map((b, i) => b ^ frame[2 + (i % 4)]),
    [11, 22, 33],
  );
});
