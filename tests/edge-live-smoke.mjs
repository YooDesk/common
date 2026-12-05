// 正式Edge本站管理验收；凭据只从受保护文件读取，初始化码仅经stdin，报告无秘密。
import { productDirectoryName } from './product-id.mjs';
import { liveOrigin } from './live-origin.mjs';
import { productID } from './product-id.mjs';
import { chromium } from 'playwright';
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const argument = (name, fallback) => {
  const position = args.indexOf(name);
  return position < 0 ? fallback : args[position + 1];
};
const origin = liveOrigin(argument('--origin', process.env.EDGE_ORIGIN), '--origin or EDGE_ORIGIN');
const base = `${origin}/${productID}/`;
const output = resolve(argument('--output', '../artifacts/edge-live-account'));
const credentialFile = argument(
  '--credentials-file',
  join(process.env.LOCALAPPDATA, productDirectoryName, 'credentials', 'edge-admin.json'),
);
const report = { origin, checks: [], initialized: false, passed: false };
let phase = 'configuration';
let browser;
const check = (name, passed, details = {}) => {
  report.checks.push({ name, passed, ...details });
  if (!passed) throw new Error('live check');
};
try {
  await mkdir(output, { recursive: true });
  const metadata = await stat(credentialFile);
  if (!metadata.isFile() || metadata.size > 4096) throw new Error('credential file');
  const credentials = JSON.parse(await readFile(credentialFile, 'utf8'));
  browser = await chromium.launch({ channel: 'chromium', headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  let pageErrors = 0;
  page.on('pageerror', () => pageErrors++);
  phase = 'anonymous_isolation';
  check(
    'anonymous_admin_denied',
    (await context.request.get(base + 'api/v2/admin/session/')).status() === 401,
  );
  phase = 'local_setup';
  await page.goto(base + 'admin/setup/');
  if (page.url() === base + 'admin/setup/') {
    if (!args.includes('--initialize')) throw new Error('initialization required');
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const setup = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    await page.getByLabel('初始化码', { exact: true }).fill(setup.setup_code);
    await page.getByLabel('管理员用户名', { exact: true }).fill(credentials.username);
    await page.getByLabel('管理员密码', { exact: true }).fill(credentials.password);
    await page.getByLabel('确认密码', { exact: true }).fill(credentials.password);
    await page.getByRole('button', { name: '创建本站管理员', exact: true }).click();
    await page.waitForURL(base + 'admin/login/');
    report.initialized = true;
  }
  phase = 'local_login';
  await page.goto(base + 'admin/login/');
  await page.getByLabel('管理员用户名', { exact: true }).fill(credentials.username);
  await page.getByLabel('管理员密码', { exact: true }).fill(credentials.password);
  await page.getByRole('button', { name: '登录本站管理', exact: true }).click();
  await page.waitForURL(base + 'admin/');
  check(
    'independent_local_login',
    await page.getByRole('heading', { name: 'Edge 站点管理', exact: true }).isVisible(),
  );
  check(
    'session_persisted',
    (await context.request.get(base + 'api/v2/admin/session/')).status() === 200,
  );
  check(
    'administrator_not_business_user',
    (await context.request.get(base + 'api/v2/browser/session/')).status() === 401,
  );
  check(
    'invitation_not_revealed',
    (await page.getByLabel('Global 注册凭据', { exact: true }).inputValue()) === '',
  );
  await page.screenshot({ path: output + '/settings-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  check(
    'mobile_layout',
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
  );
  await page.screenshot({ path: output + '/settings-mobile.png', fullPage: true });
  phase = 'scoped_directory';
  const devices = await page.goto(base + 'admin/devices/');
  check('global_directory_rpc', devices.status() === 200, { status: devices.status() });
  report.visible_devices = await page.locator('article').count();
  check(
    'browser_cannot_choose_node',
    (await context.request.get(base + 'admin/devices/?node_id=global')).status() === 400,
  );
  phase = 'ordinary_account_entry';
  await page.goto(base + 'account/login/', { waitUntil: 'domcontentloaded' });
  check(
    'email_login_form',
    await page.getByRole('button', { name: '邮箱登录', exact: true }).isVisible(),
  );
  check('three_scan_controls', (await page.locator('.scan-login-actions button').count()) === 3);
  phase = 'local_logout';
  await page.goto(base + 'admin/');
  await page.getByRole('button', { name: '退出本站管理', exact: true }).click();
  await page.waitForURL(base + 'admin/login/');
  check(
    'local_logout_revokes_session',
    (await context.request.get(base + 'api/v2/admin/session/')).status() === 401,
  );
  check('no_page_errors', pageErrors === 0);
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
      initialized: report.initialized,
      checks: report.checks.length,
      failure_phase: report.failure_phase,
      report: output + '/report.json',
    }),
  );
}
