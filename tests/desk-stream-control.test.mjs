import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';

const schema = JSON.parse(
  await readFile(
    new URL('../protocol/desk-stream-control-v1.schema.json', import.meta.url),
    'utf8',
  ),
);
const vectors = JSON.parse(
  await readFile(
    new URL('../protocol/desk-stream-control-v1.vectors.json', import.meta.url),
    'utf8',
  ),
);
const validate = new Ajv2020({ strict: true }).compile(schema);
test('viewer and Rust share strict stream controls and safe timestamps', () => {
  for (const vector of vectors)
    assert.equal(validate(JSON.parse(vector.text)), vector.valid, vector.text);
});
