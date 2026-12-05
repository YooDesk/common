import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import Ajv2020 from 'ajv/dist/2020.js';
const schema=JSON.parse(await readFile(new URL('../protocol/carrier-lanes-switch-v1.schema.json',import.meta.url)));
const vectors=JSON.parse(await readFile(new URL('../protocol/carrier-lanes-switch-v1-vectors.json',import.meta.url)));
const validate=new Ajv2020({strict:true}).compile(schema);
for(const row of vectors.cases)test('bulk carrier boundary: '+row.name,()=>assert.equal(validate(row.header),row.valid));
