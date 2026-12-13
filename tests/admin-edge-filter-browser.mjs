import { productID } from './product-id.mjs';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

let browser;
try {
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 8192) throw new Error('fixture input limit');
  }
  const config = JSON.parse(input);
  browser = await chromium.launch({ channel: 'chromium', headless: true,
    args: [`--ignore-certificate-errors-spki-list=${config.spki}`] });
  const context = await browser.newContext();
  await context.addCookies([
    { name: config.session_cookie, value: config.token, url: config.origin, httpOnly: true, secure: true },
    { name: config.csrf_cookie, value: config.csrf, url: config.origin, httpOnly: true, secure: true },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  let branches = 0, pageErrors = 0;
  page.on('request', (request) => { if (new URL(request.url()).pathname.endsWith('/edge-children')) branches++; });
  page.on('pageerror', () => { pageErrors++; });
  await page.goto(config.origin + `/${productID}/admin/#devices?attachment_node=lazy-grandchild`);
  await page.waitForFunction(() => document.body.dataset.directoryReady === 'true');
  assert.equal(branches, 0);
  const root = page.locator('#directory_edge');
  const radios = root.locator('input[name=attachment_node]');
  assert.equal(await radios.count(), 2);
  assert.equal(await root.locator(':scope > summary').textContent(), '站点：lazy-grandchild');
  await root.locator(':scope > summary').click();
  await root.locator('input[value="lazy-099"]').waitFor();
  assert.equal(branches, 1);
  assert.equal(await radios.count(), 102);
  const child = root.locator('details[data-edge-parent="lazy-000"]');
  await child.locator(':scope > summary').click();
  await root.locator('input[value="lazy-grandchild"]').waitFor();
  assert.equal(await root.locator('input[value="lazy-grandchild"]').isChecked(), true);
  assert.equal(branches, 2);
  await child.locator(':scope > summary').click();
  await root.locator('input[value="lazy-grandchild"]').waitFor({ state: 'detached' });
  await root.getByRole('button', { name: '下一页站点', exact: true }).click();
  await root.locator('input[value="lazy-199"]').waitFor();
  assert.equal(await radios.count(), 102);
  assert.equal(await root.locator('input[value="lazy-000"]').count(), 0);
  await root.getByRole('button', { name: '上一页站点', exact: true }).click();
  await root.locator('input[value="lazy-000"]').waitFor();
  const selected = await root.locator('input[value="lazy-001"]').elementHandle();
  await selected.click();
  assert.equal(await selected.evaluate((radio) => radio.checked), true);
  await page.waitForFunction(() => document.getElementById('directory_edge').open === false);
  await root.locator('input[value="lazy-001"]').waitFor({ state: 'detached' });
  assert.ok(page.url().endsWith('#devices?attachment_node=lazy-001'));
  const beforeReload = branches;
  await page.reload();
  await page.waitForFunction(() => document.body.dataset.directoryReady === 'true');
  assert.equal(await root.locator(':scope > summary').textContent(), '站点：lazy-001');
  assert.equal(branches, beforeReload);
  assert.equal(await radios.count(), 2);
  assert.equal(pageErrors, 0);

  let entered, release, finished;
  const held = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const completed = new Promise((resolve) => { finished = resolve; });
  await context.route('**/console/edge-children?*', async (route) => {
    entered();
    await gate;
    try {
      await route.fulfill({ json: { items: [{ node_id: 'late-node', parent_id: 'global', has_children: false }], next_cursor: '' } });
    } catch { /* The browser already canceled this intercepted request. */ }
    finally { finished(); }
  });
  const canceled = page.waitForEvent('requestfailed', { predicate: (request) => new URL(request.url()).pathname.endsWith('/edge-children') });
  await root.locator(':scope > summary').click();
  await held;
  await root.locator(':scope > summary').click();
  await canceled;
  release();
  await completed;
  assert.equal(await root.locator('input[value="late-node"]').count(), 0);
  assert.equal(await radios.count(), 2);
  console.log(JSON.stringify({ passed: true, initialRadios: 2, pageRadios: 102, lazyRequests: branches }));
} catch {
  console.error(JSON.stringify({ passed: false, error: 'admin_edge_filter_validation_failed' }));
  process.exitCode = 1;
} finally {
  await browser?.close();
}
