import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { fixtureMessages } from './fixture-messages.mjs';

test('private fixture lines preserve split UTF8/CRLF and a final unterminated message', async () => {
  const input = new PassThrough();
  const messages = fixtureMessages(input);
  const bytes = Buffer.from('{"value":"\u4e2d\u6587"}\r\n{"event":"restarted"}');
  for (const byte of bytes) input.write(Buffer.from([byte]));
  input.end();
  assert.deepEqual(JSON.parse((await messages.next()).value), { value: '\u4e2d\u6587' });
  assert.deepEqual(JSON.parse((await messages.next()).value), { event: 'restarted' });
  await assert.rejects(messages.next(), /input ended/);
  messages.close();
});

test('fixture oversized lines, message floods and invalid UTF8 fail without raw content', async () => {
  for (const [bytes, options, expected] of [
    [Buffer.alloc(65537, 120), {}, /line limit/],
    [Buffer.from('one\ntwo\nthree\nfour\nfive\n'), {}, /queue limit/],
    [Buffer.from([255, 10]), {}, /invalid fixture input/],
  ]) {
    const input = new PassThrough();
    const messages = fixtureMessages(input, options);
    input.write(bytes);
    await assert.rejects(messages.next(), expected);
    assert.equal(input.listenerCount('data'), 0);
    messages.close(); input.destroy();
  }
});

test('a fixture read deadline detaches actual input and rejects concurrent readers', async () => {
  const input = new PassThrough();
  const messages = fixtureMessages(input, { timeoutMs: 20 });
  const pending = messages.next();
  await assert.rejects(messages.next(), /concurrent/);
  await assert.rejects(pending, /deadline/);
  assert.equal(input.listenerCount('data'), 0);
  assert.equal(input.isPaused(), true);
  await assert.rejects(messages.next(), /deadline/);
  messages.close(); input.destroy();
});
