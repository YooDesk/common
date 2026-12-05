import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, deferred, until, file } from './desk-files-harness.mjs';

test('create dialog binds directory, refuses invalid name and does not submit after view switch', async () => {
  const h = harness(async (body) => (body.action === 'files.list' ? undefined : {}));
  await h.el('files').click();
  await until(() => h.el('file-list').attributes['aria-busy'] === 'false');
  h.el('file-new').click();
  h.el('file-name').value = '../escape';
  const submit = () => h.el('file-dialog-form').handlers.submit({ preventDefault() {} });
  await submit();
  assert(!h.calls.some((c) => c.action === 'files.create'));
  h.el('file-name').value = '空白.txt';
  await submit();
  assert(
    h.calls.some((c) => c.action === 'files.create' && c.path === '空白.txt' && c.kind === 'file'),
  );
  h.el('file-mkdir').click();
  h.state.readonly = true;
  h.state.inputVersion++;
  await h.controller.pause();
  h.el('file-name').value = 'stale';
  await submit();
  assert(!h.calls.some((c) => c.path === 'stale'));
  assert.equal(h.el('file-dialog').open, false);
});

test('stream upload confirms no bytes before completion and cancellation never commits', async () => {
  const held = deferred();
  let writes = 0;
  const h = harness(async (body) => {
    if (body.action === 'files.upload') return { transfer_id: 1, size: 131072 };
    if (body.action === 'files.stream') {
      writes++; await held.promise;
      return { offset: body.bytes };
    }
    return {};
  });
  h.upload(file('progress', 131072));
  await until(() => writes === 1);
  // 在计时合并之外触发一次渲染，检查已由服务端确认的进度。
  h.controller.updateAvailability();
  assert(h.rows()[0].children[0].children[1].textContent.includes('0%'));
  await h.action('取消 progress').click();
  held.resolve();
  await until(() => h.calls.some((c) => c.action === 'files.cancel'));
  assert(!h.calls.some((c) => c.action === 'files.commit'));
});
