// 真实 Global 管理台验收。凭据位于用户目录；配置测试必须恢复原值。
import { productDirectoryName } from './product-id.mjs';
import { liveOrigin } from './live-origin.mjs';
import { productID, productName } from './product-id.mjs';
import { chromium } from 'playwright';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';

const origin = liveOrigin(process.env.GLOBAL_ORIGIN, 'GLOBAL_ORIGIN');
const base = `${origin}/${productID}/`;
const credentialFile =
  process.env.GLOBAL_ADMIN_CREDENTIALS_FILE ||
  join(process.env.LOCALAPPDATA, productDirectoryName, 'credentials', 'global-admin.json');
const output = resolve('../artifacts/global-live-management');
const report = { checks: [], skipped: [], cleanup: [], passed: false };
let browser;
let phase = 'startup';
const check = (name, passed) => {
  report.checks.push({ name, passed });
  if (!passed) throw new Error('management check failed');
};
try {
  await mkdir(output, { recursive: true });
  const credentials = JSON.parse(await readFile(credentialFile, 'utf8'));
  browser = await chromium.launch({ channel: 'chromium', headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  let errors = 0;
  page.on('pageerror', () => errors++);
  const capture = async (name) => {
    await page.screenshot({ path: `${output}/${name}-desktop.png`, fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    check(
      `${name}_mobile_fit`,
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    );
    await page.screenshot({ path: `${output}/${name}-mobile.png`, fullPage: true });
    await page.setViewportSize({ width: 1280, height: 800 });
  };
  const formPost = async (target, button, status, name) => {
    const [reply] = await Promise.all([
      target.waitForResponse((r) => r.request().method() === 'POST'),
      target.waitForNavigation({ waitUntil: 'domcontentloaded' }),
      button.click(),
    ]);
    check(name, reply.status() === status);
  };
  const settingsPage = async () => {
    await page.goto(`${base}admin/`);
    await page.getByRole('tab', { name: '系统配置', exact: true }).click();
    await page.locator('#smtp_from_name').waitFor({ state: 'visible' });
    await page.waitForFunction(() => !document.getElementById('registration').disabled);
  };
  const saveSettings = async () => {
    const [reply] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().endsWith('/console/settings') && r.request().method() === 'POST',
      ),
      page.getByRole('button', { name: '保存配置', exact: true }).click(),
    ]);
    check('settings_save_response', reply.status() === 200);
    await page.waitForFunction(() => !document.getElementById('registration').disabled);
  };
  phase = 'login';
  await page.goto(`${base}admin/login/`);
  await page.getByLabel('用户名', { exact: true }).fill(credentials.username);
  await page.getByLabel('密码', { exact: true }).fill(credentials.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.waitForURL(`${base}admin/`);
  check('administrator_login', true);

  phase = 'directory_and_search';
  for (const label of ['用户列表', '设备列表', '当前远程', '企业归属']) {
    await page.getByRole('tab', { name: label, exact: true }).click();
    check(
      `tab_${label}`,
      await page.getByRole('heading', { name: label, exact: true }).isVisible(),
    );
  }
  await page.getByRole('tab', { name: '用户列表', exact: true }).click();
  await page.getByLabel('搜索列表', { exact: true }).fill(`${productID}-qa-no-match-20261102`);
  const [search] = await Promise.all([
    page.waitForResponse(
      (r) => r.url().includes('/console/users?') && r.request().method() === 'GET',
    ),
    page
      .locator('#directory_search_form')
      .getByRole('button', { name: '搜索', exact: true })
      .click(),
  ]);
  check(
    'unmatched_search_empty',
    search.status() === 200 && (await search.json()).data.items.length === 0,
  );

  phase = 'settings_roundtrip';
  await settingsPage();
  const originalName = await page.locator('#smtp_from_name').inputValue();
  let settingsTouched = false;
  try {
    settingsTouched = true;
    await page.locator('#smtp_from_name').fill(`${productName} QA`);
    await saveSettings();
    await settingsPage();
    check(
      'settings_persist_after_reload',
      (await page.locator('#smtp_from_name').inputValue()) === `${productName} QA`,
    );
    await capture('settings');
  } finally {
    if (settingsTouched) {
      await settingsPage();
      await page.locator('#smtp_from_name').fill(originalName);
      await saveSettings();
      await settingsPage();
      const restored = (await page.locator('#smtp_from_name').inputValue()) === originalName;
      report.cleanup.push({ name: 'settings_restored', passed: restored });
      check('settings_restored', restored);
    }
  }

  phase = 'nodes';
  await page.goto(`${base}admin/nodes/`);
  check(
    'global_node_visible',
    (await page.getByRole('region', { name: '站点节点 ice-global', exact: true }).count()) === 1,
  );
  check(
    'edge_node_visible',
    (await page.getByRole('region', { name: '站点节点 edge-public', exact: true }).count()) === 1,
  );
  await capture('nodes');
  const sessionsReply = await context.request.get(`${base}api/v2/admin/console/remote-sessions`);
  check('read_remote_sessions_before_mutation', sessionsReply.status() === 200);
  const active = (await sessionsReply.json()).data.items.length;
  if (active) {
    report.skipped.push('ICE assignment and relay mutations skipped: active remote sessions.');
  } else {
    for (const kind of ['global', 'edge', 'enterprise', 'user']) {
      phase = `ice_${kind}`;
      await page.goto(`${base}admin/ice-sites/?owner_kind=${kind}`);
      const first = page.locator('a.assignment-subject').first();
      if (!(await first.count())) {
        report.skipped.push(`ICE ${kind}: no existing subject; no production identity created.`);
        continue;
      }
      await first.click();
      const url = page.url();
      const mode = await page.getByLabel('分配方式', { exact: true }).inputValue();
      const selected = await page
        .locator('input[name="node_ids"]:checked')
        .evaluateAll((nodes) => nodes.map((n) => n.value));
      const options = await page
        .locator('input[name="node_ids"]')
        .evaluateAll((nodes) => nodes.map((n) => n.value));
      check(
        `${kind}_two_approved_ice_nodes`,
        options.includes('ice-global') && options.includes('edge-public'),
      );
      const stale = await context.newPage();
      await stale.goto(url);
      try {
        await page.getByLabel('分配方式', { exact: true }).selectOption('specific');
        for (const value of options)
          await page
            .locator(`input[name="node_ids"][value="${value}"]`)
            .setChecked(['ice-global', 'edge-public'].includes(value));
        await formPost(
          page,
          page.getByRole('button', { name: '保存站点分配', exact: true }),
          200,
          `${kind}_multiple_save`,
        );
        await page.goto(url);
        check(
          `${kind}_multiple_persist`,
          (await page.locator('input[name="node_ids"]:checked').count()) === 2,
        );
        await stale.getByLabel('分配方式', { exact: true }).selectOption('specific');
        await stale.locator('input[name="node_ids"][value="ice-global"]').check();
        await formPost(
          stale,
          stale.getByRole('button', { name: '保存站点分配', exact: true }),
          409,
          `${kind}_stale_write_conflict`,
        );
        await capture(`ice-${kind}`);
      } finally {
        await stale.close();
        await page.goto(url);
        await page.getByLabel('分配方式', { exact: true }).selectOption(mode);
        for (const value of options)
          await page
            .locator(`input[name="node_ids"][value="${value}"]`)
            .setChecked(selected.includes(value));
        await formPost(
          page,
          page.getByRole('button', { name: '保存站点分配', exact: true }),
          200,
          `${kind}_restore_response`,
        );
        await page.goto(url);
        const restored =
          (await page.getByLabel('分配方式', { exact: true }).inputValue()) === mode &&
          JSON.stringify(
            await page
              .locator('input[name="node_ids"]:checked')
              .evaluateAll((nodes) => nodes.map((n) => n.value)),
          ) === JSON.stringify(selected);
        report.cleanup.push({ name: `${kind}_ice_restored`, passed: restored });
        check(`${kind}_ice_restored`, restored);
      }
    }

    phase = 'relay_limits';
    const relayURL = `${base}admin/relay-limits/?target_type=global&target_id=global`;
    await page.goto(relayURL);
    const original = await page.getByLabel('限额（Mbps）', { exact: true }).inputValue();
    const temporary = original === '9.75' ? '9.5' : '9.75';
    const stale = await context.newPage();
    await stale.goto(relayURL);
    try {
      await page.getByLabel('限额（Mbps）', { exact: true }).fill(temporary);
      await formPost(
        page,
        page.getByRole('button', { name: '保存限额', exact: true }),
        200,
        'relay_save',
      );
      await page.goto(relayURL);
      check(
        'relay_persist_after_reload',
        (await page.getByLabel('限额（Mbps）', { exact: true }).inputValue()) === temporary,
      );
      await stale.getByLabel('限额（Mbps）', { exact: true }).fill('8');
      await formPost(
        stale,
        stale.getByRole('button', { name: '保存限额', exact: true }),
        409,
        'relay_stale_write_conflict',
      );
      await page.getByLabel('限额（Mbps）', { exact: true }).fill('0.000001');
      await formPost(
        page,
        page.getByRole('button', { name: '保存限额', exact: true }),
        400,
        'relay_fractional_byte_rejected',
      );
      await page.goto(relayURL);
      check(
        'relay_invalid_write_unchanged',
        (await page.getByLabel('限额（Mbps）', { exact: true }).inputValue()) === temporary,
      );
      await capture('relay-limits');
    } finally {
      await stale.close();
      await page.goto(relayURL);
      await page.getByLabel('限额（Mbps）', { exact: true }).fill(original);
      await formPost(
        page,
        page.getByRole('button', { name: '保存限额', exact: true }),
        200,
        'relay_restore_response',
      );
      await page.goto(relayURL);
      const restored =
        (await page.getByLabel('限额（Mbps）', { exact: true }).inputValue()) === original;
      report.cleanup.push({ name: 'relay_restored', passed: restored });
      check('relay_restored', restored);
    }
  }
  phase = 'logout';
  await page.goto(`${base}admin/`);
  await page.getByRole('button', { name: '退出管理', exact: true }).click();
  await page.waitForURL(`${base}admin/login/`);
  check(
    'logout_revokes_session',
    (await context.request.get(`${base}api/v2/admin/session/`)).status() === 401,
  );
  check('no_browser_page_errors', errors === 0);
  report.passed = true;
} catch {
  report.failure_phase = phase;
  process.exitCode = 1;
} finally {
  await browser?.close();
  await writeFile(`${output}/report.json`, JSON.stringify(report, null, 2) + '\n');
  console.log(
    JSON.stringify({
      passed: report.passed,
      checks: report.checks.length,
      skipped: report.skipped,
      cleanup: report.cleanup,
      failure_phase: report.failure_phase,
    }),
  );
}
