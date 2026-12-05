import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import Ajv2020 from 'ajv/dist/2020.js';

const vectors=JSON.parse(await readFile(new URL('../protocol/vectors-v2/desk-video-reopen.json',import.meta.url),'utf8'));
const source=await readFile(new URL('../packages/desk/app.js',import.meta.url),'utf8');
const start=source.indexOf('  function videoReopenSupported('),end=source.indexOf('  function applyCapabilities(',start);
assert(start>=0&&end>start);
const scope=vm.createContext({});vm.runInContext(source.slice(start,end),scope);
for(const item of vectors.cases)test('video re-subscription capability: '+item.name,()=>{
  assert.equal(scope.videoReopenSupported({supported_features:item.features}),item.supported);
});
// The monorepo has one authoritative shared protocol directory.
const repositories=['monorepo'];
for(const repo of repositories){
  const schema=JSON.parse(await readFile(new URL(`../protocol/business-v2.schema.json`,import.meta.url),'utf8'));
  const response=(schema.$defs||schema.definitions).CapabilitiesResponse;
  const validate=new Ajv2020({strict:true}).compile(response.properties.data.properties.supported_features);
  test(`${repo} existing v2 feature list accepts the additive capability without schema relaxation`,()=>{
    for(const item of vectors.cases)assert.equal(validate(item.features),item.schema_valid,item.name);
  });
}
