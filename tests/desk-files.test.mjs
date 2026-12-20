import { productName } from './product-id.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, file, deferred, until } from './desk-files-harness.mjs';

test('file audit requires managed availability and explicit consent per session', async () => {
  const fixture = harness(async (body) => {
    if (body.action === 'files.list') return { path: '/test', entries: [], file_audit_available: true };
    if (body.action === 'files.upload') return { transfer_id: 1, size: 0 };
    return {};
  });
  await fixture.el('files').click();
  await until(() => fixture.el('file-path').dataset.path === '/test');
  fixture.upload(file('private.txt', 0));
  await until(() => fixture.rows()[0].dataset.state === 'completed');
  const label = fixture.el('file-browser').lastChild;
  assert.equal(label.hidden, false);
  const [consent] = label.querySelectorAll('input');
  consent.checked = true;
  fixture.upload(file('approved.txt', 0));
  await until(() => fixture.rows()[1].dataset.state === 'completed');
  assert.deepEqual(fixture.calls.filter(call => call.action === 'files.upload').map(call => call.audit), [undefined, true]);
  fixture.controller.teardown();
  assert.equal(consent.checked, false);
  assert.equal(label.hidden, true);
});

test('renewing consent does not reauthorize previously queued files', async () => {
  const first = deferred();
  const fixture = harness(async body => {
    if (body.action === 'files.list') return { path: '/test', entries: [], file_audit_available: true };
    if (body.action === 'files.upload') return body.path === 'active' ? first.promise : { transfer_id: body.path, size: 0 };
    return {};
  });
  await fixture.el('files').click();
  await until(() => fixture.el('file-path').dataset.path === '/test');
  const [consent] = fixture.el('file-browser').lastChild.querySelectorAll('input');
  const setConsent = checked => {
    consent.checked = checked;
    consent.handlers.change();
  };
  setConsent(true);
  fixture.upload(file('active', 0), file('queued', 0));
  setConsent(false);
  setConsent(true);
  fixture.upload(file('new', 0));
  first.resolve({ transfer_id: 1, size: 0 });
  await until(() => fixture.rows()[2].dataset.state === 'completed');
  assert.deepEqual(fixture.calls.filter(call => call.action === 'files.upload').map(call => call.audit), [true, undefined, true]);
});

test('batch continues after failure and retries only on explicit action', async () => {
  const h = harness(async (body) => {
    if (body.action === 'files.upload') {
      if (body.path === 'exists') throw new Error('permission denied');
      return { transfer_id: 1, size: body.size };
    }
    if (body.action === 'files.stream') return { offset: 1 };
    return {};
  });
  h.upload(file('exists'), file('ok'));
  await until(() => h.rows()[1].dataset.state === 'completed');
  assert.equal(h.rows()[0].dataset.state, 'failed');
  assert.match(h.rows()[0].children[0].children[1].textContent, /permission denied/);
  assert.equal(h.calls.filter((c) => c.action === 'files.upload').length, 2);
  h.action('重试 exists').click();
  await until(() => h.calls.filter((c) => c.action === 'files.upload').length === 3);
});

test('upload result displays the final automatically allocated name', async () => {
  const h = harness(async (body) => {
    if (body.action === 'files.upload') return { transfer_id: 1, size: 1, name: '报告 (2).txt' };
    if (body.action === 'files.stream') return { offset: 1 };
    if (body.action === 'files.commit') return { committed: true, name: '报告 (3).txt' };
    return {};
  });
  h.upload(file('报告.txt'));
  await until(() => h.rows()[0].dataset.state === 'completed');
  assert.match(h.rows()[0].children[0].children[1].textContent, /保存为 报告 \(3\).txt/);
});

test('selection stays bound to opened directory while breadcrumbs return to system root', async () => {
  const begin = deferred();
  let beginCount = 0;
  const h = harness(async (body) => {
    if (body.action === 'files.list')
      return {
        root: '/test',
        path: `/test${body.path ? '/' + body.path : ''}`,
        platform: 'unix',
        entries: body.path ? [] : [{ name: 'opened', type: 'directory' }],
      };
    if (body.action === 'files.upload') {
      beginCount++;
      if (beginCount === 1) return begin.promise;
      return { transfer_id: beginCount, size: 0 };
    }
    return {};
  });
  await h.el('files').click();
  await until(() => h.el('file-list').children[0]?.dataset.name === 'opened');
  h.el('file-list').children[0].children[1].click();
  await until(() => h.el('file-path').dataset.path === '/test/opened');
  h.upload(file('a', 0), file('b', 0));
  await h.crumb('/').click();
  await until(() => h.calls.some((c) => c.action === 'files.list' && c.root_id === 'system'));
  begin.resolve({ transfer_id: 1, size: 0 });
  await until(() => h.rows()[1].dataset.state === 'completed');
  assert.deepEqual(
    h.calls.filter((c) => c.action === 'files.upload').map((c) => c.path),
    ['opened/a', 'opened/b'],
  );
  assert(h.calls.filter((c) => c.action === 'files.upload').every((c) => c.root_id === 'default'));
});

