// 真实 Worker 终态回归；异常与主动关闭都不能让录屏清理请求悬挂。
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
const server = createServer(async (req, res) => {
  res.setHeader('Content-Type', req.url.split('?')[0].endsWith('.js') ? 'text/javascript' : 'text/html');
  res.end(
    req.url === '/recording-storage.js'
      ? await readFile(new URL('../packages/viewer/recording-storage.js', import.meta.url))
      : req.url === '/recording-writer.js?fail'
        ? 'throw new Error("worker load failure");'
        : req.url === '/recording-writer.js'
          ? await readFile(new URL('../packages/viewer/recording-writer.js', import.meta.url))
          : '<html data-product-id="fixture-alpha"></html>',
  );
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const results = await page.evaluate(async () => {
    const OriginalWorker = Worker;
    // 保留真实 Worker 加载和崩溃，仅选择故障脚本。
    globalThis.Worker = class extends OriginalWorker {
      constructor(url, options) {
        url.search = '?fail';
        super(url, options);
      }
    };
    const { recordingJournal } = await import('/recording-storage.js');
    const outcome = (promise) =>
      Promise.race([
        promise.then(
          () => 'resolved',
          () => 'rejected',
        ),
        new Promise((resolve) => setTimeout(() => resolve('timeout'), 2000)),
      ]);
    const failed = recordingJournal();
    const first = await outcome(failed.request('open', { name: 'test.mp4' }));
    const afterError = await outcome(failed.request('close'));
    failed.terminate();
    globalThis.Worker = OriginalWorker;
    const closed = recordingJournal();
    const pending = outcome(closed.request('open', { name: 'test.mp4' }));
    closed.terminate();
    return {
      first,
      afterError,
      pending: await pending,
      afterTerminate: await outcome(closed.request('close')),
    };
  });
  assert.deepEqual(results, {
    first: 'rejected',
    afterError: 'rejected',
    pending: 'rejected',
    afterTerminate: 'rejected',
  });
  const journals = await page.evaluate(async () => {
    const { recordingJournal } = await import('/recording-storage.js');
    const alpha = recordingJournal();
    document.documentElement.dataset.productId = 'fixture-beta';
    const beta = recordingJournal();
    try {
      await alpha.request('open', { name: 'alpha.mp4', product: 'fixture-beta' });
      await alpha.request('write', { bytes: new Uint8Array([1]).buffer });
      await alpha.request('close');
      return { alpha: await alpha.request('list'), beta: await beta.request('list') };
    } finally {
      alpha.terminate();
      beta.terminate();
    }
  });
  assert.deepEqual(journals, { alpha: [{ name: 'alpha.mp4', size: 1 }], beta: [] });
  console.log(JSON.stringify(results));
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
