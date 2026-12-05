// 真实 Worker 终态回归；异常与主动关闭都不能让录屏清理请求悬挂。
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
const root = process.argv[2];
const server = createServer(async (req, res) => {
  res.setHeader('Content-Type', req.url.endsWith('.js') ? 'text/javascript' : 'text/html');
  res.end(
    req.url === '/recording-storage.js'
      ? await readFile(`${root}/frontend/packages/viewer/recording-storage.js`)
      : req.url === '/recording-writer.js'
        ? 'if (self.location.search) throw new Error("worker load failure"); self.onmessage = () => {};'
        : '<html></html>',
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
  console.log(JSON.stringify(results));
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
