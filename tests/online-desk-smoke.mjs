import { chromium } from 'playwright';
import { productID } from './product-id.mjs';
import { readFile } from 'node:fs/promises';

const [connector, viewer, passwordFile] = process.argv.slice(2);
if (!connector || !viewer || !passwordFile) {
  throw new Error('Usage: node online-desk-smoke.mjs CONNECTOR_ORIGIN VIEWER_ORIGIN LOCAL_PASSWORD_FILE');
}
const status = await fetch(new URL('/api/admin/saas/desktop', connector), {
  headers: { 'x-connector-admin-page': '1' },
  signal: AbortSignal.timeout(5000),
});
if (!status.ok) throw new Error(`Connector status returned ${status.status}`);
const device = await status.json();
if (!device.has_account) throw new Error('Connector authorization is required');
const share = new URL(`/${productID}/webclient/desk/`, viewer);
share.searchParams.set('device_id', device.device_id);
const browser = await chromium.launch({ channel: 'chromium', headless: true });
try {
  const page = await browser.newPage();
  const response = await page.goto(share.href);
  if (!response?.ok()) throw new Error(`Viewer returned ${response?.status()}`);
  await page.locator('#credential').fill((await readFile(passwordFile, 'utf8')).trim());
  await page.locator('#login-form button[type=submit]').click();
  try {
    await page.waitForFunction(() => window[document.documentElement.dataset.productId + '-desk-diagnostics']?.decodedFrames > 0, null, { timeout: 25000 });
  } catch (error) {
    const state = await page.evaluate(() => ({
      loginVisible: !document.getElementById('login')?.hidden,
      binaryMessages: window[document.documentElement.dataset.productId + '-desk-diagnostics']?.binaryMessages ?? 0,
      videoMessages: window[document.documentElement.dataset.productId + '-desk-diagnostics']?.videoMessages ?? 0,
      decodeErrors: window[document.documentElement.dataset.productId + '-desk-diagnostics']?.decodeErrors ?? 0,
    }));
    throw new Error(`Desk frame timed out: ${JSON.stringify(state)}`, { cause: error });
  }
  console.log('Desk share decoded a real frame without an account cookie');
} finally {
  await browser.close();
}
