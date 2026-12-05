import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {installSlowAck} from '../../scripts/desk_acceptance/multi_viewer_probe.mjs';

function fixture(){
  const sent=[],timers=new Map();let next=0;
  const sandbox={window:{},EventTarget:class {dispatchEvent(){return true;}},
    setTimeout:callback=>{timers.set(++next,callback);return next;},clearTimeout:id=>timers.delete(id)};
  vm.runInNewContext('('+installSlowAck.toString()+')()',sandbox);
  const socket=new sandbox.EventTarget();
  Object.assign(socket,{media:true,mediaPeer:{flows:new Map()},readyState:1,send:value=>sent.push(value)});
  socket.dispatchEvent({type:'open'});
  sandbox.window.__slowAck={enabled:true,pending:0,delayed:0,released:0};
  return {socket,state:sandbox.window.__slowAck,sent,timers};
}
const ack=index=>JSON.stringify({type:'video_received',timestamp:index});
test('turning off slow ACK delay drains FIFO before new immediate ACKs',()=>{
  const f=fixture();f.socket.send(ack(1));f.socket.send(ack(2));
  assert.equal(f.state.pending,2);assert.deepEqual(f.sent,[]);
  f.state.flush();f.socket.send(ack(3));
  assert.deepEqual(f.sent,[ack(1),ack(2),ack(3)]);
  assert.equal(f.timers.size,0);assert.equal(f.state.pending,0);assert.equal(f.state.released,2);
});
test('one delayed ACK can fire before FIFO drain without replaying it',()=>{
  const f=fixture();f.socket.send(ack(1));f.socket.send(ack(2));
  const [id,callback]=f.timers.entries().next().value;f.timers.delete(id);callback();
  f.state.flush();
  assert.deepEqual(f.sent,[ack(1),ack(2)]);assert.equal(f.timers.size,0);
  assert.equal(f.state.pending,0);assert.equal(f.state.released,2);
});
