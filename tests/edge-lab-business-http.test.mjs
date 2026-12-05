import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { installBusinessHTTPTrace } from './edge-lab-business-http.mjs';
import { productID } from './product-id.mjs';

let browser;
before(async () => {
  browser = await chromium.launch({ channel: 'chromium', headless: true });
});
after(async () => {
  await browser?.close();
});

test('synthetic JSON responses are diagnosed without recording their secrets', async () => {
  const page = await browser.newPage();
  try {
    await page.evaluate(() => {
      window.fetch = async () => new Response(JSON.stringify({ credential_ref: 'test-secret' }));
    });
    await installBusinessHTTPTrace(page);
    const result = await page.evaluate(async (path) => {
      const response = await fetch(path, {
        method: 'POST',
      });
      return { value: await response.json(), trace: window.__labBusinessHTTPTrace };
    }, `/${productID}/webclient/rdp/api/v2/credentials/`);
    assert.equal(result.value.credential_ref, 'test-secret');
    assert.equal(result.trace.requests[0].status, 200);
    assert.ok(result.trace.requests[0].json_bytes > 0);
    assert.equal(JSON.stringify(result.trace).includes('test-secret'), false);
  } finally {
    await page.close();
  }
});

test('an empty failed response preserves both its status and JSON parsing failure', async () => {
  const page = await browser.newPage();
  try {
    await page.evaluate(() => {
      window.fetch = async () =>
        new Response('', { status: 503, headers: { 'content-length': '0' } });
    });
    await installBusinessHTTPTrace(page);
    await assert.rejects(
      page.evaluate(async (path) => {
        await (await fetch(path, { method: 'POST' })).json();
      }, `/${productID}/webclient/rdp/api/v2/sessions/`),
      /Unexpected end of JSON input/,
    );
    const trace = await page.evaluate(() => window.__labBusinessHTTPTrace);
    assert.equal(trace.requests[0].status, 503);
    assert.equal(trace.requests[0].json_bytes, 0);
    assert.equal(trace.requests[0].json_error, 'SyntaxError');
  } finally {
    await page.close();
  }
});
