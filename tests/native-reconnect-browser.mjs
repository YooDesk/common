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
const page = await browser.newPage(),
  latest = {},
  errors = [];
let cap, csrf;
page.on('pageerror', (e) => errors.push(e.message));
page.on('response', async (response) => {
  for (const c of ['vnc', 'ssh'])
    if (
      response.ok() &&
      response.request().method() === 'POST' &&
      response.url().endsWith(`/${c}/api/v2/sessions/`)
    )
      latest[c] = (await response.json()).data.business_session_id;
});
async function visit(c) {
  cap = c;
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
  csrf = await page.evaluate(
    async () =>
      (await (await fetch(`/${document.documentElement.dataset.productId}/webclient/access/v2/session/`)).json()).data.csrf_token,
  );
  assert.equal(await page.locator('#reconnect').count(), 0);
}
async function drop() {
  const id = latest[cap];
  assert.ok(id);
  await page.evaluate(
    async ({ cap, id, csrf }) => {
      const r = await fetch(`/${document.documentElement.dataset.productId}/webclient/${cap}/api/v2/sessions/${id}/`, {
        method: 'DELETE',
        headers: { 'X-CSRF-Token': csrf, 'X-Request-ID': crypto.randomUUID() },
      });
      if (r.status !== 204) throw Error('Drop failed');
    },
    { cap, id, csrf },
  );
  for (let n = 0; n < 200 && latest[cap] === id; n++) await page.waitForTimeout(100);
  assert.notEqual(latest[cap], id);
  await page.waitForFunction(
    () => document.querySelector('#status').dataset.state === 'active',
    null,
    { timeout: 60000 },
  );
}
const report = {};
try {
  await visit('vnc');
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'active');
  assert.ok(await page.locator('#hosts button[data-target-id]').count());
  await drop();
  report.vnc = true;
  await visit('ssh');
  await page.locator('#hosts li').first().locator('button').first().click();
  const key = await readFile(`${root}/manual-test/reconnect/id_ed25519`, 'utf8');
  for (let n = 0; n < 200; n++) {
    if ((await page.getAttribute('#status', 'data-state')) === 'active') break;
    if (await page.locator('#ssh-challenge').evaluate((el) => el.open)) {
      if (await page.locator('#credential-fields').isVisible()) {
        await page.selectOption('#auth-method', 'private_key');
        await page.fill('#private-key', key);
        await page.fill('#key-passphrase', 'reconnect-test-passphrase');
      } else {
        const publicKey = (await readFile('/etc/ssh/ssh_host_ed25519_key.pub', 'utf8')).split(
          ' ',
        )[1];
        const fingerprint =
          'SHA256:' +
          createHash('sha256')
            .update(Buffer.from(publicKey, 'base64'))
            .digest('base64')
            .replace(/=+$/, '');
        assert.ok((await page.textContent('#challenge-description')).includes(fingerprint));
      }
      await page.click('#challenge-submit');
    }
    await page.waitForTimeout(200);
  }
  assert.equal(await page.getAttribute('#status', 'data-state'), 'active');
  await drop();
  assert.equal(await page.locator('#ssh-challenge').evaluate((el) => el.open), false);
  report.ssh = true;
  await page.click('#files-toggle');
  await page.locator('#remote-files li').first().waitFor();
  report.sftpRestored = true;
  const count = latest.ssh;
  await page.locator('.ssh-tab button').click();
  await page.waitForTimeout(1600);
  assert.equal(latest.ssh, count);
  report.explicitCloseStopsRetry = true;
  assert.deepEqual(errors, []);
  console.log(JSON.stringify(report));
  await writeFile(
    `${root}/manual-test/native-reconnect-report.json`,
    JSON.stringify(report, null, 2),
  );
} catch (error) {
  console.error(
    JSON.stringify({
      error: error.message,
      status: await page.textContent('#status'),
      message: await page.textContent('#message'),
      errors,
    }),
  );
  throw error;
} finally {
  await browser.close();
}
