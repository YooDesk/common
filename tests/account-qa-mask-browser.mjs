// Standalone real-browser regression with fixed fake values; no account service.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountScreenshot, accountFormAction } from './account-qa-helpers.mjs';

const root = await mkdtemp(join(tmpdir(), 'gateway-qa-mask-'));
const executablePath = process.env.REMOTE_ACCESS_QA_BROWSER || (process.platform === 'win32' ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : undefined);
let browser;
try {
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  await page.setContent(`<base href="https://qa.example.test/"><form action="/expected" method="post">
    <input name="email" value="fixture@example.test"><input name="code" value="654321">
    <input name="password" type="text" value="fake-password"><button>Submit</button></form>`);
  const controls = page.locator('input');
  const rectangles = await controls.evaluateAll((items) => items.map((item) => {
    const box = item.getBoundingClientRect();
    return { x: box.x, y: box.y, width: box.width, height: box.height };
  }));
  const original = await controls.evaluateAll((items) => items.map((item) => item.value));
  const capture = await accountScreenshot(page, { path: join(root, 'masked.png') });
  assert.deepEqual(await controls.evaluateAll((items) => items.map((item) => item.value)), original);
  const masked = await page.evaluate(async ({ image, rectangles }) => {
    const img = new Image();
    img.src = `data:image/png;base64,${image}`;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = img.width; canvas.height = img.height;
    const context = canvas.getContext('2d');
    context.drawImage(img, 0, 0);
    return rectangles.every((box) => [0.25, 0.5, 0.75].every((fraction) => {
      const pixel = context.getImageData(Math.floor(box.x + box.width * fraction), Math.floor(box.y + box.height / 2), 1, 1).data;
      return pixel[0] === 0 && pixel[1] === 0 && pixel[2] === 0 && pixel[3] === 255;
    }));
  }, { image: capture.toString('base64'), rectangles });
  assert.equal(masked, true);
  assert.deepEqual(await accountFormAction(page.getByRole('button')), { url: 'https://qa.example.test/expected', method: 'POST' });
  console.log('QA screenshot masks verified in real browser; form values preserved');
} finally {
  await browser?.close();
  await rm(root, { recursive: true, force: true });
}
