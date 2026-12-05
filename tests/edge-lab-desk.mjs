// 已部署真实桌面的基础验证；凭据只从 stdin 读取，不输出密码、Cookie 或响应载荷。
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';

const config = JSON.parse(readFileSync(0, 'utf8'));
const report = {
  passed: false,
  phase: 'startup',
  decoded_frames: 0,
  secure_context: false,
  canvas: null,
  errors: [],
};
let browser;
try {
  browser = await chromium.launch({
    channel: 'chromium',
    headless: true,
    args: [`--ignore-certificate-errors-spki-list=${config.spki}`],
  });
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', (error) => report.errors.push({ kind: 'page', name: error.name }));
  page.on('response', (response) => {
    if (
      response.status() === 401 &&
      new URL(response.url()).pathname.endsWith('/access/v2/session/') &&
      report.phase === 'navigation'
    ) {
      report.anonymous_session_status = 401;
      return;
    }
    if (response.status() >= 400)
      report.errors.push({
        kind: 'http',
        status: response.status(),
        path: new URL(response.url()).pathname,
      });
  });
  report.phase = 'navigation';
  const response = await page.goto(config.url, { waitUntil: 'domcontentloaded' });
  if (!response?.ok()) throw new Error('navigation_failed');
  report.secure_context = await page.evaluate(
    () => isSecureContext && typeof VideoDecoder === 'function',
  );
  if (!report.secure_context) throw new Error('webcodecs_unavailable');
  report.phase = 'access_password';
  await page.locator('#credential').fill(config.password);
  await page.locator('#login-form button[type=submit]').click();
  report.phase = 'real_frame';
  await page.waitForFunction(() => window[document.documentElement.dataset.productId + '-desk-diagnostics']?.decodedFrames > 1, null, {
    timeout: 35000,
  });
  const state = await page.evaluate(() => {
    const canvas = document.getElementById('screen');
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    let colored = 0;
    for (let i = 0; i < pixels.length; i += 4 * 97)
      if (pixels[i] || pixels[i + 1] || pixels[i + 2]) colored++;
    return {
      decoded: window[document.documentElement.dataset.productId + '-desk-diagnostics'].decodedFrames,
      canvas: { width: canvas.width, height: canvas.height, non_black_samples: colored },
      status: document.getElementById('status').dataset.state,
    };
  });
  report.decoded_frames = state.decoded;
  report.canvas = state.canvas;
  if (state.canvas.non_black_samples === 0 || state.status !== 'active')
    throw new Error('desktop_not_active');
  report.phase = 'pointer';
  await page.mouse.move(320, 240);
  await page.mouse.move(360, 280);
  if (config.screenshot) await page.screenshot({ path: config.screenshot, fullPage: true });
  report.phase = 'complete';
  report.passed = true;
} catch (error) {
  report.failure_type = error.name;
} finally {
  await browser?.close();
}
console.log(JSON.stringify(report));
process.exitCode = report.passed ? 0 : 1;
