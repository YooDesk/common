import { productID } from './product-id.mjs';
import { chromium } from 'playwright';
import { createInterface } from 'node:readline';
import { mkdir } from 'node:fs/promises';

const input = createInterface({ input: process.stdin });
let browser;
let phase = 'configuration';
let checks = 0;
try {
  const messages = input[Symbol.asyncIterator]();
  const config = JSON.parse((await messages.next()).value);
  input.close();
  const base = `${new URL(config.origin).origin}/${productID}/`;
  browser = await chromium.launch({
    channel: 'chromium',
    headless: true,
    args: [`--ignore-certificate-errors-spki-list=${config.spki}`],
  });
  const context = await browser.newContext();
  const page = await context.newPage();
  let errors = 0;
  page.on('pageerror', () => errors++);
  const check = (value) => {
    if (!value) throw new Error('browser check');
    checks++;
  };
  const post = async (target, button, path, status) => {
    const [reply] = await Promise.all([
      target.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === path && response.request().method() === 'POST',
      ),
      button.click(),
    ]);
    check(reply.status() === status);
    await target.waitForLoadState('domcontentloaded');
  };
  const screenshot = async (name) => {
    await mkdir('../../../artifacts/node-enrollment-qa', { recursive: true });
    await page.screenshot({
      path: `../../../artifacts/node-enrollment-qa/${name}-desktop.png`,
      fullPage: true,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    check(await page.locator('.admin-tabs').evaluate((nav) =>
      [...nav.children].every((item) => {
        const bounds = item.getBoundingClientRect();
        return bounds.left >= 0 && bounds.right <= innerWidth && item.scrollWidth <= item.clientWidth;
      }),
    ));
    await page.screenshot({
      path: `../../../artifacts/node-enrollment-qa/${name}-mobile.png`,
      fullPage: true,
    });
    await page.setViewportSize({ width: 1280, height: 720 });
  };

  phase = 'administrator_login';
  await page.goto(`${base}admin/login/`);
  await page.getByLabel('用户名', { exact: true }).fill(config.username);
  await page.getByLabel('密码', { exact: true }).fill(config.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.waitForURL(`${base}admin/`);
  await page.getByRole('link', { name: '站点管理', exact: true }).click();
  phase = 'hierarchy_and_directory';
  await page.getByRole('link', { name: '查看站点关系', exact: true }).click();
  await page.getByRole('link', { name: '查看直属设备', exact: true }).first().click();
  await page.getByRole('link', { name: '在设备列表中搜索或设置限速', exact: true }).click();
  await page.locator('#directory_scope').waitFor({ state: 'visible' });
  check((await page.locator('#directory_scope').innerText()).includes('portal-a'));
  await page.reload();
  await page.locator('#directory_scope').waitFor({ state: 'visible' });
  check((await page.locator('#directory_scope').innerText()).includes('portal-a'));
  await page.getByRole('button', { name: '清除筛选', exact: true }).click();
  await page.locator('#directory_scope').waitFor({ state: 'hidden' });
  const search = page.getByRole('searchbox', { name: '搜索列表' });
  await search.fill('123456789');
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  const deviceRate = page.getByRole('link', { name: '设置 Browser Site Device 的限速', exact: true });
  await deviceRate.click();
  await page.getByRole('heading', { name: '设备单独限速' }).waitFor();
  check((await page.getByRole('region', { name: '当前限额' }).innerText()).includes('browser-site-device'));
  await page.getByRole('link', { name: '设备列表', exact: true }).click();
  await search.fill('no-matching-device');
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  await page.getByText('没有找到符合条件的记录。', { exact: true }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: '清除筛选', exact: true }).click();
  await screenshot('device-directory');
  await page.getByRole('link', { name: '站点管理', exact: true }).click();
  phase = 'review_subset';
  const stale = await context.newPage();
  await stale.goto(page.url());
  const application = page.getByRole('region', { name: '注册申请 browser-worker', exact: true });
  await application.getByLabel('设备接入与转发', { exact: true }).uncheck();
  await application.getByLabel('转发远程流量', { exact: true }).uncheck();
  await post(
    page,
    application.getByRole('button', { name: '批准申请', exact: true }),
    `/${productID}/admin/nodes/`,
    200,
  );
  const registered = page.getByRole('region', { name: '站点节点 browser-worker', exact: true });
  check((await registered.innerText()).includes('待配置'));
  check((await registered.locator('.capability-badges').innerText()).trim() === '协助设备直连');
  phase = 'review_conflict';
  await post(
    stale,
    stale
      .getByRole('region', { name: '注册申请 browser-worker', exact: true })
      .getByRole('button', { name: '批准申请', exact: true }),
    `/${productID}/admin/nodes/`,
    409,
  );
  await stale.close();
  await screenshot('nodes');

  phase = 'edge_multiple_sites';
  await page.getByRole('link', { name: '连接服务', exact: true }).click();
  check((await page.getByLabel('分配范围', { exact: true }).inputValue()) === 'edge');
  check((await page.locator('select[name="owner_kind"] option').count()) === 4);
  await page.locator('a.assignment-subject').filter({ hasText: 'portal-a' }).click();
  const staleAssignment = await context.newPage();
  await staleAssignment.goto(page.url());
  const current = page.getByRole('region', { name: '当前连接服务分配', exact: true });
  await current.getByLabel('分配方式', { exact: true }).selectOption('specific');
  await current.locator('input[name="node_ids"][value="ice-a"]').check();
  await current.locator('input[name="node_ids"][value="ice-b"]').check();
  await post(
    page,
    current.getByRole('button', { name: '保存站点分配', exact: true }),
    `/${productID}/admin/ice-sites/`,
    200,
  );
  check(await current.locator('input[name="node_ids"][value="ice-a"]').isChecked());
  check(await current.locator('input[name="node_ids"][value="ice-b"]').isChecked());
  check(
    (await current.locator('.assignment-summary').innerText()).includes('ice-a') &&
      (await current.locator('.assignment-summary').innerText()).includes('ice-b'),
  );
  await screenshot('edge-ice-sites');
  phase = 'assignment_conflict';
  await staleAssignment.getByLabel('分配方式', { exact: true }).selectOption('specific');
  await staleAssignment.locator('input[name="node_ids"][value="ice-a"]').check();
  await post(
    staleAssignment,
    staleAssignment.getByRole('button', { name: '保存站点分配', exact: true }),
    `/${productID}/admin/ice-sites/`,
    409,
  );
  await staleAssignment.close();
  phase = 'inheritance';
  await current.getByLabel('分配方式', { exact: true }).selectOption('inherit');
  await post(
    page,
    current.getByRole('button', { name: '保存站点分配', exact: true }),
    `/${productID}/admin/ice-sites/`,
    200,
  );
  check((await current.locator('.assignment-summary').innerText()).includes('继承上层'));

  phase = 'node_revocation';
  await page.getByRole('link', { name: '站点管理', exact: true }).click();
  await page.getByRole('region', { name: '站点节点 browser-worker', exact: true }).getByText('管理授权', { exact: true }).click();
  await post(
    page,
    page
      .getByRole('region', { name: '站点节点 browser-worker', exact: true })
      .getByRole('button', { name: '撤销节点授权', exact: true }),
    `/${productID}/admin/nodes/`,
    200,
  );
  check(
    (
      await page.getByRole('region', { name: '站点节点 browser-worker', exact: true }).innerText()
    ).includes('已撤销'),
  );
  check(errors === 0);
  console.log(JSON.stringify({ passed: true, phase: 'complete', checks }));
} catch {
  console.log(JSON.stringify({ passed: false, phase, checks }));
  process.exitCode = 1;
} finally {
  input.close();
  await browser?.close();
}
