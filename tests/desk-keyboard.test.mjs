import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';

const source = await readFile(new URL('../packages/desk/app.js', import.meta.url), 'utf8');
const start = source.indexOf('  var CONTROL_KEYS =');
const end = source.indexOf('  canvas.tabIndex = 0;', start);
function fixture() {
  const handlers = {}, inputs = [];
  const state = {readonly: false, platform: {os: 'windows'}};
  const context = vm.createContext({
    state, canvas: {addEventListener: (name, fn) => {handlers[name] = fn;}},
    window: {addEventListener() {}},
    document: {addEventListener() {}},
    handleShortcut: () => false,
    sendInput: value => inputs.push(value),
    sendKey: value => inputs.push({type: 'key', ...value}),
    sendInputs: values => inputs.push(...values),
  });
  vm.runInContext(source.slice(start, end), context);
  function key(kind, key, code, flags = {}) {
    handlers[kind]({key, code, preventDefault() {}, ...flags});
  }
  return {state, context, inputs, handlers, key};
}

test('pinyin letters reach the remote IME as paired keys, including repeats', () => {
  const f = fixture();
  f.key('keydown', 'n', 'KeyN');
  f.key('keydown', 'n', 'KeyN', {repeat: true});
  f.key('keyup', 'n', 'KeyN');
  f.key('keydown', 'i', 'KeyI');
  f.key('keyup', 'i', 'KeyI');
  assert.deepEqual(f.inputs.map(p => [p.layout, p.down, p.text]), [
    ['n', true, undefined], ['n', true, undefined], ['n', false, undefined],
    ['i', true, undefined], ['i', false, undefined],
  ]);
});

test('releasing Shift before a letter and moving focus release the original keys', () => {
  const f = fixture();
  f.key('keydown', 'Shift', 'ShiftLeft');
  f.key('keydown', 'A', 'KeyA', {shiftKey: true});
  f.key('keyup', 'Shift', 'ShiftLeft');
  f.key('keyup', 'a', 'KeyA');
  assert.equal(f.inputs.at(-1).layout, 'A');
  assert.equal(f.inputs.at(-1).down, false);
  f.key('keydown', 'Control', 'ControlLeft');
  f.key('keydown', 'c', 'KeyC', {ctrlKey: true});
  f.handlers.blur();
  assert.deepEqual(f.inputs.slice(-2).map(p => [p.control || p.layout, p.down]), [[4, false], ['c', false]]);
});

test('view-only and old-session releases send no keys', () => {
  const f = fixture();
  f.state.readonly = true;
  f.key('keydown', 'n', 'KeyN');
  f.key('keyup', 'n', 'KeyN');
  assert.equal(f.inputs.length, 0);
  f.state.readonly = false;
  f.key('keydown', 'n', 'KeyN');
  vm.runInContext('pressedKeyboard.clear()', f.context);
  f.key('keyup', 'n', 'KeyN');
  assert.equal(f.inputs.length, 1);
});

// Linux 同样发送布局键的按下/松开边沿，由远端输入法处理。
test('Ubuntu sends layout key edges and keeps shortcuts as keys', () => {
  const f = fixture();
  f.state.platform.os = 'linux';
  f.key('keydown', 'n', 'KeyN');
  f.key('keyup', 'n', 'KeyN');
  assert.deepEqual(f.inputs.map(p => [p.layout, p.down, p.text]), [
    ['n', true, undefined], ['n', false, undefined],
  ]);
  f.key('keydown', 'c', 'KeyC', {ctrlKey: true});
  f.key('keyup', 'c', 'KeyC');
  assert.deepEqual(f.inputs.slice(-2).map(p => [p.layout, p.down]), [['c', true], ['c', false]]);
});
