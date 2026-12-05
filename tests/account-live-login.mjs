// 已按用户授权创建的普通账号：真实双入口登录/隔离/退出，凭据仅从仓库外读取。
import { productDirectoryName } from './product-id.mjs';
import { productID } from './product-id.mjs';
import { liveOrigin } from './live-origin.mjs';
import { chromium } from 'playwright';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const credentials = JSON.parse(
  await readFile(
    join(process.env.LOCALAPPDATA, productDirectoryName, 'credentials', 'account-test.json'),
    'utf8',
  ),
);
const output = resolve('../artifacts/account-live-login');
const endpoints = [
  ['global', `${liveOrigin(process.env.GLOBAL_ORIGIN, 'GLOBAL_ORIGIN')}/${productID}/`],
  ['edge', `${liveOrigin(process.env.EDGE_ORIGIN, 'EDGE_ORIGIN')}/${productID}/`],
];
const report = { passed: false, checks: [] };
let phase = 'startup';
let browser;
const check = (name, value) => {
  report.checks.push({ name, passed: value });
  if (!value) throw new Error('live check');
};
try {
  await mkdir(output, { recursive: true });
  browser = await chromium.launch({ channel: 'chromium', headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  let errors = 0;
  page.on('pageerror', () => errors++);
  for (const [name, base] of endpoints) {
    phase = name + '_login';
    await page.goto(base + 'account/login/', { waitUntil: 'networkidle' });
    await page.getByLabel('邮箱', { exact: true }).fill(credentials.email);
    await page.getByLabel('密码', { exact: true }).fill(credentials.password);
    await page.getByRole('button', { name: '邮箱登录', exact: true }).click();
    await page.waitForURL(base + 'account/');
    check(
      name + '_session',
      (await context.request.get(base + 'api/v2/browser/session/')).status() === 200,
    );
    check(
      name + '_not_administrator',
      (await context.request.get(base + 'api/v2/admin/session/')).status() === 401,
    );
    const other = endpoints.find((entry) => entry[0] !== name)[1];
    check(
      name + '_other_origin_unauthenticated',
      (await context.request.get(other + 'api/v2/browser/session/')).status() === 401,
    );
    phase = name + '_logout';
    await page.getByRole('button', { name: '退出当前会话', exact: true }).click();
    await page.waitForURL(base + 'account/login/');
    check(
      name + '_revoked',
      (await context.request.get(base + 'api/v2/browser/session/')).status() === 401,
    );
  }
  check('no_page_errors', errors === 0);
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
