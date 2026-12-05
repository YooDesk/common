import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import {
  decodeControl,
  encodeControl,
  checkControlDirection,
  checkControlBinding,
  StaleControlError,
  MAX_CONTROL_MESSAGE,
} from '../packages/transport/control.js';
import { schemaSHA256 } from '../packages/transport/control-schema.js';

test('browser control validator matches authoritative frozen schema and vectors', async () => {
  const schema = await readFile(new URL('../protocol/control-v2.schema.json', import.meta.url));
  assert.equal(createHash('sha256').update(schema).digest('hex'), schemaSHA256);
  const vectors = JSON.parse(
    await readFile(new URL('../protocol/vectors-v2/control.json', import.meta.url), 'utf8'),
  );
  for (const vector of vectors) {
    if (vector.valid) {
      const message = decodeControl(JSON.stringify(vector.message));
      assert.deepEqual(decodeControl(encodeControl(message)), message, vector.name);
    } else
      assert.throws(() => decodeControl(JSON.stringify(vector.message)), undefined, vector.name);
  }
});

test('duplicate members, comments, trailing data and oversize are rejected', () => {
  for (const text of [
    '{"v":2,"v":2,"type":"relay_request","request_id":"r","connection_generation":"1","session_id":"s","payload":{"negotiation_generation":"1"}}',
    '{"v":2,"type":"relay_request","request_id":"r","connection_generation":"1","session_id":"s","payload":{"negotiation_generation":"1","negotiation_generation":"2"}}',
    '// comment\n{}',
    '{}{}',
    ' '.repeat(MAX_CONTROL_MESSAGE + 1),
  ])
    assert.throws(() => decodeControl(text));
});

test('control sender and current connection/session/negotiation are independently enforced', () => {
  const message = decodeControl(
    '{"v":2,"type":"relay_request","request_id":"r","connection_generation":"1","session_id":"s","payload":{"negotiation_generation":"2"}}',
  );
  checkControlDirection(message, 'browser');
  assert.throws(() => checkControlDirection(message, 'connector'));
  assert.throws(
    () =>
      checkControlBinding(message, {
        connectionGeneration: '1',
        sessionID: 's',
        negotiationGeneration: '1',
      }),
    StaleControlError,
  );
  assert.throws(
    () =>
      checkControlBinding(message, {
        connectionGeneration: '2',
        sessionID: 's',
        negotiationGeneration: '2',
      }),
    StaleControlError,
  );
  checkControlBinding(message, {
    connectionGeneration: '1',
    sessionID: 's',
    negotiationGeneration: '2',
  });
});
