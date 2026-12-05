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
  const context = await browser.newContext();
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
  const response = () =>
    page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname.endsWith('/console/remote-sessions') &&
        r.request().method() === 'GET',
    );
  phase = 'remote_first_page';
  await page.goto(config.origin + `/${productID}/admin/`);
  const firstResponse = response();
  await page.getByRole('tab', { name: '当前远程', exact: true }).click();
  const first = (await (await firstResponse).json()).data;
  if (
    first.total !== 128 ||
    first.items.length !== 50 ||
    !first.next_cursor ||
    first.items.some((item) => !item.started_at || item.duration_seconds == null)
  )
    throw new Error('live page/date contract');
  await page.waitForFunction(() => document.querySelectorAll('#remote_rows tr').length === 50);
  phase = 'remote_cursor_pages';
  const secondResponse = response();
  await page.locator('#remote_next').click();
  const second = (await (await secondResponse).json()).data;
  if (second.items[0].session_id === first.items[0].session_id || !second.previous_cursor)
    throw new Error('next cursor did not advance');
  const backResponse = response();
  await page.locator('#remote_prev').click();
  if ((await (await backResponse).json()).data.items[0].session_id !== first.items[0].session_id)
    throw new Error('previous cursor changed anchor');
  phase = 'unicode_literal_search';
  await page.locator('#remote_search').fill('équipe %');
  const foundResponse = response();
  await page.locator('#remote_search_form').evaluate((form) => form.requestSubmit());
  const found = (await (await foundResponse).json()).data;
  if (found.total !== 128 || found.items.length !== 50)
    throw new Error('Unicode/literal query changed');
  await page.locator('#remote_search').fill('no matching active session');
  const emptyResponse = response();
  await page.locator('#remote_search_form').evaluate((form) => form.requestSubmit());
  if ((await (await emptyResponse).json()).data.total !== 0)
    throw new Error('search did not filter');
  await page.waitForFunction(() => document.querySelectorAll('#remote_rows tr').length === 0);
  await page.locator('#remote_search').fill('');
  const restoredResponse = response();
  await page.locator('#remote_search_form').evaluate((form) => form.requestSubmit());
  await restoredResponse;
  await page.waitForFunction(() => document.querySelectorAll('#remote_rows tr').length === 50);
  phase = 'cancel_hidden_remote_request';
  let entered, release;
  const held = new Promise((resolve) => {
    entered = resolve;
  });
  const released = new Promise((resolve) => {
    release = resolve;
  });
  const pattern = '**/console/remote-sessions?*';
  const block = async (route) => {
    entered();
    await released;
    await route.abort().catch(() => {});
  };
  await context.route(pattern, block);
  try {
    await page.locator('#remote_refresh').click();
    let timer;
    try {
      await Promise.race([
        held,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('remote lookup not issued')), 5000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    const failed = page.waitForEvent('requestfailed', {
      predicate: (r) => new URL(r.url()).pathname.endsWith('/console/remote-sessions'),
      timeout: 5000,
    });
    await page.getByRole('tab', { name: '用户列表', exact: true }).click();
    await failed;
  } finally {
    release();
    await context.unroute(pattern, block);
  }
  const resumed = response();
  await page.getByRole('tab', { name: '当前远程', exact: true }).click();
  if ((await (await resumed).json()).data.total !== 128)
    throw new Error('hidden cancellation blocked future refresh');
  await page.setViewportSize({ width: 390, height: 844 });
  if (!(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)))
    throw new Error('remote mobile overflow');
  if (pageErrors) throw new Error('page error');
  console.log(
    JSON.stringify({
      passed: true,
      cursorPages: true,
      unicodeSearch: true,
      canceled: true,
      pageErrors,
    }),
  );
} catch {
  console.error(
    JSON.stringify({ passed: false, phase, error: 'current_remote_validation_failed' }),
  );
  process.exitCode = 1;
} finally {
  await browser?.close();
  messages.close();
}
