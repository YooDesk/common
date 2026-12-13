import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, file, deferred, until } from './desk-files-harness.mjs';

test('late write after cancel cannot update another queued transfer', async () => {
  const writes = [deferred(), deferred()];
  let next = 0,
    count = 0;
  const h = harness(async (body) => {
    if (body.action === 'files.upload') return { transfer_id: ++next, size: 1 };
    if (body.action === 'files.stream') {
      await writes[count++].promise;
      return { offset: 1 };
    }
    if (body.action === 'files.cancel') return {};
  });
  h.upload(file('a'));
  await until(() => count === 1);
  await h.action('取消 a').click();
  assert.equal(h.rows()[0].dataset.state, 'cancelled');
  h.upload(file('b'));
  assert.equal(count, 1);
  writes[0].resolve();
  await until(() => count === 2);
  assert.equal(h.rows()[0].dataset.state, 'cancelled');
  assert.equal(h.rows()[1].dataset.state, 'uploading');
  assert.equal(h.el('file-cancel').disabled, false);
  await h.el('file-cancel').click();
  writes[1].resolve();
  await until(() => h.calls.filter((c) => c.action === 'files.cancel').length === 2);
  assert.equal(
    h.calls.some((c) => c.action === 'files.commit'),
    false,
  );
});

test('begin reserves queue before response and late cancelled begin is reclaimed', async () => {
  const begin = deferred();
  const h = harness(async (body) => {
    if (body.action === 'files.upload') return begin.promise;
    if (body.action === 'files.cancel') return {};
  });
  h.upload(file('a'), file('b'));
  assert.equal(h.calls.filter((c) => c.action === 'files.upload').length, 1);
  await h.el('file-cancel').click();
  begin.resolve({ transfer_id: 7, size: 1 });
  await until(() => h.calls.some((c) => c.action === 'files.cancel' && c.transfer_id === 7));
  assert.equal(
    h.calls.some((c) => c.action === 'files.stream'),
    false,
  );
  assert(h.rows().every((row) => row.dataset.state === 'cancelled'));
});

test('switch to view and back before begin returns cannot resume old upload', async () => {
  const begin = deferred();
  const h = harness(async (body) => (body.action === 'files.upload' ? begin.promise : {}));
  h.upload(file());
  h.state.readonly = true;
  h.state.inputVersion++;
  await h.controller.pause();
  h.state.readonly = false;
  h.state.inputVersion++;
  begin.resolve({ transfer_id: 8, size: 1 });
  await until(() => h.calls.some((c) => c.action === 'files.cancel'));
  assert.equal(
    h.calls.some((c) => c.action === 'files.stream'),
    false,
  );
  assert.equal(h.rows()[0].dataset.state, 'cancelled');
});

test('session teardown reclaims late begin using original session', async () => {
  const begin = deferred();
  const h = harness(async (body) => (body.action === 'files.upload' ? begin.promise : {}));
  h.upload(file());
  h.state.sessionId = null;
  h.controller.teardown();
  h.state.sessionId = 'new';
  begin.resolve({ transfer_id: 9, size: 1 });
  await until(() => h.calls.some((c) => c.action === 'files.cancel'));
  assert.equal(h.calls.at(-1).url, '/desk/sessions/s/endpoint/');
  assert.equal(
    h.calls.some((c) => c.action === 'files.stream'),
    false,
  );
});

test('already removed transfers release the queue once without blocking later uploads', async () => {
  for (const status of [404, 410]) {
    const write = deferred();
    const panel = harness(async (body) => {
      if (body.action === 'files.upload') return {transfer_id: body.path, size: body.size};
      if (body.action === 'files.stream') return write.promise;
      if (body.action === 'files.cancel') throw Object.assign(new Error('gone'), {status});
      return {};
    });
    panel.upload(file('first'), file('next', 0));
    await until(() => panel.calls.some((call) => call.action === 'files.stream'));
    await panel.action('取消 first').click();
    write.resolve({offset: 1});
    await until(() => panel.rows()[1].dataset.state === 'completed');
    assert.equal(panel.calls.filter((call) => call.action === 'files.cancel').length, 1);
    assert.equal(panel.rows()[0].dataset.state, 'cancelled');
  }
});

test('cancel failure remains visible and blocks next transfer', async () => {
  const write = deferred();
  const h = harness(async (body) => {
    if (body.action === 'files.upload') return { transfer_id: 1, size: 1 };
    if (body.action === 'files.stream') {
      await write.promise;
      return { offset: 1 };
    }
    if (body.action === 'files.cancel') throw new Error('cleanup unavailable');
  });
  h.upload(file('a'), file('b'));
  await until(() => h.calls.some((c) => c.action === 'files.stream'));
  await h.el('file-cancel').click();
  write.resolve();
  await until(() => h.el('file-error').textContent.includes('cleanup unavailable'));
  assert.equal(h.calls.filter((c) => c.action === 'files.upload').length, 1);
  assert.equal(h.el('file-upload').disabled, true);
});
