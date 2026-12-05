import { productID } from './product-id.mjs';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash, X509Certificate } from 'node:crypto';
import { chromium } from 'playwright';
const root = process.argv[2],
  cfg = JSON.parse(await readFile(`${root}/manual-test/config.json`, 'utf8'));
const cert = new X509Certificate(await readFile(`${root}/manual-test/server.crt`));
const pin = createHash('sha256')
  .update(cert.publicKey.export({ type: 'spki', format: 'der' }))
  .digest('base64');
const browser = await chromium.launch({
  headless: true,
  args: [`--ignore-certificate-errors-spki-list=${pin}`],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } }),
  errors = [],
  report = {};
let latestSession;
const createdTargets = [];
page.on('response', async (response) => {
  if (
    response.ok() &&
    response.request().method() === 'POST' &&
    response.url().endsWith('/vnc/api/v2/connection-targets/')
  )
    createdTargets.push((await response.json()).data);
  if (
    response.ok() &&
    response.request().method() === 'POST' &&
    response.url().endsWith('/vnc/api/v2/sessions/')
  )
    latestSession = (await response.json()).data.business_session_id;
});
page.on('pageerror', (e) => errors.push(e.message));
async function visit(cap) {
  await page.goto(
    `${cfg.public_origin}/${productID}/webclient/${cap}/${cap === 'ssh' ? '' : '?viewer=1'}`,
  );
  if (await page.locator('#credential').isVisible()) {
    await page.fill(
      '#credential',
      (await readFile(`${root}/manual-test/access.key`, 'utf8')).trim(),
    );
    await page.click('#login-form button');
  }
  await page.waitForFunction(() => !document.body.classList.contains('login-required'));
  await page.locator('#hosts-resize').waitFor();
}
async function api(path, method = 'GET', body = null) {
  return page.evaluate(
    async ({ path, method, body }) => {
      const csrf = (await (await fetch(`/${document.documentElement.dataset.productId}/webclient/access/v2/session/`)).json()).data
        .csrf_token;
      const r = await fetch(`/${document.documentElement.dataset.productId}/webclient/vnc/api/v2/${path}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrf,
          'X-Request-ID': crypto.randomUUID(),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (r.status === 204) return null;
      const result = await r.json();
      if (!r.ok) throw Error(result.error.message);
      return result.data;
    },
    { path, method, body },
  );
}
let target;
try {
  for (const cap of ['vnc', 'rdp', 'ssh']) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await visit(cap);
    const before = await page.locator('#hosts-sidebar').boundingBox(),
      grip = await page.locator('#hosts-resize').boundingBox();
    await page.mouse.move(grip.x + 4, 220);
    await page.mouse.down();
    await page.mouse.move(grip.x + 124, 220, { steps: 10 });
    await page.mouse.up();
    const resized = await page.locator('#hosts-sidebar').boundingBox();
    assert.ok(resized.width > before.width + 100);
    await page.click('#hosts-collapse');
    assert.equal(await page.getAttribute('#hosts-toggle', 'aria-expanded'), 'false');
    await page.reload();
    await page.waitForFunction(() => !document.body.classList.contains('login-required'));
    await page.click('#hosts-expand');
    assert.equal(await page.getAttribute('#hosts-toggle', 'aria-expanded'), 'true');
    assert.ok(
      Math.abs((await page.locator('#hosts-sidebar').boundingBox()).width - resized.width) < 2,
    );
    await page.locator('#hosts-resize').focus();
    await page.keyboard.press('ArrowRight');
    assert.ok((await page.locator('#hosts-sidebar').boundingBox()).width > resized.width + 14);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.click('#hosts-collapse');
    await page.click('#hosts-expand');
    assert.ok(
      (await page.locator('#hosts-sidebar').boundingBox()).right <= 390 ||
        (await page.locator('#hosts-sidebar').boundingBox()).width <= 342,
    );
    report[cap] = { resized: true, collapsed: true, persisted: true, keyboard: true, mobile: true };
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await visit('vnc');
  const credentials = JSON.parse(
    await readFile(`${root}/manual-test/sidebar-auth/vnc-credentials.json`, 'utf8'),
  );
  await page.click('#connection-new');
  assert.equal(await page.locator('#connection-vnc-fields').isVisible(), true);
  await page.fill('#connection-label', 'VNC account test');
  await page.fill('#connection-host', '127.0.0.1');
  await page.fill('#connection-port', '19592');
  await page.fill('#connection-vnc-username', credentials.username);
  await page.click('#connection-save');
  await page.waitForSelector('#vnc-auth[open]');
  assert.equal(await page.inputValue('#vnc-username'), credentials.username);
  assert.equal(await page.locator('#vnc-username-label').isVisible(), true);
  await page.fill('#vnc-password', 'wrong-test-password');
  await page.click('#vnc-auth-form button[type=submit]');
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'failed');
  const list = await api('connection-targets/');
  target = list.items.find((t) => t.label === 'VNC account test');
  assert.ok(target);
  await page.locator(`#hosts button[data-target-id="${target.target_id}"]`).click();
  await page.waitForSelector('#vnc-auth[open]');
  assert.equal(await page.inputValue('#vnc-username'), credentials.username);
  assert.equal(await page.inputValue('#vnc-password'), '');
  await page.fill('#vnc-password', credentials.password);
  await page.click('#vnc-auth-form button[type=submit]');
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'active');
  const old = latestSession;
  await api(`sessions/${old}/`, 'DELETE');
  for (let i = 0; i < 150 && latestSession === old; i++) await page.waitForTimeout(100);
  assert.notEqual(latestSession, old);
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'active');
  assert.equal(await page.locator('#vnc-auth').evaluate((el) => el.open), false);
  const counts = JSON.parse(
    await readFile(`${root}/manual-test/sidebar-auth/vnc-credentials-report.json`, 'utf8'),
  );
  assert.ok(counts.successes >= 2);
  assert.ok(counts.rejected >= 1);
  report.vncCredentials = {
    defaultUsername: true,
    passwordAccepted: true,
    badPasswordRejected: true,
    automaticReconnect: true,
  };
  assert.ok(
    !(await readFile(`${root}/manual-test/${productID}.connections.json`, 'utf8')).includes(
      credentials.password,
    ),
  );
  report.vncCredentials.passwordNotPersisted = true;
  await page.click('#connection-new');
  await page.fill('#connection-label', 'VNC credential isolation test');
  await page.fill('#connection-host', '127.0.0.1');
  await page.fill('#connection-port', '19592');
  await page.fill('#connection-vnc-username', 'another-user');
  await page.click('#connection-save');
  await page.waitForSelector('#vnc-auth[open]');
  assert.equal(await page.inputValue('#vnc-username'), 'another-user');
  assert.equal(await page.inputValue('#vnc-password'), '');
  report.vncCredentials.crossTargetIsolation = true;
  await page.click('#vnc-auth-cancel');
  assert.deepEqual(errors, []);
  await writeFile(`${root}/manual-test/sidebar-auth-report.json`, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} catch (error) {
  console.error(JSON.stringify({ error: error.message, errors }));
  throw error;
} finally {
  for (const item of createdTargets)
    await api(`connection-targets/${item.target_id}/`, 'DELETE', {
      expected_revision: item.revision,
    }).catch(() => {});
  await browser.close();
}
