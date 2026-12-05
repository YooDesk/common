import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import Ajv2020 from 'ajv/dist/2020.js';

test('Connector local settings accepts only the versioned read and write DTOs', async () => {
  const schema = JSON.parse(await readFile(new URL('../protocol/connector-local-settings-v2.schema.json', import.meta.url), 'utf8'));
  const vectors = JSON.parse(await readFile(new URL('../protocol/vectors-v2/connector-local-settings.json', import.meta.url), 'utf8'));
  const validate = new Ajv2020({ strict: true }).compile(schema);
  for (const vector of vectors) {
    assert.equal(validate(vector.value), vector.valid, vector.name);
  }
});

test('Connector invitations require finite TTL and separate temporary credentials', async () => {
  const schema = JSON.parse(await readFile(new URL('../protocol/connector-invitation-v2.schema.json', import.meta.url), 'utf8'));
  const vectors = JSON.parse(await readFile(new URL('../protocol/vectors-v2/connector-invitation.json', import.meta.url), 'utf8'));
  const validate = new Ajv2020({ strict: true }).compile(schema);
  for (const vector of vectors) assert.equal(validate(vector.value), vector.valid, vector.name);
});
