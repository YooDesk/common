import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';

const source = await readFile(new URL('../packages/desk/app.js', import.meta.url), 'utf8');
const begin = source.indexOf('  var videoOutputGaps = [];');
const end = source.indexOf('  function ensureDecoder(', begin);
assert(begin >= 0 && end > begin);

test('decode output intervals and idle age are bounded and measured separately', () => {
  const context = vm.createContext({});
  vm.runInContext(source.slice(begin, end), context);
  assert.equal(context.videoOutputSummary(0).p95Ms, null);
  for (let i = 0; i <= 300; i++) context.recordVideoOutput(i * 7);
  const regular = context.videoOutputSummary(2100);
  assert.equal(regular.samples, 256);
  assert.equal(regular.p95Ms, 7);
  assert.equal(regular.maxMs, 7);
  const idle = context.videoOutputSummary(4100);
  assert.equal(idle.sinceLastMs, 2000);
  assert.equal(idle.maxMs, 7); // 没有新画面不能被凭空记为已发生的输出卡顿。
  context.recordVideoOutput(4140);
  assert.equal(context.videoOutputSummary(4140).maxMs, 2040);
});
