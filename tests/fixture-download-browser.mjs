import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { access } from 'node:fs/promises';
import { chromium } from 'playwright';
import { verifyPlaywrightFixtureDownload } from './fixture-download.mjs';

test('real Chromium fixture downloads bound acquisition and cancel actual HTTP/artifacts', async (t) => {
  const expected = Buffer.from('YooDesk SFTP integration\n');
  const cancelled = new Map();
  const server = http.createServer((req, res) => {
    res.on('close', () => {
      if (!res.writableFinished) cancelled.set(req.url, (cancelled.get(req.url) ?? 0) + 1);
    });
    if (req.url === '/') {
      res.end('<a id="download">download</a>');
      return;
    }
    if (req.url === '/headers-stall') return;
    res.setHeader('Content-Disposition', 'attachment; filename="isolated-fixture.bin"');
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', expected.length + (req.url === '/oversize' ? 1 : 0));
    if (req.url === '/body-stall') {
      res.flushHeaders();
      res.write(expected.subarray(0, 1));
      return;
    }
    res.end(req.url === '/oversize' ? Buffer.concat([expected, Buffer.from('!')]) : expected);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ channel: 'chromium', headless: true });
  try {
    for (const path of ['/payload', '/oversize', '/body-stall', '/headers-stall'])
      await t.test(path, async () => {
        const context = await browser.newContext();
        const page = await context.newPage();
        try {
          await page.goto(origin);
          await page.locator('#download').evaluate((link, path) => {
            link.href = path;
          }, path);
          let artifact;
          const event = page.waitForEvent('download', { timeout: 2000 }).then(async (download) => {
            if (path === '/payload' || path === '/oversize') artifact = await download.path();
            return download;
          });
          const operation = verifyPlaywrightFixtureDownload(
            event,
            () => page.locator('#download').click({ timeout: 2000, noWaitAfter: true }),
            expected,
            { timeoutMs: path.includes('stall') ? 250 : 1500, cancelOwner: () => context.close() },
          );
          if (path === '/payload') await operation;
          else await assert.rejects(operation, path === '/oversize' ? /mismatch/ : /deadline/);
          if (artifact) await assert.rejects(access(artifact), { code: 'ENOENT' });
          if (path.includes('stall')) {
            const end = performance.now() + 2000;
            while (!cancelled.get(path) && performance.now() < end)
              await new Promise((resolve) => setTimeout(resolve, 10));
            assert.equal(cancelled.get(path), 1, 'actual HTTP response was not cancelled');
          }
        } finally {
          await context.close();
        }
      });
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