test('explicit retry keeps the original directory but uses the current input generation', async () => {
  let attempts = 0;
  const panel = harness(async (body) => {
    if (body.action === 'files.list') {
      return {path: '/' + body.path, entries: [{name: 'source', type: 'directory'}]};
    }
    if (body.action === 'files.upload') {
      if (++attempts === 1) throw new Error('not available');
      return {transfer_id: 7, size: 0};
    }
    return {};
  });
  await panel.el('files').click();
  await until(() => panel.el('file-list').children.length);
  await panel.el('file-list').children[0].children[1].click();
  panel.upload(file('retry', 0));
  await until(() => panel.rows()[0].dataset.state === 'failed');
  await panel.crumb('/').click();
  panel.state.inputVersion++;
  panel.action('重试 retry').click();
  await until(() => panel.rows()[1].dataset.state === 'completed');
  const uploads = panel.calls.filter((call) => call.action === 'files.upload');
  assert.deepEqual(uploads.map(({path, root_id}) => [path, root_id]), [['source/retry', 'default'], ['source/retry', 'default']]);
});

test('stale directory response cannot overwrite newer navigation', async () => {
  const first = deferred();
  const h = harness(async (body) =>
    body.path === 'old'
      ? first.promise
      : {
          root: '/test',
          path: `/test/${body.path}`,
          platform: 'unix',
          entries: body.path
            ? []
            : [
                { name: 'old', type: 'directory' },
                { name: 'new', type: 'directory' },
              ],
        },
  );
  await h.el('files').click();
  await until(() => h.el('file-list').children.length === 2);
  const old = h.el('file-list').children.find((row) => row.dataset.name === 'old');
  const recent = h.el('file-list').children.find((row) => row.dataset.name === 'new');
  old.children[1].click();
  recent.children[1].click();
  await until(() => h.el('file-path').dataset.path === '/test/new');
  first.resolve({
    path: '/test/old',
    platform: 'unix',
    entries: [{ name: 'stale', type: 'file', size: 1 }],
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.el('file-path').dataset.path, '/test/new');
  assert.equal(
    h.el('file-list').children.some((row) => row.dataset.name === 'stale'),
    false,
  );
});

test('Windows breadcrumbs show My Computer, drive ancestors and default storage button', async () => {
  const h = harness(async (body) => {
    if (body.action === 'files.list')
      return {
        path: body.root_id === 'drive-C' ? 'C:\\' : 'C:\\Users\\coder\\Downloads',
        platform: 'windows',
        entries: [],
      };
    if (body.action === 'files.roots')
      return {
        platform: 'windows',
        roots: [
          { id: 'drive-C', path: 'C:\\' },
          { id: 'drive-D', path: 'D:\\' },
        ],
      };
    if (body.action === 'files.upload') return { transfer_id: 1, size: 0 };
    return {};
  });
  await h.el('files').click();
  await until(() => h.el('file-path').dataset.path === 'C:\\Users\\coder\\Downloads');
  assert(h.crumb('C:\\Users\\coder'));
  await h.crumb('我的电脑').click();
  await until(() => h.el('file-path').dataset.path === '我的电脑');
  assert.equal(h.el('file-upload').disabled, true);
  h.upload(file('blocked', 0));
  assert.equal(
    h.calls.some((c) => c.action === 'files.upload'),
    false,
  );
  h.el('file-list').children[0].children[1].click();
  await until(() => h.el('file-path').dataset.path === 'C:\\');
  h.upload(file('chosen', 0));
  await until(() => h.rows()[0].dataset.state === 'completed');
  assert.equal(h.calls.find((c) => c.action === 'files.upload').root_id, 'drive-C');
  await h.el('file-default').click();
  await until(() => h.el('file-path').dataset.path === 'C:\\Users\\coder\\Downloads');
  assert.equal(h.calls.at(-1).root_id, 'default');
});

test('every Unix breadcrumb opens its absolute ancestor using a root relative request', async () => {
  const h = harness(async (body) => ({
    path: body.root_id === 'default' ? `/home/coder/Downloads/${productName}` : '/' + body.path,
    platform: 'unix',
    entries: [],
  }));
  await h.el('files').click();
  await until(() => h.crumb('/home/coder'));
  await h.crumb('/home/coder').click();
  assert.equal(h.calls.at(-1).path, 'home/coder');
  assert.equal(h.calls.at(-1).root_id, 'system');
  assert.equal(h.el('file-path').dataset.path, '/home/coder');
  await h.crumb('/').click();
  assert.equal(h.calls.at(-1).path, '');
  await h.el('file-default').click();
  assert.equal(h.el('file-path').dataset.path, `/home/coder/Downloads/${productName}`);
});

test('view mode prevents navigation, uploads and drag drops from sending operations', async () => {
  const h = harness(async () => {
    throw new Error('should not send');
  });
  h.state.readonly = true;
  h.controller.updateAvailability();
  h.upload(file());
  await h.el('files').click();
  await h.el('file-refresh').click();
  h.el('file-browser').handlers.drop({ preventDefault() {}, dataTransfer: { files: [file()] } });
  assert.equal(h.calls.length, 0);
  assert.equal(h.el('file-upload').disabled, true);
});

test('queue rejects oversized batch and rejects overlarge file before network operation', async () => {
  const h = harness(async () => {
    throw new Error('should not send');
  });
  h.upload(...Array.from({ length: 33 }, (_, i) => file(String(i))));
  assert.equal(h.calls.length, 0);
  assert.equal(h.rows().length, 0);
  assert.match(h.el('file-error').textContent, /32/);
  h.upload(file('large', 1024 ** 3 + 1));
  assert.equal(h.rows()[0].dataset.state, 'failed');
  assert.equal(h.calls.length, 0);
});

test('download with no progress fails instead of entering infinite read loop', async () => {
  const h = harness(async (body) => {
    if (body.action === 'files.list')
      return { entries: [{ name: 'bad.bin', type: 'file', size: 1 }] };
    if (body.action === 'files.download') return { transfer_id: 1, size: 1 };
    if (body.action === 'files.read') return { offset: 0, data: '', done: false };
    return {};
  });
  await h.el('files').click();
  await until(() => h.el('file-list').children[0]?.dataset.name === 'bad.bin');
  h.el('file-list')
    .querySelectorAll('button')
    .find((node) => node.attributes['aria-label'] === '下载 bad.bin')
    .click();
  await until(() => h.rows()[0].dataset.state === 'failed');
  assert.equal(h.calls.filter((c) => c.action === 'files.read').length, 1);
  assert.equal(
    h.calls.some((c) => c.action === 'files.cancel'),
    true,
  );
});

for (const short of [false, true]) {
  test(short ? 'short binary upload is cancelled without committing' : 'binary upload sends one raw body before commit', async () => {
    const payload = new Blob([Uint8Array.of(0, 255, 42)]);
    Object.defineProperty(payload, 'name', { value: 'raw.bin' });
    let uploads = 0;
    const h = harness(async (body, options) => {
      if (body.action === 'files.upload') return { transfer_id: 7, size: 3 };
      if (options.uploadId !== undefined) {
        uploads++;
        assert.equal(options.uploadId, 7);
        assert.equal(body, payload);
        assert.deepEqual([...new Uint8Array(await body.arrayBuffer())], [0, 255, 42]);
        return { offset: short ? 2 : 3 };
      }
      if (body.action === 'files.commit') return { name: 'raw.bin' };
      return {};
    }, { fileStreams: true });
    h.upload(payload);
    await until(() => h.rows()[0].dataset.state === (short ? 'failed' : 'completed'));
    assert.equal(uploads, 1);
    assert.deepEqual(h.calls.map((call) => call.action), [
      'files.upload', undefined, short ? 'files.cancel' : 'files.commit',
    ]);
  });

  test(short ? 'short file stream is rejected and released' : 'file stream reads multiple chunks with one request', async () => {
    const h = harness((body, options) => {
      if (body.action === 'files.list')
        return { entries: [{ name: 'stream.bin', type: 'file', size: 3 }] };
      if (body.action === 'files.download') return { transfer_id: 1, size: 3 };
      if (body.action === 'files.read') {
        assert.equal(options.binaryResponse, true);
        return new ReadableStream({
          start(controller) {
            controller.enqueue(Uint8Array.of(0, 255));
            if (!short) controller.enqueue(Uint8Array.of(42));
            controller.close();
          },
        });
      }
      return {};
    }, { fileStreams: true });
    await h.el('files').click();
    await until(() => h.el('file-list').children[0]?.dataset.name === 'stream.bin');
    h.el('file-list')
      .querySelectorAll('button')
      .find((node) => node.attributes['aria-label'] === '下载 stream.bin')
      .click();
    await until(() => h.rows()[0].dataset.state === (short ? 'failed' : 'completed'));
    assert.equal(h.calls.filter((call) => call.action === 'files.read').length, 1);
    assert.equal(h.calls.some((call) => call.action === 'files.cancel'), short);
    if (!short) assert.equal(h.window['fixture-brand-desk-diagnostics'].fileDownloaded, 3);
  });
}
