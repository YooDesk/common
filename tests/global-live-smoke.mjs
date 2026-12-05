// 真实Global入口的只读验收；可选管理员凭据只从调用者指定的受保护文件读取。
import { productDirectoryName } from './product-id.mjs';
import { liveOrigin } from './live-origin.mjs';
import { productID, productName } from './product-id.mjs';
import { chromium } from 'playwright';
import { mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, join } from 'node:path';

const args = process.argv.slice(2);
const argument = (name, fallback) => {
  const position = args.indexOf(name);
  return position < 0 ? fallback : args[position + 1];
};
const origin = liveOrigin(argument('--origin', process.env.GLOBAL_ORIGIN), '--origin or GLOBAL_ORIGIN');
const output = resolve(argument('--output', '../artifacts/global-live-smoke'));
const localCredentialFile = process.env.LOCALAPPDATA
  ? join(process.env.LOCALAPPDATA, productDirectoryName, 'credentials', 'global-admin.json')
  : undefined;
const credentialFile = argument(
  '--credentials-file',
  process.env.GLOBAL_ADMIN_CREDENTIALS_FILE ||
    (localCredentialFile && existsSync(localCredentialFile) ? localCredentialFile : undefined),
);
const base = `${origin}/${productID}/`;
const report = {
  origin,
  started_at: new Date().toISOString(),
  checks: [],
  authenticated: false,
  skipped: [],
  passed: false,
};
let browser;
let phase = 'startup';
const recentResponses = [];
const check = (name, passed, details = {}) => {
  report.checks.push({ name, passed, ...details });
  if (!passed) throw new Error('live check failed');
};
try {
  await mkdir(output, { recursive: true });
  browser = await chromium.launch({ channel: 'chromium', headless: true });
  const context = await browser.newContext(); // 不绕过浏览器证书校验。
  context.on('response', (response) => {
    const url = new URL(response.url());
    if (url.origin === origin) {
      recentResponses.push({ path: url.pathname, status: response.status() });
      if (recentResponses.length > 32) recentResponses.shift();
    }
  });
  const page = await context.newPage();
  let pageErrors = 0;
  page.on('pageerror', () => pageErrors++);
  phase = 'public_entry';
  const entry = await page.goto(origin, { waitUntil: 'networkidle' });
  check(
    'https_entry_and_initialized_user_login',
    entry.status() === 200 && page.url() === `${base}account/login/`,
    { status: entry.status() },
  );
  check(
    'ordinary_login_heading',
    await page.getByRole('heading', { name: '登录账号', exact: true }).isVisible(),
  );
  await page.screenshot({ path: `${output}/user-login-desktop.png`, fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  check(
    'ordinary_login_mobile_fit',
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
  );
  await page.screenshot({ path: `${output}/user-login-mobile.png`, fullPage: true });
  await page.setViewportSize({ width: 1280, height: 720 });
  const adminEntry = await page.goto(`${base}admin/login/`);
  check(
    'administrator_login_form',
    (await page.getByLabel('用户名', { exact: true }).count()) === 1 &&
      (await page.getByLabel('密码', { exact: true }).count()) === 1,
  );
  check(
    'login_security_headers',
    (adminEntry.headers()['content-security-policy'] || '').includes("frame-ancestors 'none'") &&
      adminEntry.headers()['cache-control'] === 'no-store',
  );
  await page.screenshot({ path: `${output}/login-desktop.png`, fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: `${output}/login-mobile.png`, fullPage: true });
  await page.setViewportSize({ width: 1280, height: 720 });
  phase = 'unauthenticated_boundaries';
  for (const resource of [
    'settings',
    'users',
    'devices',
    'enterprises',
    'remote-sessions',
    'relay-limits',
  ]) {
    const response = await context.request.get(`${base}api/v2/admin/console/${resource}`);
    check(`console_${resource}_denies_anonymous`, response.status() === 401, {
      status: response.status(),
    });
  }
  for (const path of [
    'admin/',
    'admin/nodes/',
    'admin/ice-sites/',
    'api/v2/admin/ice-sites/?owner_kind=global&owner_id=global',
    'api/v2/admin/ice-sites/list/',
    'admin/sites/',
    'admin/relay-limits/',
    'api/v2/admin/session/',
  ]) {
    const response = await context.request.get(base + path);
    check(`denies_anonymous_${path}`, response.status() === 401, { status: response.status() });
  }
  for (const path of [
    'scripts/admin.js',
    'scripts/admin-directory.js',
    'scripts/admin-enterprises.js',
    'scripts/remote-sessions.js',
    'scripts/relay-rate.js',
    'styles/admin.css',
  ]) {
    const response = await context.request.get(`${base}admin/assets/${path}`);
    check(
      `embedded_${path}`,
      response.status() === 200 &&
        (response.headers()['content-type'] || '').includes(
          path.endsWith('.css') ? 'text/css' : 'javascript',
        ),
      { status: response.status() },
    );
  }
  const stylesheet = await context.request.get(`${base}admin/assets/styles/admin.css`);
  const styles = await stylesheet.text();
  check(
    'unified_site_and_relay_layout_styles',
    styles.includes('.sites-layout') &&
      styles.includes('.relay-layout') &&
      styles.includes('.management-card'),
  );
  for (const path of [
    'admin/assets/admin.html',
    'admin/assets/gateway.json',
    'admin/assets/scripts/admin.js?cache=1',
  ]) {
    const response = await context.request.get(base + path);
    check(`rejects_invalid_asset_${path}`, response.status() === 404, {
      status: response.status(),
    });
  }
  const setup = await context.request.get(`${base}admin/setup/`, { maxRedirects: 0 });
  check(
    'initialized_setup_does_not_reinitialize',
    setup.status() === 303 && setup.headers().location === `/${productID}/admin/login/`,
    { status: setup.status() },
  );
  const csrf = await context.request.post(`${base}api/v2/admin/console/settings`, {
    headers: { Origin: 'https://foreign.invalid', 'X-Admin-CSRF': 'invalid' },
    data: {},
  });
  check('cross_origin_write_denied', csrf.status() === 400, { status: csrf.status() });

  if (credentialFile) {
    phase = 'administrator_login';
    const metadata = await stat(credentialFile);
    if (!metadata.isFile() || metadata.size > 4096) throw new Error('invalid credential file');
    const credentials = JSON.parse(await readFile(credentialFile, 'utf8'));
    if (typeof credentials.username !== 'string' || typeof credentials.password !== 'string')
      throw new Error('invalid credential file');
    await page.goto(`${base}admin/login/`);
    await page.getByLabel('用户名', { exact: true }).fill(credentials.username);
    await page.getByLabel('密码', { exact: true }).fill(credentials.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.waitForURL(`${base}admin/`);
    check(
      'authenticated_console_home',
      await page.getByRole('heading', { name: `${productName} 管理后台`, exact: true }).isVisible(),
    );
    report.authenticated = true;
    phase = 'authenticated_read_only';
    for (const [name, resource] of [
      ['用户列表', 'users'],
      ['设备列表', 'devices'],
      ['当前远程', 'remote-sessions'],
      ['企业归属', 'enterprises'],
    ]) {
      const [response] = await Promise.all([
        page.waitForResponse(
          (reply) => new URL(reply.url()).pathname === `/${productID}/api/v2/admin/console/${resource}`,
        ),
        page.getByRole('tab', { name, exact: true }).click(),
      ]);
      const body = await response.json();
      check(
        `authenticated_${resource}`,
        response.status() === 200 && Array.isArray(body.data?.items),
        { status: response.status() },
      );
    }
    await page.getByRole('tab', { name: '系统配置', exact: true }).click();
    await page.waitForFunction(() => !document.getElementById('registration').disabled);
    const settingsResponse = await context.request.get(`${base}api/v2/admin/console/settings`);
    const settingsData = (await settingsResponse.json()).data;
    const settings = settingsData?.settings;
    report.smtp_last_delivery = settingsData?.smtp_last_delivery ?? null;
    report.capabilities = {
      email_registration_enabled: settings?.email_registration_enabled === true,
      smtp_host_configured: Boolean(settings?.smtp?.host),
      smtp_sender_configured: Boolean(settings?.smtp?.from),
      smtp_password_set: settingsData?.smtp_password_set === true,
      scan_client_configured: Boolean(settings?.wecom?.client_id),
      scan_secret_set: settingsData?.wecom_secret_set === true,
      wecom_enabled: settings?.wecom_enabled === true,
      feishu_enabled: settings?.feishu_enabled === true,
      dingtalk_enabled: settings?.dingtalk_enabled === true,
    };
    check(
      'settings_secrets_redacted',
      settingsResponse.status() === 200 &&
        !settings?.smtp?.password &&
        !settings?.wecom?.client_secret,
    );
    await page.screenshot({ path: `${output}/console-settings.png`, fullPage: true });
    phase = 'administrator_logout';
    await page.getByRole('button', { name: '退出管理', exact: true }).click();
    await page.waitForURL(`${base}admin/login/`);
    const session = await context.request.get(`${base}api/v2/admin/session/`);
    check('administrator_logout_revokes_session', session.status() === 401);
  } else {
    report.skipped.push(
      'Authenticated production console: no administrator credential file supplied.',
    );
  }
  check('no_browser_page_errors', pageErrors === 0, { count: pageErrors });
  report.passed = true;
} catch (error) {
  report.failure_phase = phase; // 不输出可能含用户名、密码或Cookie的Playwright异常。
  report.failure_kind = error.name;
  report.recent_responses = recentResponses;
  process.exitCode = 1;
} finally {
  report.completed_at = new Date().toISOString();
  await browser?.close();
  await writeFile(`${output}/report.json`, JSON.stringify(report, null, 2) + '\n');
  console.log(
    JSON.stringify({
      passed: report.passed,
      checks: report.checks.length,
      authenticated: report.authenticated,
      skipped: report.skipped.length,
      failure_phase: report.failure_phase,
      report: `${output}/report.json`,
    }),
  );
}
