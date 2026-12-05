import test from 'node:test';
import assert from 'node:assert/strict';
import { dataChannelMux } from '../packages/transport/channel.js';

test('RTC flight budget stays bounded and resumes on its low-water event', async () => {
  class Channel extends EventTarget {
    readyState = 'open';
    bufferedAmount = 0;
    frames = [];
    send(frame) {
      this.frames.push(frame);
      this.bufferedAmount += frame.length;
    }
    close() {
      this.readyState = 'closed';
    }
  }
  const channel = new Channel();
  let closed = 0;
  const mux = dataChannelMux(channel, () => closed++);
  const stream = mux.openStream();
  let finished = false;
  const writing = stream.writeAsync(new Uint8Array(65536)).then(() => {
    finished = true;
  });
  await new Promise(setImmediate);
  assert.equal(finished, false);
  assert.ok(channel.bufferedAmount <= 65536);
  assert.equal(channel.bufferedAmountLowThreshold, 32768);
  channel.bufferedAmount = channel.bufferedAmountLowThreshold;
  channel.dispatchEvent(new Event('bufferedamountlow'));
  await writing;
  assert.equal(finished, true);
  assert.ok(channel.bufferedAmount <= 65536);
  assert.ok(channel.frames.every((frame) => frame.length <= 16384));
  channel.dispatchEvent(new Event('error'));
  assert.equal(closed, 1);
  assert.equal(channel.readyState, 'closed');
});

test('a blocked small stream gets the next writable turn ahead of a continuing bulk stream', () => {
  class Channel extends EventTarget {
    readyState = 'open';
    bufferedAmount = 0;
    frames = [];
    send(frame) {
      this.frames.push(frame);
      this.bufferedAmount += frame.length;
    }
    close() {
      this.readyState = 'closed';
    }
  }
  const channel = new Channel();
  const mux = dataChannelMux(channel, () => {});
  try {
    const bulk = mux.openStream();
    const small = mux.openStream();
    channel.bufferedAmount = 0; // 已交付两条流的 SYN。
    bulk.write(new Uint8Array(128 * 1024));
    // Fill the reserved control allowance too, so both writers must wait.
    channel.bufferedAmount = 65536 + 16384;
    small.write(new Uint8Array(16));
    assert.equal(small.sendBufferLen, 16);
    assert.ok(bulk.sendBufferLen > 0);
    channel.bufferedAmount = channel.bufferedAmountLowThreshold;
    channel.dispatchEvent(new Event('bufferedamountlow'));
    assert.equal(small.sendBufferLen, 0, 'bulk data stole the entire next writable turn');
    assert.ok(bulk.sendBufferLen > 0, 'test did not retain a competing bulk stream');
    assert.ok(channel.bufferedAmount <= 65536);
    assert.ok(channel.frames.every((frame) => frame.length <= 16384));
  } finally {
    mux._close();
  }
});
