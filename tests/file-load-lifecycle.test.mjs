import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installFileLoadLifecycle } from './file-load-lifecycle.mjs';

test('phase timeout aborts actual siblings and waits their completion before release', async () => {
  installFileLoadLifecycle();
  const records = [];
  const work = globalThis.__fileLoadTools.scope(records);
  let active = 0;
  const operation = () => {
    active++;
    return work.track(
      new Promise((_, reject) =>
        work.signal.addEventListener(
          'abort',
          () => {
            setTimeout(() => {
              active--;
              reject(work.signal.reason);
            }, 20);
          },
          { once: true },
        ),
      ),
    );
  };
  await assert.rejects(
    work.deadline(Promise.all([operation(), operation()]), 10, 'test deadline'),
    /test deadline/,
  );
  assert.equal(work.signal.aborted, true);
  assert.equal(active, 0);
  await work.drain();
  delete globalThis.__fileLoadTools;
});

test('first failure cancels siblings even when Promise.all already rejected', async () => {
  installFileLoadLifecycle();
  const work = globalThis.__fileLoadTools.scope([]);
  let joined = false;
  const sibling = work.track(
    new Promise((resolve) =>
      work.signal.addEventListener(
        'abort',
        () => {
          setTimeout(() => {
            joined = true;
            resolve();
          }, 20);
        },
        { once: true },
      ),
    ),
  );
  const failure = work.track(Promise.reject(new Error('first failure')));
  await assert.rejects(
    work.deadline(Promise.all([failure, sibling]), 1000, 'late'),
    /first failure/,
  );
  assert.equal(joined, true);
  delete globalThis.__fileLoadTools;
});

test('graceful completion waits lease handoff before closing a partial record', async () => {
  installFileLoadLifecycle();
  const events = [];
  let handoff;
  const maintenance = new Promise((resolve) => {
    handoff = resolve;
  });
  const record = {
    maintenance,
    stop: {
      abort: () => {
        events.push('handoff');
        setTimeout(() => {
          events.push('maintained');
          handoff();
        }, 10);
      },
    },
    signal: {
      close: () => {
        events.push('signal-close');
      },
    },
  };
  const work = globalThis.__fileLoadTools.scope([record]);
  await work.cancel();
  await work.drain();
  assert.deepEqual(events, ['handoff', 'maintained', 'signal-close']);
  delete globalThis.__fileLoadTools;
});

test('upload acknowledgement is bounded and oversize cancels/releases its reader', async () => {
  installFileLoadLifecycle();
  let canceled = false;
  const body = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(1024));
    },
    cancel() {
      canceled = true;
    },
  });
  await assert.rejects(globalThis.__fileLoadTools.text({ body }), /size limit/);
  assert.equal(canceled, true);
  assert.equal(body.locked, false);
  assert.equal(
    await globalThis.__fileLoadTools.text(new Response('123:64:fixture')),
    '123:64:fixture',
  );
  delete globalThis.__fileLoadTools;
});

test(
  'nested setup deadlines cancel work without joining their own parent',
  { timeout: 1000 },
  async () => {
    installFileLoadLifecycle();
    const work = globalThis.__fileLoadTools.scope([]);
    const operation = new Promise((_, reject) =>
      work.signal.addEventListener('abort', () => reject(work.signal.reason), { once: true }),
    );
    await assert.rejects(
      work.deadline(work.deadline(operation, 10, 'inner deadline'), 500, 'outer deadline'),
      /inner deadline/,
    );
    await work.drain();
    delete globalThis.__fileLoadTools;
  },
);
