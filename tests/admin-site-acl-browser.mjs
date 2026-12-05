import { productID } from './product-id.mjs';
import { chromium } from 'playwright';
import { fixtureMessages } from './fixture-messages.mjs';
const messages = fixtureMessages(process.stdin);
let browser,
  phase = 'configuration';
try {
  const config = JSON.parse((await messages.next()).value);
  browser = await chromium.launch({
    channel: 'chromium',
    headless: true,
    args: [`--ignore-certificate-errors-spki-list=${config.spki}`],
  });
  const context = await browser.newContext({ javaScriptEnabled: false });
  await context.addCookies([
    {
      name: config.session_cookie,
      value: config.token,
      url: config.origin,
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    },
    {
      name: config.csrf_cookie,
      value: config.csrf,
      url: config.origin,
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  let pageErrors = 0;
  page.on('pageerror', () => pageErrors++);
  phase = 'summary';
  await page.goto(config.origin + `/${productID}/admin/sites/`);
  const card = page.getByRole('region', { name: '站点 browser-acl-max', exact: true });
  if (!(await card.innerText()).includes('用户 1024') || (await card.locator('textarea').count()))
    throw new Error('summary expanded ACL');
  await card.getByRole('link', { name: '管理站点与访问名单', exact: true }).click();
  phase = 'all_members';
  const seen = new Set();
  const removed = [];
  let pages = 0;
  while (true) {
    const ids = await page.getByRole('listitem').allTextContents();
    if (ids.length > 100) throw new Error('unbounded page');
    for (const id of ids) {
      if (seen.has(id)) throw new Error('duplicate member');
      seen.add(id);
      if (removed.length < 128) removed.push(id);
    }
    pages++;
    const next = page.getByRole('link', { name: '下一页', exact: true });
    if (!(await next.count())) break;
    await next.click();
    if (pages > 11) throw new Error('cursor loop');
  }
  if (seen.size !== 1024 || pages !== 11) throw new Error('unreachable membership');
  await page.getByRole('link', { name: '上一页', exact: true }).click();
  if ((await page.getByRole('listitem').allTextContents()).length !== 100)
    throw new Error('backward page');
  const stale = await context.newPage();
  await stale.goto(config.origin + `/${productID}/admin/sites/?site_id=browser-acl-max`);
  phase = 'bounded_delta';
  await page.getByLabel('移除 ID', { exact: true }).fill(removed.join('\n'));
  const [saved] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST'),
    page.getByRole('button', { name: '保存名单变更', exact: true }).click(),
  ]);
  if (saved.status() !== 200 || !(await page.getByRole('status').innerText()).includes('已保存'))
    throw new Error('delta failed');
  phase = 'conflict';
  await stale.getByLabel('状态', { exact: true }).selectOption('false');
  const [conflict] = await Promise.all([
    stale.waitForResponse((r) => r.request().method() === 'POST'),
    stale.getByRole('button', { name: '保存站点', exact: true }).click(),
  ]);
  if (conflict.status() !== 409) throw new Error('stale settings overwritten');
  await stale.close();
  phase = 'settings';
  await page.getByLabel('状态', { exact: true }).selectOption('false');
  const [settings] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST'),
    page.getByRole('button', { name: '保存站点', exact: true }).click(),
  ]);
  if (
    settings.status() !== 200 ||
    !(await page.getByText('当前访问范围：公开。直接保存会保留公开范围。', { exact: true }).count())
  )
    throw new Error('settings lost visibility');
  await page.setViewportSize({ width: 390, height: 844 });
  if (
    await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    )
  )
    throw new Error('mobile overflow');
  console.log(
    JSON.stringify({
      passed: true,
      noJavaScript: true,
      allMembers: true,
      boundedDelta: true,
      conflict: true,
      pageErrors,
    }),
  );
} catch {
  console.log(JSON.stringify({ passed: false, phase }));
  process.exitCode = 1;
} finally {
  messages.close();
  await browser?.close();
}
