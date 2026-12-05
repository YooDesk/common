import { productID } from './product-id.mjs';
import { chromium } from 'playwright';
import { fixtureMessages } from './fixture-messages.mjs';

let browser,
  phase = 'configuration';
const messages = fixtureMessages(process.stdin);
try {
  const config = JSON.parse((await messages.next()).value);
  browser = await chromium.launch({
    channel: 'chromium',
    headless: true,
    args: [`--ignore-certificate-errors-spki-list=${config.spki}`],
  });
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  let pageErrors = 0,
    relationRequests = 0,
    keyRequests = 0;
  page.on('pageerror', () => pageErrors++);
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/console/user-enterprises')) relationRequests++;
    if (path.endsWith('/console/enterprise-keys')) keyRequests++;
  });
  phase = 'login';
  await page.goto(config.origin + `/${productID}/admin/login/`);
  await page.getByLabel('用户名', { exact: true }).fill('operator');
  await page.getByLabel('密码', { exact: true }).fill(config.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.waitForURL(`**/${productID}/admin/`);
  await page.waitForFunction(() => document.body.dataset.directoryReady === 'true');
  if ((await page.locator('#directory_rows tr').count()) !== 50 || relationRequests || keyRequests)
    throw new Error('directory eagerly expanded child collections');
  await page.waitForFunction(
    () => document.querySelector('#directory_enterprise').options.length === 51,
  );
  phase = 'user_association_pages';
  const row = page.locator('#directory_rows tr[data-id="directory-user-0000"]');
  const details = row.locator('.user-enterprises');
  await details.locator('summary').click();
  await page.waitForFunction(
    () => document.querySelectorAll('.user-enterprises[open] .role-toggle').length === 25,
  );
  await details.getByRole('button', { name: '关联下一页', exact: true }).click();
  await details.locator('[data-enterprise-id="directory-enterprise-0025"]').waitFor();
  await details.getByRole('button', { name: '关联上一页', exact: true }).click();
  await details.locator('[data-enterprise-id="directory-enterprise-0000"]').waitFor();
  await details.getByLabel('搜索该用户的企业').fill('1099');
  await details.getByLabel('搜索该用户的企业').press('Enter');
  const lastRole = details.locator('[data-enterprise-id="directory-enterprise-1099"]');
  await lastRole.waitFor();
  phase = 'role_write_outside_first_page';
  const roleWrite = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname.endsWith('/console/enterprise-admins') &&
      response.request().method() === 'POST',
  );
  await lastRole.click();
  if ((await roleWrite).status() !== 200) throw new Error('paged role write failed');
  await page.waitForFunction(() => !document.querySelector('.user-enterprises[open]'));
  phase = 'enterprise_key_pages';
  await page.getByRole('tab', { name: '企业归属', exact: true }).click();
  await page.waitForFunction(
    () =>
      document.querySelector('#enterprise_name').value === 'Directory enterprise 0000' &&
      document.querySelectorAll('.enterprise-key-row').length === 50,
  );
  if (await page.locator('#enterprise_wecom').inputValue())
    throw new Error('editable fields preloaded all identifiers');
  const mutate = async (path, data) =>
    page.evaluate(
      async ({ path, data }) => {
        return (
          await fetch(document.body.dataset.apiBase + path, {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              'Content-Type': 'application/json',
              'X-Admin-CSRF': document.body.dataset.csrf,
            },
            body: JSON.stringify(data),
          })
        ).status;
      },
      { path, data },
    );
  await page.locator('#enterprise_name').fill('Pending local rename');
  if (
    (await mutate('enterprises', {
      enterprise_id: 'directory-enterprise-0000',
      revision: '1',
      name: 'Concurrent enterprise 0000',
      keys: [],
    })) !== 200
  )
    throw new Error('concurrent metadata fixture failed');
  phase = 'enterprise_parent_pages';
  await page
    .locator('#enterprise_form')
    .getByRole('button', { name: '下一页', exact: true })
    .click();
  await page
    .locator('#enterprise_edit option[value="directory-enterprise-0050"]')
    .waitFor({ state: 'attached' });
  if ((await page.locator('#enterprise_edit option').count()) !== 51)
    throw new Error('enterprise picker accumulated old pages');
  await page
    .locator('#enterprise_form')
    .getByRole('button', { name: '上一页', exact: true })
    .click();
  await page
    .locator('#enterprise_edit option[value="directory-enterprise-0001"]')
    .waitFor({ state: 'attached' });
  if ((await page.locator('#enterprise_edit option').count()) !== 50)
    throw new Error('enterprise picker did not replace its previous page');
  phase = 'stale_metadata_edit_rejected';
  if ((await page.locator('#enterprise_name').inputValue()) !== 'Pending local rename')
    throw new Error('paging discarded pending metadata edit');
  const staleMetadata = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname.endsWith('/console/enterprises') &&
      response.request().method() === 'POST',
  );
  await page.locator('#enterprise_save').click();
  if ((await staleMetadata).status() !== 409)
    throw new Error('paging silently advanced metadata CAS revision');
  await page.getByRole('button', { name: '重新加载企业', exact: true }).click();
  await page.waitForFunction(
    () =>
      document.querySelector('#enterprise_name').value === 'Concurrent enterprise 0000' &&
      !document.querySelector('#enterprise_save').disabled,
  );
  phase = 'stale_rate_edit_rejected';
  await page.locator('#enterprise_rate').fill('1');
  if (
    (await mutate('relay-limits', {
      items: [
        {
          target_type: 'enterprise',
          target_id: 'directory-enterprise-0000',
          expected_revision: '1',
          relay_limit_bps: 500000,
        },
      ],
    })) !== 200
  )
    throw new Error('concurrent rate fixture failed');
  await page
    .locator('#enterprise_form')
    .getByRole('button', { name: '下一页', exact: true })
    .click();
  await page
    .locator('#enterprise_edit option[value="directory-enterprise-0050"]')
    .waitFor({ state: 'attached' });
  await page
    .locator('#enterprise_form')
    .getByRole('button', { name: '上一页', exact: true })
    .click();
  await page
    .locator('#enterprise_edit option[value="directory-enterprise-0001"]')
    .waitFor({ state: 'attached' });
  if ((await page.locator('#enterprise_rate').inputValue()) !== '1')
    throw new Error('paging discarded pending rate edit');
  const staleRate = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname.endsWith('/console/relay-limits') &&
      response.request().method() === 'POST',
  );
  await page.locator('#enterprise_rate_save').click();
  if ((await staleRate).status() !== 409)
    throw new Error('paging silently advanced rate CAS revision');
  await page.getByRole('button', { name: '重新加载企业', exact: true }).click();
  await page.waitForFunction(
    () =>
      document.querySelector('#enterprise_rate').value === '4' &&
      !document.querySelector('#enterprise_rate_save').disabled,
  );
  await page.locator('#enterprise_rate').fill('2');
  const freshRate = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname.endsWith('/console/relay-limits') &&
      response.request().method() === 'POST',
  );
  await page.locator('#enterprise_rate_save').click();
  if ((await freshRate).status() !== 200)
    throw new Error('explicit reload did not restore rate editing');
  phase = 'enterprise_key_pages';
  await page.getByRole('button', { name: '标识下一页', exact: true }).click();
  await page.waitForFunction(() =>
    document.querySelector('.enterprise-key-row')?.textContent.includes('extra-0050'),
  );
  await page.getByRole('button', { name: '标识上一页', exact: true }).click();
  await page.waitForFunction(() =>
    document.querySelector('.enterprise-key-row')?.textContent.includes('extra-0000'),
  );
  await page.getByLabel('搜索已关联标识').fill('1099');
  await page.getByLabel('搜索已关联标识').press('Enter');
  await page.waitForFunction(
    () =>
      document.querySelectorAll('.enterprise-key-row').length === 1 &&
      document.querySelector('.enterprise-key-row').textContent.includes('extra-1099'),
  );
  phase = 'enterprise_selection_outside_first_page';
  await page.getByLabel('搜索企业', { exact: true }).fill('Directory enterprise 1099');
  await page.locator('#enterprise_form').getByRole('button', { name: '查找', exact: true }).click();
  await page
    .locator('#enterprise_edit option[value="directory-enterprise-1099"]')
    .waitFor({ state: 'attached' });
  await page.locator('#enterprise_edit').selectOption('directory-enterprise-1099');
  await page.waitForFunction(
    () =>
      document.querySelector('#enterprise_name').value === 'Directory enterprise 1099' &&
      document.querySelectorAll('.enterprise-key-row').length === 1,
  );
  phase = 'ownership_preview_outside_loaded_page';
  await page.locator('#enterprise_name').fill('分页企业1099');
  await page.locator('#enterprise_wecom').fill('membership-1000');
  let confirmed = false;
  page.once('dialog', async (dialog) => {
    confirmed = dialog.message().includes('Directory enterprise 1000');
    await dialog.accept();
  });
  const metadataWrite = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname.endsWith('/console/enterprises') &&
      response.request().method() === 'POST',
  );
  await page.locator('#enterprise_save').click();
  if ((await metadataWrite).status() !== 200 || !confirmed)
    throw new Error('actual outside-page ownership was not confirmed');
  await page.waitForFunction(
    () =>
      document.querySelector('#enterprise_name').value === '分页企业1099' &&
      document.querySelectorAll('.enterprise-key-row').length === 2,
  );
  await page.setViewportSize({ width: 390, height: 844 });
  if (!(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)))
    throw new Error('enterprise mobile overflow');
  await page.setViewportSize({ width: 1280, height: 720 });
  phase = 'directory_filter_outside_first_page';
  await page.getByRole('tab', { name: '用户列表', exact: true }).click();
  await page.waitForFunction(() =>
    document
      .querySelector('#directory_rows tr[data-id="directory-user-0000"]')
      ?.textContent.includes('1099 家企业'),
  );
  await page.getByLabel('搜索筛选企业').fill('分页企业1099');
  await page
    .locator('#directory_search_form')
    .getByRole('button', { name: '查找', exact: true })
    .click();
  await page
    .locator('#directory_enterprise option[value="directory-enterprise-1099"]')
    .waitFor({ state: 'attached' });
  const filtered = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname.endsWith('/console/users') &&
      url.searchParams.get('enterprise_id') === 'directory-enterprise-1099'
    );
  });
  await page.locator('#directory_enterprise').selectOption('directory-enterprise-1099');
  if ((await filtered).status() !== 200) throw new Error('paged enterprise filter failed');
  await page.waitForFunction(() => document.querySelectorAll('#directory_rows tr').length === 50);
  phase = 'cancel_collapsed_association_fetch';
  let heldResolve, release;
  const held = new Promise((resolve) => {
    heldResolve = resolve;
  });
  const released = new Promise((resolve) => {
    release = resolve;
  });
  const pattern = '**/console/user-enterprises?*';
  const block = async (route) => {
    heldResolve();
    await released;
    await route.abort().catch(() => {});
  };
  await context.route(pattern, block);
  try {
    const summary = page.locator(
      '#directory_rows tr[data-id="directory-user-0000"] .user-enterprises summary',
    );
    await summary.click();
    let timer;
    try {
      await Promise.race([
        held,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('lookup not issued')), 5000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    const failed = page.waitForEvent('requestfailed', {
      predicate: (request) => new URL(request.url()).pathname.endsWith('/console/user-enterprises'),
      timeout: 5000,
    });
    await summary.click();
    await failed;
  } finally {
    release();
    await context.unroute(pattern, block);
  }
  if (await page.locator('.user-enterprises .role-toggle').count())
    throw new Error('collapsed lookup published stale rows');
  phase = 'mobile_layout';
  await page.setViewportSize({ width: 390, height: 844 });
  if (!(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)))
    throw new Error('directory mobile overflow');
  if (pageErrors) throw new Error('page error');
  console.log(
    JSON.stringify({
      passed: true,
      pagedAssociations: true,
      pagedKeys: true,
      outsidePageOwnership: true,
      canceledLookup: true,
      staleMetadataRejected: true,
      staleRateRejected: true,
      pageErrors,
    }),
  );
} catch {
  console.error(
    JSON.stringify({ passed: false, phase, error: 'management_pagination_validation_failed' }),
  );
  process.exitCode = 1;
} finally {
  await browser?.close();
  messages.close();
}
