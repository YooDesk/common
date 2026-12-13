// yamux.js 的单元测试（Node，无浏览器）
// 跑法：node --test web/test/
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  YamuxConnection,
  YAMUX,
  DC_MAX_FRAME_BODY,
  STREAM_MAX_FRAME_BODY,
} from '../packages/transport/yamux.js';

/** 造一对互相喂的 yamux 连接。 */
function pair() {
  const aOut = [];
  const bOut = [];
  const a = new YamuxConnection((b) => aOut.push(b));
  const b = new YamuxConnection((bytes) => bOut.push(bytes), {client: false});

  // 手动 pump：把 a 的输出喂给 b，反之亦然
  const pump = () => {
    while (aOut.length) b.feed(aOut.shift());
    while (bOut.length) a.feed(bOut.shift());
  };

  return { a, b, pump };
}

test('header layout matches yamux spec', () => {
  const { a } = pair();
  const frames = [];
  a._send = (b) => frames.push(b);
  a._sendFrame(YAMUX.TAG_DATA, YAMUX.FLAG_SYN | YAMUX.FLAG_FIN, 0x01020304, new Uint8Array(0), 5);

  const f = frames[0];
  assert.equal(f.length, 12);
  assert.equal(f[0], 0, 'version');
  assert.equal(f[1], 0, 'tag=Data');
  assert.equal((f[2] << 8) | f[3], 1 | 4, 'flags SYN|FIN');
  assert.equal(((f[4] << 24) | (f[5] << 16) | (f[6] << 8) | f[7]) >>> 0, 0x01020304);
  assert.equal(((f[8] << 24) | (f[9] << 16) | (f[10] << 8) | f[11]) >>> 0, 5);
});

test('open stream then exchange data', () => {
  const { a, b, pump } = pair();

  const received = [];
  b.onStream = (s) => {
    s.onData = (d) => received.push(new TextDecoder().decode(d));
  };

  const s = a.openStream();
  pump();

  assert.equal(received.length, 0, 'no data yet');

  s.write(new TextEncoder().encode('hello'));
  pump();

  assert.deepEqual(received, ['hello']);
});

test('stream ids are odd and increasing (client side)', () => {
  const { a, pump } = pair();
  const s1 = a.openStream();
  const s2 = a.openStream();
  pump();
  assert.equal(s1.id % 2, 1, 'first stream odd');
  assert.equal(s2.id, s1.id + 2, 'increments by 2');
});

test('bidirectional flow', () => {
  const { a, b, pump } = pair();

  const aGot = [];
  b.onStream = (s) => {
    s.onData = (d) => {
      // 回显
      s.write(d);
    };
  };

  const s = a.openStream();
  s.onData = (d) => aGot.push(new TextDecoder().decode(d));
  pump();

  s.write(new TextEncoder().encode('ping'));
  pump();

  assert.deepEqual(aGot, ['ping']);
});

test('large payload is chunked across frames and reassembled', () => {
  const { a, b, pump } = pair();

  const chunks = [];
  b.onStream = (s) => {
    s.onData = (d) => chunks.push(d.slice());
  };

  const s = a.openStream();
  pump();

  // 200 KiB，小于初始窗口 256 KiB，应一次发完
  const payload = new Uint8Array(200 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251;

  s.write(payload);
  pump();

  const total = chunks.reduce((n, c) => n + c.length, 0);
  assert.equal(total, payload.length, 'all bytes delivered');

  // 逐字节比对
  const joined = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    joined.set(c, off);
    off += c.length;
  }
  assert.deepEqual(joined, payload);
});

test('transport backpressure preserves bytes, credit, and FIN ordering', async () => {
  const outgoing = [];
  const replies = [];
  let blocked = true;
  const sender = new YamuxConnection((bytes) => {
    if (bytes.length > 12 && blocked) return false;
    outgoing.push(bytes.slice());
    return true;
  });
  const receiver = new YamuxConnection((bytes) => replies.push(bytes.slice()), {client: false});
  const received = [];
  let finished = false;
  receiver.onStream = (stream) => {
    stream.onData = (bytes) => received.push(bytes.slice());
    stream.onClose = () => {
      finished = true;
    };
  };
  const stream = sender.openStream();
  const payload = Uint8Array.from({ length: 300 * 1024 }, (_, index) => index % 251);
  const writing = stream.writeAsync(payload);
  stream.closeWrite();
  assert.equal(stream.sendWindow, YAMUX.DEFAULT_CREDIT);
  assert.equal(stream.sendBufferLen, payload.length);
  assert.equal(stream.closed, false, 'FIN must wait for pending data');
  blocked = false;
  sender.resumeWrites();
  for (let pass = 0; pass < 12; pass++) {
    while (outgoing.length) receiver.feed(outgoing.shift());
    while (replies.length) sender.feed(replies.shift());
  }
  await writing;
  const merged = new Uint8Array(received.reduce((sum, bytes) => sum + bytes.length, 0));
  let offset = 0;
  for (const bytes of received) {
    merged.set(bytes, offset);
    offset += bytes.length;
  }
  assert.deepEqual(merged, payload);
  assert.equal(finished, true);
  assert.equal(stream.sendBufferLen, 0);
});

