import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from '../packages/transport/browser-crypto.js';
test('RFC6455 accept digest matches the standard example', () => {
  assert.equal(
    createHash('sha1')
      .update('dGhlIHNhbXBsZSBub25jZQ==258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64'),
    's3pPLMBiTxaQ9kYGzzhZRbK+xOo=',
  );
  assert.equal(randomBytes(16).length, 16);
  assert.throws(() => createHash('md5'));
});
