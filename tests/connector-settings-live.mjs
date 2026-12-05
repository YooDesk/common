// Explicit live acceptance. Credentials are read locally and never printed.
import { chromium } from 'playwright';
import { readFile, mkdir, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
import { productID, productDirectoryName } from './product-id.mjs';
import { liveOrigin } from './live-origin.mjs';

const origin = liveOrigin(process.env.GLOBAL_ORIGIN, 'GLOBAL_ORIGIN');
const productEnv = productID.replaceAll('-', '_');
let connector = process.env.CONNECTOR_SETTINGS_TEST_ADMIN_URL;
const executable = process.env.CONNECTOR_SETTINGS_TEST_EXE;
if (!connector && !executable) throw new Error('Set CONNECTOR_SETTINGS_TEST_ADMIN_URL or CONNECTOR_SETTINGS_TEST_EXE');
const root = join(process.env.LOCALAPPDATA, productDirectoryName);
const credentials = JSON.parse(await readFile(join(root, 'local-x64-release/live-qa-account.json'), 'utf8'));
const originalPassword = (await readFile(join(root, 'local-x64-release/certs/access.key'), 'utf8')).trim();
const evidence = new URL('../../artifacts/connector-settings-live/', import.meta.url);
await mkdir(evidence, { recursive: true });
const browser = await chromium.launch({ channel: 'chromium', headless: true });
const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
const local = await context.newPage();
const account = await context.newPage();
const results = [];
let phase = 'startup';
let passwordChanged = false;
let temporaryPassword = '';
let originalSettings;
let card;
let device;
let guest;
const guestErrors = [];
let connectorProcess;
let identityPath;
if (!connector) {
  identityPath = join(root, 'local-x64-release', 'live-test-' + randomUUID() + '.json');
  connectorProcess = spawn(executable, [`${origin}/${productID}/`], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, [`${productEnv}_CONNECTOR_PORT`]: '0',
        [`${productEnv}_BACKEND_KEY_FILE`]: join(root, 'local-x64-release/certs/connector-backend.key'),
        [`${productEnv}_CONNECTOR_IDENTITY_FILE`]: identityPath },
    });
  const lines = createInterface({ input: connectorProcess.stdout });
  connector = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('test Connector startup timeout')), 10000);
    connectorProcess.once('error', reject);
    lines.once('line', line => {
      clearTimeout(timeout);
      if (!line.startsWith('Connector: http://127.0.0.1:')) return reject(new Error('test Connector startup failed'));
      resolve(line.slice('Connector: '.length));
    });
  });
  lines.close();
}
const status = () => local.evaluate(async () => (await fetch('/api/admin/saas/desktop',
  { headers: { 'x-connector-admin-page': '1' } })).json());
const settings = () => local.evaluate(async () => (await fetch('/api/admin/local-settings',
  { headers: { 'x-connector-admin-page': '1' } })).json());