test('pending async writes reject when the connection closes', async () => {
  const connection = new YamuxConnection((bytes) => bytes.length === 12);
  const stream = connection.openStream();
  const writing = stream.writeAsync(new Uint8Array(1024));
  connection._close();
  await assert.rejects(writing, /closed/);
});

test('window is honoured: cannot send beyond credit', () => {
  const { a, b, pump } = pair();
  b.onStream = () => {};
  const s = a.openStream();
  pump();

  // 写超过协议默认窗口（256 KiB），验证窗口是硬上限、不会无限放行。
  const big = new Uint8Array(300 * 1024);
  s.write(big);

  assert.equal(s.sendWindow, 0, 'window exhausted');
  assert.ok(s.sendBufferLen > 0, 'remaining bytes buffered');
});

test('window SYN grants credit once and duplicate window SYN closes the connection', () => {
  const { a: sender, b: receiver, pump } = pair();
  const open = () => sender._sendFrame(YAMUX.TAG_WINDOW_UPDATE, YAMUX.FLAG_SYN, 1, new Uint8Array(), 37);
  open();
  pump();
  const stream = receiver.streams.get(1);
  assert.equal(stream.sendWindow, YAMUX.DEFAULT_CREDIT + 37);
  sender._sendFrame(YAMUX.TAG_WINDOW_UPDATE, YAMUX.FLAG_FIN, 1, new Uint8Array(), 5);
  pump();
  assert.equal(stream.sendWindow, YAMUX.DEFAULT_CREDIT + 42);
  assert.equal(stream.remoteClosed, true);
  open();
  pump();
  assert.equal(receiver.closed, true);
});

test('data SYN delivers its final payload before closing the remote side', () => {
  const { a: sender, b: receiver, pump } = pair();
  const events = [];
  receiver.onStream = (stream) => {
    stream.onData = (bytes) => events.push(...bytes);
    stream.onClose = () => events.push('closed');
  };
  sender._sendFrame(YAMUX.TAG_DATA, YAMUX.FLAG_SYN | YAMUX.FLAG_FIN, 1, Uint8Array.of(9, 7));
  pump();
  assert.deepEqual(events, [9, 7, 'closed']);
});

test('window update reopens the send path', () => {
  const { a, b, pump } = pair();

  let totalReceived = 0;
  b.onStream = (s) => {
    s.onData = (d) => {
      totalReceived += d.length;
    };
  };

  const s = a.openStream();
  pump();

  // 300 KiB > 初始窗口 256 KiB，必须靠窗口更新才能全部送出
  const payload = new Uint8Array(300 * 1024);
  s.write(payload);

  // 反复 pump，让窗口更新往返
  for (let i = 0; i < 10; i++) pump();

  assert.equal(s.sendBufferLen, 0, 'all buffered bytes sent after credit updates');
  assert.equal(totalReceived, payload.length, 'receiver got every byte');
});

test('fin closes the remote side', () => {
  const { a, b, pump } = pair();

  let closed = false;
  b.onStream = (s) => {
    s.onClose = () => {
      closed = true;
    };
  };

  const s = a.openStream();
  pump();

  s.closeWrite();
  pump();

  assert.equal(closed, true, 'remote saw FIN');
});

test('reset without a body closes the stream and rejects pending writes', async () => {
  const { a, b, pump } = pair();
  let remote;
  b.onStream = (stream) => {
    remote = stream;
  };
  const stream = a.openStream();
  pump();
  let closed = 0;
  stream.onClose = () => closed++;
  stream.sendWindow = 0;
  const writing = stream.writeAsync(new Uint8Array([7]));
  remote.reset();
  pump();
  await assert.rejects(writing, /closed/);
  assert.equal(closed, 1);
  assert.equal(a.streams.has(stream.id), false);
  assert.equal(b.streams.has(stream.id), false);
});

