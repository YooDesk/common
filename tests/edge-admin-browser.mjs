// 真实Chromium验证Edge本地管理；所有身份仅存在于隔离夹具，报告不包含凭据。
import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';
import { productID } from './product-id.mjs';
import { fixtureMessages } from './fixture-messages.mjs';
import { accountFormAction, accountFormResponse } from './account-qa-helpers.mjs';

const messages = fixtureMessages(process.stdin);
let browser;
let phase = 'configuration';
let checks = 0;
const check = (value) => {
  if (!value) throw new Error('browser check');
  checks++;
};
try {
  const config = JSON.parse((await messages.next()).value);
  const base = `${config.origin}/${productID}/`;
  browser = await chromium.launch({
    channel: 'chromium',
    headless: true,
    args: [`--ignore-certificate-errors-spki-list=${config.spki}`],
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const submit = async (name, status, target = page) => {
    const button = target.getByRole('button', { name, exact: true });
    const action = await accountFormAction(button);
    const [reply] = await Promise.all([
      target.waitForResponse((r) => accountFormResponse(r, action)),
      target.waitForNavigation({ waitUntil: 'domcontentloaded' }),
      button.click(),
    ]);
    check(reply.status() === status);
  };
  const login = async (password) => {
    await page.goto(`${base}admin/login/`);
    await page.getByLabel('管理员用户名', { exact: true }).fill('edge-admin');
    await page.getByLabel('管理员密码', { exact: true }).fill(password);
    await submit('登录本站管理', 303);
    await page.waitForURL(`${base}admin/`);
  };
  phase = 'setup_offline';
  await page.goto(config.origin);
  await page.waitForURL(`${base}admin/setup/`);
  await page.getByLabel('初始化码', { exact: true }).fill(config.setup_code);
  await page.getByLabel('管理员用户名', { exact: true }).fill('edge-admin');
  await page.getByLabel('管理员密码', { exact: true }).fill(config.password);
  await page.getByLabel('确认密码', { exact: true }).fill(config.password);
  await submit('创建本站管理员', 303);
  phase = 'login_offline';
  await login(config.password);
  const stale = await context.newPage();
  await stale.goto(`${base}admin/`);
  phase = 'settings_save';
  await page.getByText('连接总站与接入设置', { exact: true }).click();
  await stale.getByText('连接总站与接入设置', { exact: true }).click();
  await page.getByLabel('节点显示名', { exact: true }).fill('Chromium Edge fixture');
  await page.getByLabel('区域', { exact: true }).fill('fixture-region');
  await submit('保存站点配置', 200);
  check((await page.getByRole('status').innerText()).includes('重启'));
  await submit('保存站点配置', 409, stale);
  await stale.close();
  phase = 'restart_offline';
  console.log(JSON.stringify({ event: 'restart' }));
  check(JSON.parse((await messages.next()).value).event === 'restarted');
  await page.goto(`${base}admin/`);
  check(
    (await page.getByLabel('节点显示名', { exact: true }).inputValue()) === 'Chromium Edge fixture',
  );
  check((await page.getByLabel('区域', { exact: true }).inputValue()) === 'fixture-region');
  await mkdir('../../../artifacts/edge-admin-qa', { recursive: true });
  await page.screenshot({
    path: '../../../artifacts/edge-admin-qa/settings-desktop.png',
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({
    path: '../../../artifacts/edge-admin-qa/settings-mobile.png',
    fullPage: true,
  });
  phase = 'directory_offline';
  const reply = await page.goto(`${base}admin/devices/`);
  check(reply.status() === 503);
  await page.goto(`${base}admin/`);
  phase = 'password_change';
  const otherContext = await browser.newContext();
  const other = await otherContext.newPage();
  other.setDefaultTimeout(12000);
  await other.goto(`${base}admin/login/`);
  await other.getByLabel('管理员用户名', { exact: true }).fill('edge-admin');
  await other.getByLabel('管理员密码', { exact: true }).fill(config.password);
  await submit('登录本站管理', 303, other);
  await other.waitForURL(`${base}admin/`);
  check((await other.goto(`${base}api/v2/admin/session/`)).status() === 200);
  await page.getByLabel('原密码', { exact: true }).fill(config.password);
  await page.getByLabel('新密码', { exact: true }).fill('isolated-edge-next-password');
  await submit('修改密码并重新登录', 303);
  phase = 'password_change_revokes_existing_session';
  check((await other.goto(`${base}api/v2/admin/session/`)).status() === 401);
  await otherContext.close();
  phase = 'old_password_rejected';
  await page.goto(`${base}admin/login/`);
  await page.getByLabel('管理员用户名', { exact: true }).fill('edge-admin');
  await page.getByLabel('管理员密码', { exact: true }).fill(config.password);
  await submit('登录本站管理', 400);
  check((await page.getByRole('status').innerText()).includes('不正确'));
  phase = 'new_password_accepted';
  await login('isolated-edge-next-password');
  phase = 'logout';
  await submit('退出本站管理', 303);
  check((await page.goto(`${base}api/v2/admin/session/`)).status() === 401);
  console.log(JSON.stringify({ passed: true, checks, phase: 'complete' }));
} catch {
  process.exitCode = 1;
  console.log(JSON.stringify({ passed: false, checks, phase }));
} finally {
  messages.close();
  await browser?.close();
}