function begin(name) { phase = name; console.log(JSON.stringify({ phase })); }
function pass() { results.push({ phase, passed: true }); }
async function idle() {
  await local.waitForFunction(() => !document.querySelector('#local-protocols').disabled);
}
async function toggle(protocol, enabled) {
  await idle();
  const input = local.locator(`[data-protocol="${protocol}"]`);
  if (await input.isChecked() === enabled) return;
  const saved = local.waitForResponse(r => r.url().endsWith('/api/admin/local-settings') && r.request().method() === 'POST');
  await input.setChecked(enabled);
  assert.equal((await saved).status(), 200);
  await idle();
}
async function password(value) {
  await idle();
  await local.locator('#password').fill(value);
  const saved = local.waitForResponse(r => r.url().endsWith('/api/admin/local-settings') && r.request().method() === 'POST');
  await local.locator('#save-password').click();
  assert.equal((await saved).status(), 200);
  await idle();
  assert.equal(await local.locator('#password').inputValue(), value, 'saved password must be readable on the local page');
}
async function directory(protocol, enabled) {
  for (let attempt = 0; attempt < 35; attempt++) {
    await account.goto(origin + `/${productID}/account/`);
    card = account.locator('.device-card').filter({ has: account.locator('.device-code', { hasText: device }) });
    const count = await card.locator(`a.protocol-tag[href*="/${protocol}/"]`).count();
    if ((count > 0) === enabled && await card.count()) return;
    await account.waitForTimeout(1000);
  }
  throw new Error('capability directory did not converge');
}
try {
  local.setDefaultTimeout(15000);
  account.setDefaultTimeout(15000);
  begin('local_settings_ui');
  await local.goto(connector);
  await idle();
  originalSettings = await settings();
  assert.ok(Array.isArray(originalSettings.disabled));
  const pageErrors = [];
  local.on('pageerror', () => pageErrors.push(true));
  pass();

  begin('protocol_off_on_persistence');
  for (const protocol of ['desk', 'ssh', 'rdp', 'vnc']) {
    await toggle(protocol, false);
    await local.reload();
    await idle();
    assert.equal(await local.locator(`[data-protocol="${protocol}"]`).isChecked(), false);
    await toggle(protocol, true);
  }
  pass();

  begin('master_switch');
  await local.locator('#remote-access').uncheck();
  await idle();
  assert.equal((await settings()).remote_enabled, false);
  await local.locator('#remote-access').check();
  await idle();
  assert.equal((await settings()).remote_enabled, true);
  pass();

  begin('invalid_password_ui');
  await local.locator('#password').fill('short');
  await local.locator('#save-password').click();
  await local.locator('.toast').filter({ hasText: '6' }).waitFor();
  assert.equal(await local.locator('#password').inputValue(), 'short');
  await local.locator('#password').fill('');
  pass();

  begin('password_visibility_and_unsaved_draft');
  await local.locator('#password').fill('unsaved-fixture-draft');
  await local.locator('#password-visibility').click();
  assert.equal(await local.locator('#password').getAttribute('type'), 'text');
  await local.locator('#password-visibility').click();
  assert.equal(await local.locator('#password').getAttribute('type'), 'password');
  await local.waitForTimeout(2500);
  assert.equal(await local.locator('#password').inputValue(), 'unsaved-fixture-draft');
  await local.locator('#password').fill('');
  pass();

  begin('live_global_login_and_connector_consent');
  await account.goto(origin + `/${productID}/account/login/`);
  await account.getByLabel('邮箱', { exact: true }).fill(credentials.email);
  await account.getByLabel('密码', { exact: true }).fill(credentials.password);
  await account.getByRole('button', { name: '邮箱登录', exact: true }).click();
  await account.waitForURL(`**/${productID}/account/`);
  await local.locator('#account-name').click();
  await local.locator('#authorization-link').waitFor();
  const consentURL = await local.locator('#authorization-link').getAttribute('href');
  await account.goto(consentURL);
  assert.equal((await status()).has_account, false);
  await account.getByRole('link', { name: '取消并返回个人中心', exact: true }).click();
  await account.waitForURL(`**/${productID}/account/`);
  assert.equal((await status()).has_account, false);
  await account.goto(consentURL);
  await account.getByRole('link', { name: '使用其他账号', exact: true }).click();
  await account.waitForURL(`**/${productID}/account/login/`);
  await account.getByLabel('邮箱', { exact: true }).waitFor();
  await account.waitForTimeout(2500);
  assert.ok(new URL(account.url()).pathname.endsWith('/account/login/'));
  await account.goto(consentURL);
  for (const width of [1360, 390]) {
    await account.setViewportSize({ width, height: 900 });
    assert.equal(await account.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await account.screenshot({ path: new URL(`consent-${width}.png`, evidence).pathname.replace(/^\/(\w:)/, '$1'), scale: 'css' });
  }
  await account.setViewportSize({ width: 1360, height: 900 });
  await account.locator('#confirm_submit').click();
  await account.waitForURL(`**/${productID}/account/`);
  await account.screenshot({ path: new URL('consent-authorized.png', evidence).pathname.replace(/^\/(\w:)/, '$1'), scale: 'css' });
  await local.waitForFunction(async () => (await (await fetch('/api/admin/saas/desktop',
    { headers: { 'x-connector-admin-page': '1' } })).json()).has_account);
  device = (await status()).device_id;
  await directory('desk', true);
  pass();

  begin('global_ready_protocol_actions');
  assert.equal(await card.locator('a.protocol-tag[href*="/vnc/"]').count(), 0);
  await directory('ssh', true);
  await directory('rdp', true);
  console.log(JSON.stringify({ onlineAttribute: await card.getAttribute('data-online'), onlineCount: await account.locator('#online_count').textContent() }));
  assert.equal(await card.getAttribute('data-online'), 'true');
  assert.equal(await account.locator('#online_count').textContent(), '1');
  await account.locator('[data-filter="online"]').click();
  await card.waitFor({ state: 'visible' });
  await account.locator('[data-filter="offline"]').click();
  await card.waitFor({ state: 'hidden' });
  await account.locator('[data-filter="all"]').click();
  await card.waitFor({ state: 'visible' });
  await account.screenshot({ path: new URL('global-device-actions.png', evidence).pathname.replace(/^\/(\w:)/, '$1'), scale: 'css' });
  for (const width of [1360, 390]) {
    await account.setViewportSize({ width, height: 900 });
    await card.scrollIntoViewIfNeeded();
    const bounds = await card.boundingBox();
    for (const action of await card.locator('.device-bottom .button').all()) {
      const box = await action.boundingBox();
      assert.ok(box.x >= bounds.x && box.x + box.width <= bounds.x + bounds.width);
      assert.ok(box.height <= 44);
    }
    const overflow = await account.evaluate(() => document.documentElement.scrollWidth > innerWidth);
    if (overflow) console.log(JSON.stringify({ width, overflow: await account.evaluate(() =>
      [...document.querySelectorAll('body *')].filter(element => element.getBoundingClientRect().right > innerWidth + 1)
        .slice(0, 8).map(element => ({ tag: element.tagName, className: element.className, width: element.getBoundingClientRect().width }))) }));
    assert.equal(overflow, false);
    await card.screenshot({ path: new URL(`global-device-card-${width}.png`, evidence).pathname.replace(/^\/(\w:)/, '$1'), scale: 'css' });
  }
  await account.setViewportSize({ width: 1360, height: 900 });
  pass();

  begin('live_password_rotation');
  const rotated = temporaryPassword = randomUUID();
  passwordChanged = true;
  await password(rotated);
  pass();

  begin('global_desk_real_frame_and_password');
  const guestContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  guest = await guestContext.newPage();
  guest.on('pageerror', error => guestErrors.push(error.name + ': ' + error.message));
  guest.on('response', response => {
    if (response.status() >= 400) guestErrors.push(response.status() + ' ' + new URL(response.url()).pathname);
  });
  let streamClosed = false;
  guest.on('websocket', socket => {
    if (new URL(socket.url()).pathname.endsWith('/stream/')) socket.on('close', () => { streamClosed = true; });
  });
  guest.setDefaultTimeout(25000);
  await directory('desk', true);
  const viewerURL = await card.locator('a.protocol-tag[href*="/desk/"]').getAttribute('href');
  const response = await guest.goto(viewerURL);
  assert.equal(response.status(), 200);
  await guest.locator('#login-form[data-ready="1"]').waitFor();
  await guest.locator('#credential').fill(originalPassword);
  await guest.locator('#login-form button[type=submit]').click();
  await guest.locator('#login-error').filter({ hasText: 'incorrect local access password' }).waitFor();
  await guest.locator('#credential').fill(rotated);
  await guest.locator('#login-form button[type=submit]').click();
  await guest.waitForFunction(() => window[document.documentElement.dataset.productId + '-desk-diagnostics']?.decodedFrames > 0, undefined, { timeout: 40000 });
  await guest.screenshot({ path: new URL('global-desk.png', evidence).pathname.replace(/^\/(\w:)/, '$1'), scale: 'css' });
  pass();

  begin('disabled_protocol_denies_existing_link_and_global_action');
  streamClosed = false;
  await toggle('desk', false);
  for (let attempt = 0; !streamClosed && attempt < 20; attempt++) await local.waitForTimeout(250);
  assert.equal(streamClosed, true);
  const disabled = await guestContext.request.get(viewerURL);
  assert.ok([403, 404].includes(disabled.status()));
  assert.ok((await disabled.text()).trim().length > 0);
  const disabledPage = await guest.goto(viewerURL, { waitUntil: 'domcontentloaded' });
  assert.ok([403, 404].includes(disabledPage.status()));
  await guest.screenshot({ path: new URL('global-disabled-method.png', evidence).pathname.replace(/^\/(\w:)/, '$1'), scale: 'css' });
  await directory('desk', false);
  await toggle('desk', true);
  await directory('desk', true);
  pass();

  begin('desktop_and_narrow_visual');
  await local.locator('#password').fill('');
  await local.screenshot({ path: new URL('connector-desktop.png', evidence).pathname.replace(/^\/(\w:)/, '$1'), scale: 'css' });
  for (const width of [1360, 760, 390]) {
    await local.setViewportSize({ width, height: 900 });
    assert.equal(await local.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    for (const selector of ['#remote-access', '#local-protocols', '#password', '#save-password']) {
      await local.locator(selector).scrollIntoViewIfNeeded();
      const box = await local.locator(selector).boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width);
    }
    await local.screenshot({ path: new URL(`connector-${width}.png`, evidence).pathname.replace(/^\/(\w:)/, '$1'), scale: 'css' });
  }
  assert.deepEqual(pageErrors, []);
  pass();
} catch (error) {
  results.push({ phase, passed: false });
  console.log(JSON.stringify({ phase, failed: true }));
  const safeError = [originalPassword, credentials.password, temporaryPassword].filter(Boolean)
    .reduce((message, secret) => message.replaceAll(secret, '[redacted]'), String(error.message));
  console.log(JSON.stringify({ error: safeError.slice(0, 1500) }));
  await local.screenshot({ path: new URL('failure-local.png', evidence).pathname.replace(/^\/(\w:)/, '$1') }).catch(() => {});
  await account.screenshot({ path: new URL('failure-account.png', evidence).pathname.replace(/^\/(\w:)/, '$1') }).catch(() => {});
  if (guest) {
    const details = JSON.stringify({ guestStatus: await guest.locator('#status').textContent().catch(() => ''),
      guestMessage: await guest.locator('#message').textContent().catch(() => ''),
      loginError: await guest.locator('#login-error').textContent().catch(() => ''),
      errors: guestErrors });
    console.log([originalPassword, credentials.password, temporaryPassword].filter(Boolean)
      .reduce((message, secret) => message.replaceAll(secret, '[redacted]'), details));
    await guest.screenshot({ path: new URL('failure-guest.png', evidence).pathname.replace(/^\/(\w:)/, '$1') }).catch(() => {});
  }
  process.exitCode = 1;
} finally {
  begin('restore_local_settings');
  try {
    if (passwordChanged) await password(originalPassword);
    assert.ok((await readFile(join(root, 'local-x64-release/certs/access.key'), 'utf8')).trim() === originalPassword, 'original password must be restored');
    if (originalSettings) for (const protocol of ['desk', 'ssh', 'rdp', 'vnc']) {
      await toggle(protocol, !originalSettings.disabled.includes(protocol));
    }
    if (originalSettings && await local.locator('#remote-access').isChecked() !== originalSettings.remote_enabled) {
      await local.locator('#remote-access').setChecked(originalSettings.remote_enabled);
      await idle();
    }
    pass();
  } catch { results.push({ phase, passed: false }); process.exitCode = 1; }
  if (device) {
    begin('remove_isolated_test_device');
    try {
      await account.goto(origin + `/${productID}/account/`);
      const testCard = account.locator('.device-card').filter({ has: account.locator('.device-code', { hasText: device }) });
      if (await testCard.count()) {
        account.once('dialog', dialog => dialog.accept());
        await testCard.locator('button[value=delete]').click();
        await testCard.waitFor({ state: 'detached' });
      }
      pass();
    } catch { results.push({ phase, passed: false }); process.exitCode = 1; }
  }
  await writeFile(new URL('report.json', evidence), JSON.stringify(results, null, 2));
  await browser.close();
  connectorProcess?.kill();
  if (identityPath) await unlink(identityPath).catch(() => {});
}
