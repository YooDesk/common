import { productID } from './product-id.mjs';
// 对已安装的 Windows 服务执行真实 RDP 登录/断开，保持 Desk 浏览器检测会话切换。
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';

const config = JSON.parse(readFileSync(0, 'utf8'));
const report = {
  passed: false,
  phase: 'startup',
  rdp_desktop: false,
  desk_survived_login: false,
  desk_survived_disconnect: false,
};
let browser;
let rdp;
try {
  browser = await chromium.launch({
    channel: 'chromium',
    headless: true,
    args: [`--ignore-certificate-errors-spki-list=${config.spki}`],
  });
  const desk = await browser.newPage();
  const access = async (page, url) => {
    page.setDefaultTimeout(20000);
    const response = await page.goto(url, { waitUntil: 'domcontentloaded' });
    if (!response?.ok()) throw new Error('navigation_failed');
    await page.locator('#credential').fill(config.access_password);
    await page.locator('#login-form button[type=submit]').click();
    await page.waitForFunction(() => !document.body.classList.contains('login-required'));
  };
  report.phase = 'desk_before_rdp';
  await access(desk, config.origin + `/${productID}/webclient/desk/`);
  await desk.waitForFunction(() => window[document.documentElement.dataset.productId + '-desk-diagnostics']?.decodedFrames > 1, null, {
    timeout: 35000,
  });
  report.desk_frames_before = await desk.evaluate(() => window[document.documentElement.dataset.productId + '-desk-diagnostics'].decodedFrames);
  rdp = await browser.newPage();
  report.backend_errors = [];
  await rdp.route('**/rdp/api/v2/sessions/*/', async (route) => {
    if (route.request().method() === 'DELETE') {
      const response = await rdp.request
        .get(route.request().url() + 'challenges/', { ignoreHTTPSErrors: true })
        .catch(() => null);
      const error = response ? (await response.json().catch(() => null))?.data?.error : null;
      if (
        typeof error === 'string' &&
        error.length <= 256 &&
        !report.backend_errors.includes(error)
      )
        report.backend_errors.push(error);
    }
    await route.continue();
  });
  report.requests = [];
  rdp.on('response', (response) => {
    if (report.requests.length < 60)
      report.requests.push({ status: response.status(), path: new URL(response.url()).pathname });
  });
  rdp.on('websocket', (socket) => {
    socket.on('socketerror', () => (report.websocket_error = true));
  });
  rdp.on('response', async (response) => {
    if (!new URL(response.url()).pathname.endsWith('/challenges/') || response.status() !== 200)
      return;
    const error = (await response.json().catch(() => null))?.data?.error;
    if (typeof error === 'string' && error.length <= 256 && !report.backend_errors.includes(error))
      report.backend_errors.push(error);
  });
  report.phase = 'rdp_access';
  await access(rdp, config.origin + `/${productID}/webclient/rdp/?viewer=1&target=local-rdp`);
  await rdp.locator('#toolbar-reveal').hover();
  await rdp.locator('#toolbar').hover();
  await rdp.locator('#connect').click();
  await rdp.locator('#rdp-username').fill(config.username);
  await rdp.locator('#rdp-password').fill(config.password);
  report.phase = 'rdp_login';
  await rdp.locator('#rdp-credentials-form button[type=submit]').click();
  report.certificate_validation = false;
  report.phase = 'rdp_real_desktop';
  await rdp.waitForFunction(
    () => document.querySelector('#status').dataset.state === 'active',
    null,
    { timeout: 60000 },
  );
  await rdp.waitForFunction(
    () => {
      const canvas = document.querySelector('#rdp-screen');
      if (!canvas?.width || !canvas?.height) return false;
      const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
      return data.some((value, index) => index % 4 !== 3 && value > 20);
    },
    null,
    { timeout: 30000 },
  );
  report.rdp_desktop = true;
  if (await rdp.locator('#rdp-certificate').evaluate((dialog) => dialog.open))
    throw new Error('unexpected_certificate_prompt');
  report.phase = 'desk_during_rdp';
  await desk.waitForFunction(
    (before) =>
      window[document.documentElement.dataset.productId + '-desk-diagnostics']?.decodedFrames > before &&
      document.querySelector('#status').dataset.state === 'active',
    report.desk_frames_before,
    { timeout: 40000 },
  );
  report.desk_survived_login = true;
  const beforeDisconnect = await desk.evaluate(() => window[document.documentElement.dataset.productId + '-desk-diagnostics'].decodedFrames);
  await rdp.close();
  report.phase = 'desk_after_rdp_disconnect';
  await desk.waitForFunction(
    (before) =>
      window[document.documentElement.dataset.productId + '-desk-diagnostics']?.decodedFrames > before &&
      document.querySelector('#status').dataset.state === 'active',
    beforeDisconnect,
    { timeout: 40000 },
  );
  report.desk_survived_disconnect = true;
  report.desk_frames_after = await desk.evaluate(() => window[document.documentElement.dataset.productId + '-desk-diagnostics'].decodedFrames);
  report.phase = 'complete';
  report.passed = true;
} catch (error) {
  report.failure_type = error.name;
  if (rdp && !rdp.isClosed()) {
    report.rdp_state = await rdp
      .evaluate(() => ({
        status: document.querySelector('#status')?.textContent,
        message: document.querySelector('#message')?.textContent,
        certificate_error: document.querySelector('#rdp-certificate-error')?.textContent,
        certificate_open: document.querySelector('#rdp-certificate')?.open,
        credentials_open: document.querySelector('#rdp-credentials')?.open,
      }))
      .catch(() => ({ unavailable: true }));
  }
} finally {
  await browser?.close();
}
console.log(JSON.stringify(report));
process.exitCode = report.passed ? 0 : 1;
