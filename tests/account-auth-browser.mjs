// 隔离身份、邮件收件箱和真实签名IdP；不输出验证码、密码、Cookie或OAuth回调。
import { chromium } from 'playwright';
import { createInterface } from 'node:readline';
import { mkdir } from 'node:fs/promises';
import { productID } from './product-id.mjs';
import { accountScreenshot, accountFormAction, accountFormResponse } from './account-qa-helpers.mjs';

const input = createInterface({ input: process.stdin });
const messages = input[Symbol.asyncIterator]();
let browser;
let phase = 'configuration';
let checks = 0;
let observedStatus = 0;
const check = (condition) => {
  if (!condition) throw new Error('browser check');
  checks++;
};
try {
  const config = JSON.parse((await messages.next()).value);
  const base = `${config.origin}/${productID}/`;
  browser = await chromium.launch({
    ...(process.env.REMOTE_ACCESS_QA_BROWSER ? { executablePath: process.env.REMOTE_ACCESS_QA_BROWSER } : { channel: 'chromium' }),
    headless: true,
    args: [`--ignore-certificate-errors-spki-list=${config.spki}`],
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const statusOf = async (path) => {
    const probe = await context.newPage();
    try {
      return (await probe.goto(base + path)).status();
    } finally {
      await probe.close();
    }
  };
  let errors = 0;
  page.on('pageerror', () => errors++);
  const submit = async (button, status) => {
    const control = page.getByRole('button', { name: button, exact: true });
    const action = await accountFormAction(control);
    const [reply] = await Promise.all([
      page.waitForResponse((r) => accountFormResponse(r, action)),
      page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
      control.click(),
    ]);
    observedStatus = reply.status();
    check(observedStatus === status);
  };
  const screenshot = async (name) => {
    await mkdir('../../../artifacts/account-auth-qa', { recursive: true });
    await accountScreenshot(page, {
      path: `../../../artifacts/account-auth-qa/${name}-desktop.png`,
      fullPage: true,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await accountScreenshot(page, {
      path: `../../../artifacts/account-auth-qa/${name}-mobile.png`,
      fullPage: true,
    });
    await page.setViewportSize({ width: 1280, height: 800 });
  };
  const code = async () => {
    console.log(JSON.stringify({ event: 'mail_code' }));
    return JSON.parse((await messages.next()).value).code;
  };
  const passwordLogin = async (password, status) => {
    phase = `password_expected_${status}_page`;
    await page.goto(`${base}account/login/`);
    await page.getByLabel('邮箱', { exact: true }).fill(config.email);
    await page.getByLabel('密码', { exact: true }).fill(password);
    phase = `password_expected_${status}_submit`;
    await submit('邮箱登录', status);
  };
  const logout = async () => {
    await page.getByRole('button', { name: '退出当前会话', exact: true }).click();
    await page.waitForURL(`${base}account/login/`);
    check((await statusOf('api/v2/browser/session/')) === 401);
  };
  phase = 'ordinary_login';
  await page.goto(`${base}account/login/`, { waitUntil: 'networkidle', timeout: 5000 });
  phase = 'ordinary_login_email_control';
  check(await page.getByRole('button', { name: '邮箱登录', exact: true }).isVisible());
  await page.locator("#mode-scan").check();
  for (const label of ['企业微信扫码', '飞书扫码', '钉钉扫码']) {
    phase = `ordinary_login_${label}`;
    check(await page.getByRole('button', { name: label, exact: true }).isEnabled());
  }
  phase = 'ordinary_login_screenshot';
  await screenshot('login-scan');
  await page.locator('#mode-email').check();
  await screenshot('login');
  phase = 'registration';
  await page.getByRole('link', { name: '注册邮箱账号', exact: true }).click();
  await page.getByLabel('邮箱', { exact: true }).fill(config.email);
  await submit('发送验证码', 200);
  const registrationCode = await code();
  await page
    .getByLabel('邮件验证码', { exact: true })
    .fill(registrationCode === '000000' ? '111111' : '000000');
  await page.getByLabel('新密码', { exact: true }).fill(config.password);
  await submit('创建账号', 400);
  check((await page.getByRole('status').innerText()).includes('验证码无效'));
  await page.getByLabel('邮件验证码', { exact: true }).fill(registrationCode);
  await page.getByLabel('新密码', { exact: true }).fill(config.password);
  await screenshot('registration');
  await submit('创建账号', 200);
  check(await page.getByRole('heading', { name: '登录账号', exact: true }).isVisible());
  phase = 'password_and_scope';
  await passwordLogin('incorrect-fixture-password', 401);
  await passwordLogin(config.password, 303);
  await page.waitForURL(`${base}account/`);
  phase = 'ordinary_admin_isolation';
  observedStatus = await statusOf('api/v2/admin/session/');
  check(observedStatus === 401);
  phase = 'ordinary_session_active';
  check((await statusOf('api/v2/browser/session/')) === 200);
  phase = 'restart';
  console.log(JSON.stringify({ event: 'restart' }));
  check(JSON.parse((await messages.next()).value).event === 'restarted');
  await page.reload();
  check((await statusOf('api/v2/browser/session/')) === 200);
  phase = 'password_reset';
  console.log(JSON.stringify({ event: 'prepare_reset' }));
  check(JSON.parse((await messages.next()).value).event === 'ready');
  await page.goto(`${base}account/reset/`);
  await page.getByLabel('邮箱', { exact: true }).fill(config.email);
  await submit('发送验证码', 200);
  await page.getByLabel('邮件验证码', { exact: true }).fill(await code());
  await page.getByLabel('新密码', { exact: true }).fill(config.next_password);
  await submit('重置密码', 200);
  check((await statusOf('api/v2/browser/session/')) === 401);
  await passwordLogin(config.password, 401);
  await passwordLogin(config.next_password, 303);
  await logout();
  phase = 'corporate_scans';
  for (const name of ['企业微信扫码', '飞书扫码', '钉钉扫码']) {
    phase = `scan_${name}`;
    await page.locator("#mode-scan").check();
    await page.getByRole('button', { name, exact: true }).click();
    await page.waitForURL(`${base}account/`);
    check((await statusOf('api/v2/browser/session/')) === 200);
    check((await statusOf('api/v2/admin/session/')) === 401);
    await logout();
  }
  phase = 'change_password';
  await passwordLogin(config.next_password, 303);
  await page.locator('a[href$="/password/change/"]').click();
  await page.locator('#old_password').fill(config.next_password);
  await page.locator('#new_password').fill('test-8ab');
  await submit('更新密码', 303);
  await passwordLogin('test-8ab', 303);
  await logout();
  check(errors === 0);
  console.log(JSON.stringify({ passed: true, checks, phase: 'complete' }));
} catch {
  process.exitCode = 1;
  console.log(JSON.stringify({ passed: false, checks, phase, observedStatus }));
} finally {
  input.close();
  await browser?.close();
}
