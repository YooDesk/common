// 首次入口使用普通浏览器表单；私有初始化码/密码仅通过stdin接收，不输出到日志。
import { productID, productName } from './product-id.mjs';
import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';
import { fixtureMessages } from './fixture-messages.mjs';

const messages = fixtureMessages(process.stdin);
let browser;
let phase = 'configuration';
try {
  const config = JSON.parse((await messages.next()).value);
  const origin = new URL(config.origin).origin;
  const base = `${origin}/${productID}/`;
  browser = await chromium.launch({
    channel: 'chromium',
    headless: true,
    args: [`--ignore-certificate-errors-spki-list=${config.spki}`],
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();
  let errors = 0;
  page.on('pageerror', () => errors++);
  const screenshot = async (name) => {
    if (!config.screenshots) return;
    await mkdir(config.screenshots, { recursive: true });
    await page.screenshot({ path: `${config.screenshots}/${name}.png`, fullPage: true });
  };
  phase = 'first_entry';
  await page.goto(origin);
  await page.waitForURL(`${base}admin/setup/`);
  if (!(await page.getByRole('heading', { name: '初始化管理员', exact: true }).isVisible()))
    throw new Error('setup missing');
  if ((await page.content()).includes(config.setup_code)) throw new Error('setup secret exposed');
  await screenshot('setup-desktop');
  await page.setViewportSize({ width: 390, height: 844 });
  if (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1))
    throw new Error('mobile overflow');
  await screenshot('setup-mobile');
  await page.setViewportSize({ width: 1440, height: 960 });
  const fillSetup = async (code, confirmation) => {
    await page.getByLabel('初始化码', { exact: true }).fill(code);
    await page.getByLabel('管理员用户名', { exact: true }).fill(config.username);
    await page.getByLabel('管理员密码', { exact: true }).fill(config.password);
    await page.getByLabel('确认密码', { exact: true }).fill(confirmation);
  };
  const submit = async (path, button, expected) => {
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) => new URL(r.url()).pathname === path && r.request().method() === 'POST',
      ),
      page.getByRole('button', { name: button, exact: true }).click(),
    ]);
    if (response.status() !== expected) throw new Error('unexpected form response');
    await page.waitForLoadState('domcontentloaded');
  };
  phase = 'confirmation_rejected';
  await fillSetup(config.setup_code, 'incorrect-test-confirmation');
  await submit(`/${productID}/admin/setup/`, '创建管理员并进入登录 →', 400);
  if (!(await page.getByRole('alert').innerText()).includes('不一致'))
    throw new Error('confirmation feedback missing');
  phase = 'wrong_code_rejected';
  await fillSetup('x'.repeat(43), config.password);
  await submit(`/${productID}/admin/setup/`, '创建管理员并进入登录 →', 403);
  if (!(await page.getByRole('alert').innerText()).includes('不正确'))
    throw new Error('code feedback missing');
  phase = 'setup_committed';
  await fillSetup(config.setup_code, config.password);
  await submit(`/${productID}/admin/setup/`, '创建管理员并进入登录 →', 303);
  await page.waitForURL(`${base}admin/login/`);
  await screenshot('login-desktop');
  phase = 'wrong_password_rejected';
  await page.getByLabel('用户名', { exact: true }).fill(config.username);
  await page.getByLabel('密码', { exact: true }).fill('incorrect-test-password');
  await submit(`/${productID}/admin/login/`, '登录', 401);
  if (!(await page.getByRole('alert').innerText()).includes('不正确'))
    throw new Error('password feedback missing');
  phase = 'administrator_login';
  await page.getByLabel('用户名', { exact: true }).fill(config.username);
  await page.getByLabel('密码', { exact: true }).fill(config.password);
  await submit(`/${productID}/admin/login/`, '登录', 303);
  await page.waitForURL(`${base}admin/`);
  if (!(await page.getByRole('heading', { name: `${productName} 管理后台` }).isVisible()))
    throw new Error('administrator home missing');
  phase = 'authority_restart';
  console.log(JSON.stringify({ event: 'ready_for_restart' }));
  if (JSON.parse((await messages.next()).value).event !== 'restarted')
    throw new Error('restart handshake');
  await page.reload();
  if (!(await page.getByRole('heading', { name: `${productName} 管理后台` }).isVisible()))
    throw new Error('session lost after restart');
  phase = 'new_browser_sees_login';
  const freshContext = await browser.newContext();
  const freshPage = await freshContext.newPage();
  await freshPage.goto(origin);
  await freshPage.waitForURL(`${base}account/login/`);
  if (!(await freshPage.getByRole('heading', { name: '登录账号', exact: true }).isVisible()))
    throw new Error('ordinary account entry missing');
  await freshContext.close();
  phase = 'logout';
  await page.getByRole('button', { name: '退出管理', exact: true }).click();
  await page.waitForURL(`${base}admin/login/`);
  if (errors !== 0) throw new Error('browser errors');
  console.log(JSON.stringify({ passed: true, phase: 'complete' }));
} catch {
  console.log(JSON.stringify({ passed: false, phase }));
  process.exitCode = 1;
} finally {
  await browser?.close();
  messages.close();
}
