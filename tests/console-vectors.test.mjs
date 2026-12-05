import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import Ajv2020 from 'ajv/dist/2020.js';

test('console pagination and ownership vectors match the current v2 contract', async () => {
  const document = JSON.parse(
    await readFile(
      new URL('../protocol/gateway-console-v2.openapi.json', import.meta.url),
      'utf8',
    ),
  );
  const vectors = JSON.parse(
    await readFile(new URL('../protocol/vectors-v2/console.json', import.meta.url), 'utf8'),
  );
  const definitions = JSON.parse(
    JSON.stringify(document.components.schemas).replaceAll('#/components/schemas/', '#/$defs/'),
  );
  const ajv = new Ajv2020({ strict: true, coerceTypes: false, removeAdditional: false });
  for (const [group, expected] of [
    ['valid', true],
    ['invalid', false],
  ]) {
    for (const [index, vector] of vectors[group].entries()) {
      const validate = ajv.compile({ $defs: definitions, $ref: '#/$defs/' + vector.schema });
      assert.equal(validate(vector.value), expected, `${group} ${index} ${vector.schema}`);
    }
  }
});
