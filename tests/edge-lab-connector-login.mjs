import { productID } from './product-id.mjs';
// 正式Connector授权流程；账号凭据只经stdin，输出仅包含状态和设备标识。
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';

const config = JSON.parse(readFileSync(0, 'utf8'));
let browser;
let auth;
let phase = 'startup';
const diagnostics = [];
try {
  browser = await chromium.launch({
    channel: 'chromium',
    headless: true,
    args: config.spki ? [`--ignore-certificate-errors-spki-list=${config.spki}`] : [],
  });
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  await page.goto(config.connector, { waitUntil: 'domcontentloaded' });
  const status = () =>
    page.evaluate(async () =>
      (await fetch('/api/admin/saas/desktop', { headers: { 'x-connector-admin-page': '1' } })).json(),
    );
  const waitOnline = async () => {
    const ready = await page.waitForFunction(async () => {
      const state = await (await fetch('/api/admin/saas/desktop', { headers: { 'x-connector-admin-page': '1' } })).json();
      window.__labOnlineSamples = state.server_connected === true && state.state === 'logged_in'
        ? (window.__labOnlineSamples || 0) + 1 : 0;
      return window.__labOnlineSamples >= 3 ? state : false;
    }, null, { timeout: 60000, polling: 500 });
    return ready.jsonValue();
  };
  let current = await status();
  if (!current.server_connected && (current.has_account || current.state === 'restoring')) {
    phase = 'native_reconnect';
    current = await waitOnline();
  }
  if (!current.server_connected) {
    if (!config.email || !config.password) throw new Error('business_credentials_required');
    phase = 'account_login';
    auth = await context.newPage();
    auth.on('response', (response) => {
      if (diagnostics.length < 30)
        diagnostics.push({ path: new URL(response.url()).pathname, status: response.status() });
    });
    await auth.goto(config.account_origin + `/${productID}/account/login/`);
    await auth.getByLabel('邮箱', { exact: true }).fill(config.email);
    await auth.getByLabel('密码', { exact: true }).fill(config.password);
    await auth.getByRole('button', { name: '邮箱登录', exact: true }).click();
    await auth.waitForURL(`**/${productID}/account/`);
    phase = 'connector_consent';
    if (current.state !== 'waiting_browser') await page.locator('#account-name').click();
    await page.locator('#authorization-link').waitFor();
    phase = 'authorization_page';
    await auth.goto(await page.locator('#authorization-link').getAttribute('href'));
    let combinedConsent = false;
    if (await auth.getByLabel('邮箱', { exact: true }).isVisible()) {
      phase = 'edge_email';
      await auth.getByLabel('邮箱', { exact: true }).fill(config.email);
      phase = 'edge_password';
      await auth.getByLabel('密码', { exact: true }).fill(config.password);
      phase = 'edge_login_submit';
      const submit = auth
        .locator('form')
        .filter({ has: auth.getByLabel('邮箱', { exact: true }) })
        .locator('button[type=submit]');
      combinedConsent = (await submit.textContent()).trim() === '登录并授权客户端';
      await submit.click();
    }
    phase = 'authorization_submit';
    if (!combinedConsent) await auth.locator('form button[type=submit]').click();
    phase = 'native_connection';
    current = await waitOnline();
  }
  if (!current.server_connected || current.state !== 'logged_in')
    throw new Error('connector_not_online');
  console.log(
    JSON.stringify({
      passed: true,
      device_id: current.device_id,
      state: current.state,
      server_connected: current.server_connected,
    }),
  );
} catch (error) {
  console.log(
    JSON.stringify({
      passed: false,
      phase,
      error: error.message === 'business_credentials_required' ? error.message : error.name,
      diagnostics,
      form_labels: auth
        ? await auth
            .locator('label')
            .allTextContents()
            .catch(() => [])
        : [],
      form_buttons: auth
        ? await auth
            .locator('form button')
            .allTextContents()
            .catch(() => [])
        : [],
    }),
  );
  process.exitCode = 1;
} finally {
  await browser?.close();
}
