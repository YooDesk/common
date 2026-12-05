import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { carrierDecoder, ResumableCarrier } from '../packages/transport/resume.js';
import { launchFixture } from './fixture-process.mjs';

const fixturePath = process.env.YOODESK_RESUME_FIXTURE;

test('Connector and JS replay bytes across real loopback WebSockets', { skip: !fixturePath, timeout: 10000 }, async (t) => {
  const fixture = launchFixture(fixturePath, { signal: t.signal });
  const { child, signal } = fixture;
  const lines = createInterface({ input: child.stdout });
  const sockets = [];
  let notify;
  const received = [];
  let completed = false;
  const carrier = new ResumableCarrier((bytes) => {
    received.push(...bytes);
    notify?.();
  }, () => {});
  try {
    const [port] = await once(lines, 'line', { signal });
    assert.match(port, /^[1-9][0-9]{0,4}$/);
    assert.ok(Number(port) <= 65535);
    async function attach(generation) {
      const socket = new WebSocket('ws://127.0.0.1:' + port);
      sockets.push(socket);
      socket.binaryType = 'arraybuffer';
      await once(socket, 'open', { signal });
      const preface = Uint8Array.of(89, 67, 82, 49, 0, 0, 0, 0, 0, 0, 0, generation);
      const link = carrier.attach((frame) => {
        if (socket.readyState !== WebSocket.OPEN) return false;
        socket.send(frame);
        return true;
      });
      const decode = carrierDecoder(link.receive);
      let confirmed = 0;
      let accept;
      let reject;
      const confirmation = new Promise((resolve, fail) => { accept = resolve; reject = fail; });
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, {once: true});
      // Install the data listener before sending the preface. Rust can send
      // confirmation and queued replay in the same network callback; waiting
      // for a Promise before installing it used to silently lose the replay.
      socket.addEventListener('message', event => {
        let bytes = new Uint8Array(event.data);
        if (confirmed < preface.length) {
          const count = Math.min(bytes.length, preface.length - confirmed);
          assert.deepEqual(bytes.subarray(0, count), preface.subarray(confirmed, confirmed + count));
          confirmed += count;
          bytes = bytes.subarray(count);
          if (confirmed === preface.length) {
            link.flush();
            accept();
          }
        }
        if (bytes.length) decode(bytes);
      });
      socket.send(preface);
      try { await confirmation; } finally { signal.removeEventListener('abort', abort); }
      return socket;
    }
    const old = await attach(1);
    carrier.write(Uint8Array.of(1, 2, 3));
    old.close();
    carrier.write(Uint8Array.of(4, 5, 6));
    await attach(2);
    let abort;
    try {
      if (received.length < 6) await new Promise((resolve, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        notify = () => { if (received.length >= 6) resolve(); };
        if (signal.aborted) abort();
      });
    } finally {
      if (abort) signal.removeEventListener('abort', abort);
      notify = undefined;
    }
    assert.deepEqual(received, [1, 2, 3, 4, 5, 6]);
    completed = true;
  } finally {
    carrier.close();
    for (const socket of sockets) socket.close();
    lines.close();
    await fixture.finish(completed);
  }
});
