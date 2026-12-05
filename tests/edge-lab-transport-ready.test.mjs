import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { waitForViewerTransport } from './edge-lab-transport-ready.mjs';

let browser;
before(async () => {
  browser = await chromium.launch({ channel: 'chromium', headless: true });
});
after(async () => {
  await browser?.close();
});

test('a ready login form does not imply that the asynchronous SDK import has published its promise', async () => {
  const page = await browser.newPage();
  try {
    await page.setContent('<iframe></iframe>');
    const view = page.frames()[1];
    await view.evaluate(() => {
      document.body.innerHTML = '<form id="login-form" data-ready="1"></form>';
      setTimeout(() => {
        document.documentElement.dataset.productId = 'fixture-brand';
        window[`${document.documentElement.dataset.productId}-transport-ready`] = Promise.resolve({ state: { path: 'turn' } });
      }, 100);
    });
    assert.deepEqual(await waitForViewerTransport(view), { path: 'turn' });
  } finally {
    await page.close();
  }
});

test('an SDK authorization failure remains a failure', async () => {
  const page = await browser.newPage();
  try {
    await page.evaluate(() => {
      document.documentElement.dataset.productId = 'fixture-brand';
      window[`${document.documentElement.dataset.productId}-transport-ready`] = Promise.reject(new Error('SDK_auth_denied'));
      window[`${document.documentElement.dataset.productId}-transport-ready`].catch(() => {});
    });
    await assert.rejects(waitForViewerTransport(page), /SDK_auth_denied/);
  } finally {
    await page.close();
  }
});