test('ping is answered with ack', () => {
  // 单独构造 b，捕获它的所有输出
  const sent = [];
  const b = new YamuxConnection((bytes) => sent.push(bytes));

  // 构造一个 ping 帧
  const ping = new Uint8Array(12);
  ping[0] = 0;
  ping[1] = YAMUX.TAG_PING;
  ping[2] = 0;
  ping[3] = 0;
  ping[4] = 0;
  ping[5] = 0;
  ping[6] = 0;
  ping[7] = 0;
  ping[8] = 0;
  ping[9] = 0;
  ping[10] = 0;
  ping[11] = 42; // id = 42

  b.feed(ping);

  assert.equal(sent.length, 1, 'one reply');
  const reply = sent[0];
  assert.equal(reply[1], YAMUX.TAG_PING);
  assert.equal((reply[2] << 8) | reply[3], YAMUX.FLAG_ACK, 'ACK set');
  assert.equal(((reply[8] << 24) | (reply[9] << 16) | (reply[10] << 8) | reply[11]) >>> 0, 42);
});

test('frame split across multiple feeds is reassembled', () => {
  const { a, b } = pair();
  const got = [];
  b.onStream = (s) => {
    s.onData = (d) => got.push(d.slice());
  };

  const frames = [];
  a._send = (x) => frames.push(x);

  const s = a.openStream();
  s.write(new TextEncoder().encode('abcdefghij'));

  // 把 a 的所有输出拼起来，逐字节喂给 b
  let all = new Uint8Array(0);
  for (const f of frames) {
    const m = new Uint8Array(all.length + f.length);
    m.set(all, 0);
    m.set(f, all.length);
    all = m;
  }

  for (let i = 0; i < all.length; i++) {
    b.feed(all.subarray(i, i + 1));
  }

  const text = got.map((c) => new TextDecoder().decode(c)).join('');
  assert.equal(text, 'abcdefghij');
});

test('rejects oversized frame', () => {
  const { b } = pair();
  let closed = false;
  b.onClose = () => {
    closed = true;
  };

  // 伪造一个 length 超过 DEFAULT_CREDIT 的帧头
  const hdr = new Uint8Array(12);
  hdr[1] = YAMUX.TAG_DATA;
  hdr[4] = 0;
  hdr[5] = 0;
  hdr[6] = 0;
  hdr[7] = 1;
  // length = 1 MiB
  hdr[8] = 0;
  hdr[9] = 0x10;
  hdr[10] = 0;
  hdr[11] = 0;

  b.feed(hdr);
  assert.equal(closed, true, 'connection closed on oversized frame');
});

// 页面的 WSS 回落路径（`pipe-session.js`）对端是 Go 的 hashicorp/yamux，
// 而不是 Rust 的 yamux：`io.Copy` 起手就是 32 KiB/帧，单帧还能大到整个流窗口
// （256 KiB）。若沿用 DataChannel 的 16372 上限，接收侧会把**整条连接**判成
// 协议错误关掉（`feed` 里的 `_close()`），表现为「fetch 一个大资源时所有并发流
// 一起断」——这正是 `pipe-e2e.mjs` 一开始挂掉的原因。
//
// 这条用例锁住两件事：① 16372 与 256 KiB 之间的帧在字节流上限下能被接受；
// ② 同一个帧在 DataChannel 上限下仍然被拒（那个约束不能一起放宽）。
test('stream frame limit accepts frames the datachannel limit rejects', () => {
  const frame = (bodyLength) => {
    const hdr = new Uint8Array(12);
    hdr[1] = YAMUX.TAG_DATA;
    hdr[4] = 0;
    hdr[5] = 0;
    hdr[6] = 0;
    hdr[7] = 1;
    hdr[8] = (bodyLength >>> 24) & 0xff;
    hdr[9] = (bodyLength >>> 16) & 0xff;
    hdr[10] = (bodyLength >>> 8) & 0xff;
    hdr[11] = bodyLength & 0xff;
    return new Uint8Array([...hdr, ...new Uint8Array(bodyLength)]);
  };

  // 32 KiB：Go 侧 io.Copy 的典型帧长。
  const body = 32 * 1024;
  assert.ok(body > DC_MAX_FRAME_BODY, '测试前提：该帧必须超过 DataChannel 上限');
  assert.ok(body <= STREAM_MAX_FRAME_BODY, '测试前提：该帧必须在字节流上限内');

  const datachannel = new YamuxConnection(() => {}, { maxFrameBody: DC_MAX_FRAME_BODY });
  datachannel.feed(frame(body));
  assert.equal(datachannel.closed, true, 'DataChannel 上限下应整条拒绝');

  const stream = new YamuxConnection(() => {}, { maxFrameBody: STREAM_MAX_FRAME_BODY });
  stream.feed(frame(body));
  assert.equal(stream.closed, false, '字节流上限下不应误杀连接');
});
