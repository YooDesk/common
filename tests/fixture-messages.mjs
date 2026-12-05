import { TextDecoder } from 'node:util';

// Private fixture stdin: bounded line/queue storage and one timed reader.
export function fixtureMessages(input, { maxBytes = 65536, maxQueued = 4, timeoutMs = 30000 } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 65536 ||
      !Number.isSafeInteger(maxQueued) || maxQueued < 1 || maxQueued > 4 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000)
    throw new Error('invalid fixture input budget');
  let parts = [], size = 0, queue = [], waiter, ended = false, failure;
  const detach = () => {
    input.pause();
    input.off('data', data);
    input.off('end', end);
    input.off('error', error);
    input.off('close', closed);
  };
  const settle = (value, err) => {
    if (!waiter) return false;
    const current = waiter;
    waiter = undefined;
    clearTimeout(current.timer);
    if (err) current.reject(err); else current.resolve(value);
    return true;
  };
  const fail = (message) => {
    failure = new Error(message);
    parts = []; size = 0; queue = [];
    detach();
    settle(undefined, failure);
  };
  function line() {
    let value;
    try {
      const bytes = Buffer.concat(parts, size);
      value = new TextDecoder('utf-8', { fatal: true }).decode(bytes.at(-1) === 13 ? bytes.subarray(0, -1) : bytes);
    } catch { fail('invalid fixture input'); return; }
    parts = []; size = 0;
    if (!settle({ value, done: false })) {
      if (queue.length >= maxQueued) { fail('fixture input queue limit'); return; }
      queue.push(value);
    }
  }
  function data(chunk) {
    if (!Buffer.isBuffer(chunk)) { fail('invalid fixture input'); return; }
    let start = 0;
    while (start < chunk.length && !failure) {
      const newline = chunk.indexOf(10, start);
      const stop = newline === -1 ? chunk.length : newline;
      const length = stop - start;
      if (length > maxBytes - size) { fail('fixture input line limit'); return; }
      parts.push(chunk.subarray(start, stop)); size += length;
      if (newline === -1) break;
      line();
      start = newline + 1;
    }
  }
  function end() {
    if (size) line();
    ended = true;
    detach();
    if (!failure) settle(undefined, new Error('fixture input ended'));
  }
  function error() { fail('fixture input read failed'); }
  function closed() { if (!ended) fail('fixture input closed'); }
  input.on('data', data);
  input.on('end', end);
  input.on('error', error);
  input.on('close', closed);
  return {
    next() {
      if (failure) return Promise.reject(failure);
      if (queue.length) return Promise.resolve({ value: queue.shift(), done: false });
      if (ended) return Promise.reject(new Error('fixture input ended'));
      if (waiter) return Promise.reject(new Error('concurrent fixture input read'));
      return new Promise((resolve, reject) => {
        waiter = { resolve, reject, timer: setTimeout(() => fail('fixture input deadline'), timeoutMs) };
      });
    },
    close() { fail('fixture input closed'); },
  };
}
