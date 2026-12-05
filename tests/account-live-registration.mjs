// 用户指定真实邮箱注册；密码/验证码仅来自仓库外受保护文件，报告不写秘密。
import { productDirectoryName } from './product-id.mjs';
import { productID } from './product-id.mjs';
import { liveOrigin } from './live-origin.mjs';
import { chromium } from 'playwright';
import { readFile, writeFile, unlink, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const directory = join(process.env.LOCALAPPDATA, productDirectoryName, 'credentials');
const codeFile = join(directory, 'account-verification.json');
const credentials = JSON.parse(await readFile(join(directory, 'account-test.json'), 'utf8'));
const output = resolve('../artifacts/account-live-registration');
const globalBase = `${liveOrigin(process.env.GLOBAL_ORIGIN, 'GLOBAL_ORIGIN')}/${productID}/`;
const edgeBase = `${liveOrigin(process.env.EDGE_ORIGIN, 'EDGE_ORIGIN')}/${productID}/`;
const report = { passed: false, checks: [] };
let phase = 'start';
let browser;
const check = (name, value) => {
  report.checks.push({ name, passed: value });
  if (!value) throw new Error('live account check');
};
try {
  await mkdir(output, { recursive: true });
  browser = await chromium.launch({ channel: 'chromium', headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  phase = 'request_registration_code';
  await page.goto(globalBase + 'account/register/');
  await page.getByLabel('邮箱', { exact: true }).fill(credentials.email);
  const [delivery] = await Promise.all([
    page.waitForResponse((response) => response.request().method() === 'POST'),
    page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
    page.getByRole('button', { name: '发送验证码', exact: true }).click(),
  ]);
  report.delivery_status = delivery.status();
  check(
    'registration_challenge_created',
    (await page.locator('input[name=challenge]').inputValue()).length > 16,
  );
  console.log(JSON.stringify({ event: 'verification_requested' }));
  phase = 'await_user_verification_code';
  const deadline = Date.now() + 9 * 60 * 1000;
  let code;
  while (Date.now() < deadline) {
    try {
      const input = JSON.parse(await readFile(codeFile, 'utf8'));
      if (/^[0-9]{6}$/.test(input.code)) {
        code = input.code;
        await unlink(codeFile);
        break;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (!code) throw new Error('verification expired');
  phase = 'finish_registration';
  await page.getByLabel('邮件验证码', { exact: true }).fill(code);
  await page.getByLabel('新密码', { exact: true }).fill(credentials.password);
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
    page.getByRole('button', { name: '创建账号', exact: true }).click(),
  ]);
  check(
    'registered',
    await page.getByRole('heading', { name: '登录账号', exact: true }).isVisible(),
  );
  for (const [name, base] of [
    ['global', globalBase],
    ['edge', edgeBase],
  ]) {
    phase = name + '_email_login';
    await page.goto(base + 'account/login/');
    await page.getByLabel('邮箱', { exact: true }).fill(credentials.email);
    await page.getByLabel('密码', { exact: true }).fill(credentials.password);
    await page.getByRole('button', { name: '邮箱登录', exact: true }).click();
    await page.waitForURL(base + 'account/');
    check(
      name + '_session_active',
      (await context.request.get(base + 'api/v2/browser/session/')).status() === 200,
    );
    check(
      name + '_not_admin',
      (await context.request.get(base + 'api/v2/admin/session/')).status() === 401,
    );
    await page.getByRole('button', { name: '退出当前会话', exact: true }).click();
    await page.waitForURL(base + 'account/login/');
    check(
      name + '_logout',
      (await context.request.get(base + 'api/v2/browser/session/')).status() === 401,
    );
  }
  report.passed = true;
} catch (error) {
  report.failure_phase = phase;
  report.failure_kind = error.name;
  process.exitCode = 1;
} finally {
  await browser?.close();
  await writeFile(output + '/report.json', JSON.stringify(report, null, 2) + '\n');
  console.log(
    JSON.stringify({
      passed: report.passed,
      checks: report.checks.length,
      failure_phase: report.failure_phase,
    }),
  );
}
