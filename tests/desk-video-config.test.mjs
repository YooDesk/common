import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';

const source=await readFile(new URL('../packages/desk/app.js',import.meta.url),'utf8');
const start=source.indexOf('  function dimensionsFromSps('),end=source.indexOf('  // 输出间隔',start);
assert(start>=0&&end>start);
const scope=vm.createContext({});
vm.runInContext(source.slice(start,end),scope);
function writer(){
  let bits='';
  return {
    put(value,count){bits+=value.toString(2).padStart(count,'0');return this;},
    ue(value){const s=(value+1).toString(2);bits+='0'.repeat(s.length-1)+s;return this;},
    bytes(){return Uint8Array.from((bits+'0'.repeat((8-bits.length%8)%8)).match(/.{8}/g).map(s=>parseInt(s,2)));}
  };
}
test('H264 SPS accepts mixed Annex B prefixes and crops a padded frame', () => {
  const bits = writer().ue(0).ue(0).ue(0).ue(0).ue(1).put(0, 1).ue(119).ue(67)
    .put(1, 1).put(1, 1).put(1, 1).ue(0).ue(0).ue(0).ue(4).put(1, 1).bytes();
  for (const prefix of [[0, 0, 1], [0, 0, 0, 1]]) {
    const frame = Uint8Array.from([0, 0, 1, 9, 16, ...prefix, 0x67, 66, 224, 40, ...bits, 0, 0, 1, 8]);
    const config = scope.videoConfig(frame, 'h264');
    assert.equal(config.codec, 'avc1.42E028');
    assert.equal(config.width, 1920);
    assert.equal(config.height, 1080);
  }
  assert.equal(scope.dimensionsFromSps(Uint8Array.of(0x67, 66, 224, 40, 0, 0, 3, 0)), null);
});
function hevc(){
  const b=writer().put(1,8).put(1,8).put(0x60000000,32).put(0xb0,8);
  for(let i=0;i<5;i++)b.put(0,8);
  const raw=b.put(120,8).ue(0).ue(1).ue(1920).ue(1080).put(0,1).bytes();
  const escaped=[];let zeros=0;
  for(const byte of raw){if(zeros>=2&&byte<=3){escaped.push(3);zeros=0;}escaped.push(byte);zeros=byte===0?zeros+1:0;}
  return Uint8Array.from([0,0,0,1,66,1,...escaped]);
}
function av1(color){
  const b=writer().put(0,3).put(1,1).put(1,1).put(8,5)
    .put(10,4).put(10,4).put(1919,11).put(1079,11)
    .put(0,3).put(0,3).put(0,1).put(0,1).put(color?1:0,1);
  if(color)b.put(color.primaries??2,8).put(color.transfer??2,8).put(color.matrix??2,8);
  if(!(color?.primaries===1&&color?.transfer===13&&color?.matrix===0))b.put(color?.fullRange?1:0,1);
  const raw=b.bytes();
  return Uint8Array.from([0x0a,raw.length,...raw]);
}
test('AV1 sequence color fields reach WebCodecs without guessing unspecified fields',()=>{
  assert.deepEqual(JSON.parse(JSON.stringify(scope.av1Config(av1({matrix:6})).colorSpace)),{matrix:'smpte170m',fullRange:false});
  assert.equal(scope.av1Config(av1()).colorSpace,undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(scope.av1Config(av1({primaries:1,transfer:13,matrix:0})).colorSpace)),
    {primaries:'bt709',transfer:'iec61966-2-1',matrix:'rgb',fullRange:true});
  assert.deepEqual(JSON.parse(JSON.stringify(scope.av1Config(av1({primaries:1,transfer:13,matrix:6})).colorSpace)),
    {primaries:'bt709',transfer:'iec61966-2-1',matrix:'smpte170m',fullRange:false});
  const described=av1({primaries:1,transfer:13,matrix:6});
  assert.equal(scope.av1Config(described.subarray(0,described.length-1)),null);
});
for(const [format,make,codec] of [['hevc',hevc,'hev1.1.6.L120.B0'],['av1',av1,'av01.0.08M.08']]){
  test(`${format} sequence header supplies codec and geometry`,()=>{
    const result=scope.videoConfig(make(),format);
    assert.equal(result.codec,codec);assert.equal(result.width,1920);assert.equal(result.height,1080);
  });
  test(`${format} truncated headers never produce a configuration`,()=>{
    const bytes=make();
    // The parsers deliberately read only the fields needed for configuration.
    for(let i=0;i<bytes.length-1;i++)assert.equal(scope.videoConfig(bytes.subarray(0,i),format),null,`length ${i}`);
  });
}
test('unknown formats and malformed OBU lengths are rejected',()=>{
  assert.equal(scope.videoConfig(hevc(),'unknown'),null);
  assert.equal(scope.av1Config(Uint8Array.from([0x0a,0xff])),null);
  assert.equal(scope.av1Config(Uint8Array.from([0x8a,0])),null);
});
