import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';

const source=await readFile(new URL('../packages/desk/app.js',import.meta.url),'utf8');
const start=source.indexOf('  function readVarint('),end=source.indexOf('  // 从 SPS',start);
assert(start>=0&&end>start);
const scope=vm.createContext({videoConfig:()=>null});
vm.runInContext(source.slice(start,end),scope);
const vi=n=>{const out=[];do{out.push(n%128+(n>=128?128:0));n=Math.floor(n/128);}while(n);return out;};
const field=(id,data)=>[...vi(id*8+2),...vi(data.length),...data];
const frame=(data,key,pts)=>field(1,[...field(1,data),16,key?1:0,24,...vi(pts)]);
const video=(tag,parts)=>Uint8Array.from(field(tag,parts.flat()));

for(const [tag,format] of [[10,'h264'],[11,'hevc'],[13,'av1']])test(`${format} wire field retains format and all encoded pieces`,()=>{
  const result=scope.decodeVideoFrame(video(tag,[frame([1,2],true,5),frame([3],false,5)]));
  assert.equal(result.format,format);assert.equal(result.key,true);assert.equal(result.pts,5);
  assert.deepEqual(Array.from(result.data),[1,2,3]);
});
test('unsupported and competing codec fields cannot become H264',()=>{
  assert.equal(scope.decodeVideoFrame(video(6,[frame([1],true,0)])),null);
  assert.equal(scope.decodeVideoFrame(video(12,[frame([1],true,0)])),null);
  assert.throws(()=>scope.decodeVideoFrame(Uint8Array.from([...video(10,[frame([1],true,0)]),...video(11,[frame([2],true,0)])])),/ambiguous/);
});
test('distinct pictures cannot share one browser decode or ACK identity',()=>{
  assert.throws(()=>scope.decodeVideoFrame(video(13,[frame([1],true,5),frame([2],false,6)])),/separate messages/);
});
test('protobuf truncation and unsafe integers are rejected before slicing',()=>{
  for(const bytes of [[10,3,1],[9,1],[13,1],[0],[128],[8,...Array(8).fill(255),127]]){
    assert.throws(()=>scope.fields(Uint8Array.from(bytes)));
  }
  const value=Number.MAX_SAFE_INTEGER;
  assert.equal(scope.readVarint(Uint8Array.from(vi(value)),0)[0],value);
});
