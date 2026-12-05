// 普通Chromium真实表单与持久Cookie验收；只输出固定阶段，不输出身份、密码或Cookie。
import { productID, productName } from './product-id.mjs';
import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';
import { fixtureMessages } from './fixture-messages.mjs';

const messages = fixtureMessages(process.stdin);
let browser;
let phase = 'configuration';
let observedStatus = 0;
let originClass = 'unknown';
try {
  const config = JSON.parse((await messages.next()).value);
  const origin = new URL(config.origin).origin;
  const base = `${origin}/${productID}/`;
  browser = await chromium.launch({
    channel: 'chromium',
    headless: true,
    args: [`--ignore-certificate-errors-spki-list=${config.spki}`],
  });
  let context = await browser.newContext();
  let page = await context.newPage();
  let pageErrors = 0;
  const observe = (target) => target.on('pageerror', () => pageErrors++);
  const captureManagement = async (name) => {
    await mkdir('../../../artifacts/global-console-qa', { recursive: true });
    await page.screenshot({
      path: `../../../artifacts/global-console-qa/${name}-desktop.png`,
      fullPage: true,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    if (!(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)))
      throw new Error('management mobile overflow');
    await page.screenshot({
      path: `../../../artifacts/global-console-qa/${name}-mobile.png`,
      fullPage: true,
    });
    await page.setViewportSize({ width: 1280, height: 720 });
  };
  observe(page);
  const status = async (target, path) => {
    // 管理页面不运行脚本，CSP不允许fetch；使用同一浏览器上下文的真实导航验证接口。
    const probe = await target.context().newPage();
    try {
      return (await probe.goto(`${base}${path}`)).status();
    } finally {
      await probe.close();
    }
  };
  const login = async (target, password, expected, validCSRF = true) => {
    const flow = phase;
    phase = `${flow}_page`;
    await target.goto(`${base}admin/login/`);
    phase = `${flow}_username`;
    await target.getByLabel('用户名', { exact: true }).fill(config.username);
    phase = `${flow}_password`;
    await target.getByLabel('密码', { exact: true }).fill(password);
    if (!validCSRF)
      await target.locator('input[name="csrf"]').evaluate((field) => {
        field.value = 'invalid-csrf-for-browser-test';
      });
    phase = `${flow}_submit`;
    const [response] = await Promise.all([
      target.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === `/${productID}/admin/login/` &&
          response.request().method() === 'POST',
      ),
      target.getByRole('button', { name: '登录', exact: true }).click(),
    ]);
    observedStatus = response.status();
    const sentOrigin = (await response.request().allHeaders()).origin;
    originClass =
      sentOrigin === origin
        ? 'expected'
        : sentOrigin === 'null'
          ? 'null'
          : sentOrigin
            ? 'other'
            : 'absent';
    if (observedStatus !== expected) throw new Error('login response');
    if (expected === 303) await target.waitForURL(`${base}admin/`);
    phase = `${flow}_check`;
  };
  const logout = async (target) => {
    await target.goto(`${base}admin/`);
    await target.getByRole('button', { name: '退出管理', exact: true }).click();
    await target.waitForURL(`${base}admin/login/`);
    if ((await status(target, 'api/v2/admin/session/')) !== 401)
      throw new Error('logout authority');
  };

  phase = 'ordinary_account_isolation';
  await page.goto(`${base}account/login/`);
  await page.getByRole('button', { name: '使用身份提供方登录' }).click();
  await page.waitForURL(`${base}account/`);
  const accountReply = await page.goto(`${base}api/v2/browser/session/`);
  const accountUserID = (await accountReply.json()).data?.session?.user_id;
  if (
    accountReply.status() !== 200 ||
    typeof accountUserID !== 'string' ||
    (await status(page, 'api/v2/admin/session/')) !== 401 ||
    (await status(page, 'admin/sites/')) !== 401
  )
    throw new Error('ordinary account authority');

  phase = 'invalid_password';
  await login(page, 'invalid-test-password', 401);
  if ((await status(page, 'api/v2/admin/session/')) !== 401)
    throw new Error('failed login installed authority');

  phase = 'invalid_csrf';
  await login(page, config.password, 400, false);
  if ((await status(page, 'api/v2/admin/session/')) !== 401)
    throw new Error('failed csrf installed authority');

  phase = 'administrator_login';
  await login(page, config.password, 303);

  phase = 'site_management';
  await page.getByRole('link', { name: '站点管理', exact: true }).click();
  const siteTabs = page.getByRole('navigation', { name: '管理功能' });
  for (const name of [
    '用户列表',
    '设备列表',
    '当前远程',
    '企业归属',
    '系统配置',
    '站点管理',
    '连接服务',
    '远程限速',
  ]) {
    await siteTabs.getByRole('link', { name, exact: true }).waitFor({ state: 'visible' });
  }
  await siteTabs.getByRole('link', { name: '设备列表', exact: true }).click();
  await page.locator('[data-admin-tab="devices"][aria-selected="true"]').waitFor();
  await page.getByText('全部站点', { exact: true }).filter({ visible: true }).click();
  await page.getByRole('radio', { name: '总站', exact: true }).check();
  await page.getByText('正在查看 总站 的直属设备，不含下级站点。', { exact: true }).waitFor();
  await page.getByRole('button', { name: '清除筛选', exact: true }).click();
  await page.locator('#directory_scope').waitFor({ state: 'hidden' });
  await page.getByRole('link', { name: '站点管理', exact: true }).click();
  await page.getByRole('link', { name: '访问授权', exact: true }).click();
  const saveSite = async (target, section, expected, button = '保存站点') => {
    const [response] = await Promise.all([
      target.waitForResponse(
        (reply) =>
          new URL(reply.url()).pathname === `/${productID}/admin/sites/` &&
          reply.request().method() === 'POST',
      ),
      section.getByRole('button', { name: button, exact: true }).click(),
    ]);
    if (response.status() !== expected) throw new Error('site form response');
    await target.waitForLoadState('domcontentloaded');
  };
  const create = page.getByRole('region', { name: '新增访问范围', exact: true });
  phase = 'site_create';
  await create.getByLabel('站点 ID', { exact: true }).fill('browser-site');
  await create.getByLabel('用户 ID（每行一个）', { exact: true }).fill(accountUserID);
  await create.getByLabel('企业 ID（每行一个）', { exact: true }).fill('browser-enterprise');
  await saveSite(page, create, 200);
  if (!(await page.getByRole('status').innerText()).includes('已保存'))
    throw new Error('site save feedback');
  await page
    .getByRole('region', { name: '站点 browser-site', exact: true })
    .getByRole('link', { name: '管理站点与访问名单', exact: true })
    .click();
  const stalePage = await context.newPage();
  observe(stalePage);
  await stalePage.goto(`${base}admin/sites/?site_id=browser-site`);
  const site = page.getByRole('region', { name: '站点 browser-site', exact: true });
  phase = 'site_disable';
  await site.getByLabel('状态', { exact: true }).selectOption('false');
  await saveSite(page, site, 200);
  const staleSite = stalePage.getByRole('region', { name: '站点 browser-site', exact: true });
  phase = 'site_conflict';
  await staleSite.getByLabel('状态', { exact: true }).selectOption('true');
  await saveSite(stalePage, staleSite, 409);
  if (!(await stalePage.getByRole('status').innerText()).includes('其他操作修改'))
    throw new Error('site conflict feedback');
  await stalePage.close();
  phase = 'site_invalid_user';
  await site.getByLabel('新增 ID', { exact: true }).fill('missing-browser-user');
  await saveSite(page, site, 400, '保存名单变更');
  phase = 'site_invalid_user_feedback';
  if (!(await page.getByRole('status').innerText()).includes('无效'))
    throw new Error('invalid site authorization feedback');
  phase = 'site_invalid_user_state';
  if ((await site.getByLabel('状态', { exact: true }).inputValue()) !== 'false')
    throw new Error('failed site write changed policy');
  phase = 'site_invalid_user_persistence';
  if (
    !(await site.getByRole('listitem').filter({ hasText: accountUserID }).count()) ||
    (await site.getByLabel('新增 ID', { exact: true }).inputValue()) !== ''
  )
    throw new Error('site authorization did not persist');
  phase = 'site_invalid_user_confirmation';
  if (!/执行确认：已确认版本\s*2\b/.test(await site.innerText()))
    throw new Error('site without outstanding connections did not confirm the saved version');
  phase = 'site_remove_enterprise';
  await site.getByRole('link', { name: '企业名单', exact: true }).click();
  await site.getByRole('listitem').filter({ hasText: 'browser-enterprise' }).waitFor();
  await site.getByLabel('移除 ID', { exact: true }).fill('browser-enterprise');
  await saveSite(page, site, 200, '保存名单变更');
  phase = 'relay_limit_management';
  await captureManagement('sites');
  await page.goto(`${base}admin/`);
  await page.getByRole('link', { name: '远程限速', exact: true }).click();
  await page.getByRole('heading', { name: '系统默认', exact: true }).waitFor();
  await page.getByText('按编号直接查找', { exact: true }).click();
  await page.getByLabel('设置对象', { exact: true }).selectOption('enterprise');
  await page.getByLabel('对象编号', { exact: true }).fill('browser-enterprise');
  await page.getByRole('button', { name: '查找', exact: true }).click();
  const limitSection = page.getByRole('region', { name: '当前限额', exact: true });
  if ((await limitSection.getByLabel('限额（Mbps）', { exact: true }).inputValue()) !== '')
    throw new Error('relay inheritance');
  const staleLimitPage = await context.newPage();
  observe(staleLimitPage);
  await staleLimitPage.goto(page.url());
  const saveLimit = async (target, expected, action = '保存限速') => {
    const [response] = await Promise.all([
      target.waitForResponse(
        (reply) =>
          new URL(reply.url()).pathname === `/${productID}/admin/relay-limits/` &&
          reply.request().method() === 'POST',
      ),
      target.getByRole('button', { name: action, exact: true }).click(),
    ]);
    if (response.status() !== expected) throw new Error('relay form response');
    await target.waitForLoadState('domcontentloaded');
  };
  await limitSection.getByLabel('限额（Mbps）', { exact: true }).fill('1.5');
  await saveLimit(page, 200);
  if (!(await page.getByRole('status').innerText()).includes('已保存'))
    throw new Error('relay save feedback');
  await staleLimitPage.getByLabel('限额（Mbps）', { exact: true }).fill('2');
  await saveLimit(staleLimitPage, 409);
  if (
    !(await staleLimitPage.getByRole('status').innerText()).includes('其他操作修改') ||
    (await staleLimitPage.getByLabel('限额（Mbps）', { exact: true }).inputValue()) !== '1.5'
  )
    throw new Error('relay conflict refresh');
  await staleLimitPage.close();
  await limitSection.getByLabel('限额（Mbps）', { exact: true }).fill('0.000001');
  await saveLimit(page, 400);
  if ((await page.getByLabel('限额（Mbps）', { exact: true }).inputValue()) !== '1.5')
    throw new Error('relay invalid fractional byte changed limit');
  await saveLimit(page, 200, '设为不限速');
  if ((await page.getByLabel('限额（Mbps）', { exact: true }).inputValue()) !== '0')
    throw new Error('relay unlimited semantics');
  await saveLimit(page, 200, '恢复默认');
  if ((await page.getByLabel('限额（Mbps）', { exact: true }).inputValue()) !== '')
    throw new Error('relay inheritance restore');
  await page.getByLabel('限额（Mbps）', { exact: true }).fill('1.5');
  await saveLimit(page, 200);
  if (!(await page.getByRole('region', { name: '当前限额' }).innerText()).includes('只影响新连接'))
    throw new Error('relay scope explanation missing');
  phase = 'relay_global_default';
  await page.getByRole('link', { name: '系统默认', exact: true }).click();
  await page.getByLabel('限额（Mbps）', { exact: true }).fill('2');
  await saveLimit(page, 200);
  if ((await page.getByLabel('限额（Mbps）', { exact: true }).inputValue()) !== '2')
    throw new Error('global relay form');
  await captureManagement('relay-limits');
  const state = await context.storageState();
  const adminCookies = state.cookies.filter((cookie) =>
    ['session', 'csrf'].some((suffix) => cookie.name === `__Host-${productID}_admin_${suffix}`),
  );
  if (
    adminCookies.length !== 2 ||
    adminCookies.some(
      (cookie) =>
        !cookie.secure ||
        !cookie.httpOnly ||
        cookie.path !== '/' ||
        cookie.sameSite !== 'Strict' ||
        cookie.domain !== new URL(origin).hostname ||
        cookie.expires <= Date.now() / 1000,
    )
  )
    throw new Error('administrator cookie boundary');
  if ((await status(page, 'api/v2/admin/session/')) !== 200)
    throw new Error('administrator session');

  phase = 'full_console_panels';
  await page.goto(`${base}admin/`);
  for (const [name, endpoint] of [
    ['设备列表', 'devices'],
    ['当前远程', 'remote-sessions'],
    ['企业归属', 'enterprises'],
  ]) {
    const [reply] = await Promise.all([
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === `/${productID}/api/v2/admin/console/${endpoint}`,
      ),
      page.getByRole('tab', { name, exact: true }).click(),
    ]);
    if (reply.status() !== 200) throw new Error('console panel API');
  }
  await page.getByRole('tab', { name: '系统配置', exact: true }).click();
  await page.locator('#smtp_host').waitFor({ state: 'visible' });
  await page.waitForFunction(() => !document.getElementById('registration').disabled);
  const [savedSettings] = await Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === `/${productID}/api/v2/admin/console/settings` &&
        response.request().method() === 'POST',
    ),
    page.locator('#settings').getByRole('button', { name: '保存配置', exact: true }).click(),
  ]);
  if (savedSettings.status() !== 200) throw new Error('console settings save');
  await page.waitForFunction(
    () => document.getElementById('message').textContent === '配置已保存。',
  );
  await mkdir('../../../artifacts/global-console-qa', { recursive: true });
  await page.screenshot({
    path: '../../../artifacts/global-console-qa/settings-desktop.png',
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({
    path: '../../../artifacts/global-console-qa/settings-mobile.png',
    fullPage: true,
  });
  await page.setViewportSize({ width: 1280, height: 720 });

  phase = 'browser_context_recreated';
  await context.close();
  context = await browser.newContext({ storageState: state });
  page = await context.newPage();
  observe(page);
  await page.goto(`${base}admin/`);
  if (!(await page.getByRole('heading', { name: `${productName} 管理后台` }).isVisible()))
    throw new Error('browser context persistence');

  phase = 'authority_restart';
  console.log(JSON.stringify({ event: 'ready_for_restart' }));
  const restarted = JSON.parse((await messages.next()).value);
  if (restarted.event !== 'restarted') throw new Error('restart gate');
  await page.reload();
  if ((await status(page, 'api/v2/admin/session/')) !== 200)
    throw new Error('authority persistence');
  await page.goto(`${base}admin/relay-limits/?target_type=global&target_id=global`);
  if ((await page.getByLabel('限额（Mbps）', { exact: true }).inputValue()) !== '2')
    throw new Error('global relay restart persistence');
  await page.goto(`${base}admin/relay-limits/?target_type=enterprise&target_id=browser-enterprise`);
  if (
    (await page.getByLabel('限额（Mbps）', { exact: true }).inputValue()) !== '1.5' ||
    !(
      await page.getByRole('region', { name: '当前限额' }).locator('details p').textContent()
    ).includes('保存版本：5')
  )
    throw new Error('relay restart persistence');
  await page.goto(`${base}admin/sites/?site_id=browser-site`);
  const restoredSite = page.getByRole('region', { name: '站点 browser-site', exact: true });
  if (
    (await restoredSite.getByLabel('状态', { exact: true }).inputValue()) !== 'false' ||
    !(await restoredSite.innerText()).includes('保存版本：3') ||
    !(await restoredSite.getByRole('listitem').filter({ hasText: accountUserID }).count()) ||
    !(await restoredSite.innerText()).includes('企业 0')
  )
    throw new Error('site restart persistence');

  phase = 'independent_administrator_session';
  const secondContext = await browser.newContext();
  const secondPage = await secondContext.newPage();
  observe(secondPage);
  await login(secondPage, config.password, 303);

  phase = 'logout_and_account_isolation';
  await logout(page);
  if (
    (await status(page, 'api/v2/browser/session/')) !== 200 ||
    (await status(secondPage, 'api/v2/admin/session/')) !== 200
  )
    throw new Error('logout affected independent session');

  phase = 'old_cookie_replay';
  const replay = await browser.newContext({ storageState: state });
  const replayPage = await replay.newPage();
  observe(replayPage);
  const denied = await replayPage.goto(`${base}admin/`);
  if (denied.status() !== 401) throw new Error('old cookie replay');
  if ((await status(replayPage, 'api/v2/browser/session/')) !== 200)
    throw new Error('ordinary account lost');
  await replay.close();
  await logout(secondPage);
  await secondContext.close();
  await context.close();
  if (pageErrors !== 0) throw new Error('page error');
  console.log(JSON.stringify({ passed: true, phase: 'complete' }));
} catch {
  console.log(JSON.stringify({ passed: false, phase, observedStatus, originClass }));
  process.exitCode = 1;
} finally {
  messages.close();
  await browser?.close();
}
