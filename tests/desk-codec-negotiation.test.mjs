import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';

const source=await readFile(new URL('../packages/desk/app.js',import.meta.url),'utf8');
const start=source.indexOf('  async function supportedDecoderFormats('),end=source.indexOf('  async function createSession(',start);
assert(start>=0&&end>start);
function fixture(support,search='?media_profile=dependency2'){
  const timers=[];let cleared=0;
  const scope=vm.createContext({window:support?{VideoDecoder:{isConfigSupported:support}}:{},
    viewerQuery:new URLSearchParams(search),
    setTimeout(callback,delay){timers.push({callback,delay});return timers.length;},
    clearTimeout(){cleared++;}});
  vm.runInContext(source.slice(start,end),scope);
  return {scope,timers,get cleared(){return cleared;}};
}
test('explicit v2 offers only supported formats in preference order',async()=>{
  const f=fixture(async config=>({supported:!config.codec.startsWith('hev1')}));
  assert.deepEqual(Array.from(await f.scope.supportedDecoderFormats()),['av1','h264']);
  assert.equal(f.cleared,1);
});

test('explicit expiry profile keeps dependency2 codec discovery',async()=>{
  const f=fixture(async config=>({supported:config.codec.startsWith('av01')}),'?media_profile=dependency2-expiry2000');
  assert.deepEqual(Array.from(await f.scope.supportedDecoderFormats()),['av1']);
});
test('legacy profile and unavailable API preserve the old subscription contract',async()=>{
  const f=fixture(()=>{throw new Error('must not probe');},'');
  assert.equal(await f.scope.supportedDecoderFormats(),null);
  assert.equal(await fixture(null).scope.supportedDecoderFormats(),null);
});
test('a rejected probe does not erase other supported formats',async()=>{
  const f=fixture(async config=>{if(config.codec.startsWith('av01'))throw new Error('probe failed');return {supported:config.codec.startsWith('avc1')};});
  assert.deepEqual(Array.from(await f.scope.supportedDecoderFormats()),['h264']);
});
test('capability discovery has a bounded wait and never guesses a new format',async()=>{
  const f=fixture(()=>new Promise(()=>{}));
  const pending=f.scope.supportedDecoderFormats();
  assert.equal(f.timers[0].delay,2000);f.timers[0].callback();
  assert.equal(await pending,null);
});
test('an explicit all-unsupported result remains empty',async()=>{
  assert.deepEqual(Array.from(await fixture(async()=>({supported:false})).scope.supportedDecoderFormats()),[]);
});
