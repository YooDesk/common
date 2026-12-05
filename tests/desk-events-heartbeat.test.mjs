import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import Ajv from 'ajv/dist/2020.js';

test('Desk events heartbeat shares strict safe-integer vectors with WebService', async () => {
  const schema = JSON.parse(
    await readFile(new URL('../protocol/desk-events-heartbeat-v2.schema.json', import.meta.url)),
  );
  const vectors = JSON.parse(
    await readFile(
      new URL('../protocol/vectors-v2/desk-events-heartbeat.json', import.meta.url),
    ),
  );
  const validate = new Ajv().compile(schema);
  for (const vector of vectors.cases) {
    assert.equal(
      validate(vector.message) && vector.message.type === 'ping',
      vector.browser_accepted,
      vector.name,
    );
  }
  assert.equal(validate({ type: 'pong', id: 1 }), true);
});
