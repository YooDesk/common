import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
const source = await readFile(process.env.RDP_INPUT_SOURCE || new URL('../packages/viewer/rdp.js', import.meta.url), 'utf8');
const code = source.slice(
  source.indexOf('function flush()'),
  source.indexOf('function pointerAt('),
);
const pasteStart = source.indexOf('function pasteKeys()');
const paste = source.slice(pasteStart, source.indexOf('\n}', pasteStart) + 2);
const clipboardCode=source.slice(source.indexOf('let clipboardReply ='),source.indexOf('const files = rdpFiles('));
function fixture() {
  const timers = [];
  const sent = [],
    context = vm.createContext({
      inputQueue: [],
      pointer: null,
      inputFrame: 0,
      pasteReleaseTimer: 0,
      generation: 1,
      setTimeout: (callback, delay) => { timers.push({callback, delay}); return timers.length; },
      controlling: () => true,
      requestAnimationFrame: () => 1,
      message: () => {},
      release: () => {},
      clearInputs: () => {},
      remote: { applyInputs: (transaction) => sent.push(transaction.events) },
      iron: {
        InputTransaction: class {
          events = [];
          addEvent(event) {
            this.events.push(event);
          }
        },
        DeviceEvent: {
          mouseMove: (x, y) => ({ type: 'move', x, y }),
          keyPressed: code => ({type:'press',code}),
          keyReleased: code => ({type:'release',code}),
        },
      },
    });
  vm.runInContext(code+paste, context);
  return { context, sent, timers };
}
test('two clicks in one frame keep their respective coordinates', () => {
  const { context, sent } = fixture();
  context.pointer = { x: 100, y: 200 };
  context.input({ type: 'down' });
  context.input({ type: 'up' });
  context.pointer = { x: 300, y: 400 };
  context.input({ type: 'down' });
  context.input({ type: 'up' });
  context.flush();
  assert.deepEqual(sent[0], [
    { type: 'move', x: 100, y: 200 },
    { type: 'down' },
    { type: 'up' },
    { type: 'move', x: 300, y: 400 },
    { type: 'down' },
    { type: 'up' },
  ]);
});

test('paste presses and releases in separate frames without interleaving later input', () => {
  const {context,sent,timers}=fixture();
  context.pasteKeys();
  context.input({type:'later key'});
  context.flush();
  assert.deepEqual(sent,[[{type:'press',code:29},{type:'press',code:47}]]);
  assert.equal(timers[0].delay,100);
  timers[0].callback();
  assert.deepEqual(sent,[
    [{type:'press',code:29},{type:'press',code:47}],
    [{type:'release',code:47},{type:'release',code:29}],
    [{type:'later key'}],
  ]);
});

test('the delayed paste release cannot enter a replacement session', () => {
  const {context,sent,timers}=fixture();
  context.pasteKeys();
  context.generation++;
  context.remote={applyInputs:()=>assert.fail('stale paste sent to replacement session')};
  timers[0].callback();
  assert.equal(sent.length,1);
});

test('RDP clipboard offers serialize and a late acknowledgement cannot enable a later offer', async () => {
  const sent=[], timers=new Map();
  let timer=0;
  const context=vm.createContext({
    remote:{},generation:1,controlling:()=>true,files:{ready(){}},clipboard:{wake(){}},message(){},
    setTimeout:callback=>{timers.set(++timer,callback);return timer;},
    clearTimeout:id=>timers.delete(id),
  });
  vm.runInContext(clipboardCode,context);
  context.clipboardResponse(true);
  const first=context.publishClipboard(()=>sent.push('text'));
  const second=context.publishClipboard(()=>sent.push('file'));
  const third=context.publishClipboard(()=>sent.push('later'));
  const failures=[assert.rejects(second,/确认超时/),assert.rejects(third,/会话已变更/)];
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(sent,['text']);
  context.clipboardResponse(true);
  await first;
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(sent,['text','file']);
  [...timers.values()][0]();
  context.clipboardResponse(true);
  await Promise.all(failures);
  assert.deepEqual(sent,['text','file']);
});
test('a trailing coalesced move happens after the earlier button press', () => {
  const { context, sent } = fixture();
  context.pointer = { x: 5, y: 6 };
  context.input({ type: 'down' });
  context.pointer = { x: 50, y: 60 };
  context.pointer = { x: 70, y: 80 };
  context.flush();
  assert.deepEqual(sent[0], [
    { type: 'move', x: 5, y: 6 },
    { type: 'down' },
    { type: 'move', x: 70, y: 80 },
  ]);
});

test('RDP scales pointer coordinates and preserves vertical then horizontal wheel order', () => {
  const {context, sent} = fixture();
  const handlers = {};
  context.canvas = {
    width: 800, height: 600, getBoundingClientRect: () => ({left: 10, top: 20, width: 400, height: 300}),
    addEventListener: (name, handler) => { handlers[name] = handler; },
  };
  context.iron.RotationUnit = {Pixel: 0, Line: 1, Page: 2};
  context.iron.DeviceEvent.wheelRotations = (vertical, amount, unit) => ({vertical, amount, unit});
  vm.runInContext(source.slice(source.indexOf('function pointerAt('), source.indexOf('let handledAt')), context);
  handlers.pointermove({clientX: 410, clientY: 170});
  handlers.wheel({deltaMode: 1, deltaY: -40000, deltaX: 1.6, preventDefault() {}});
  handlers.wheel({deltaMode: 9, deltaY: 0, deltaX: 40000, preventDefault() {}});
  context.flush();
  assert.deepEqual(sent[0], [
    {type: 'move', x: 799, y: 300},
    {vertical: true, amount: 32767, unit: 1},
    {vertical: false, amount: -2, unit: 1},
    {vertical: false, amount: -32767, unit: 0},
  ]);
});
