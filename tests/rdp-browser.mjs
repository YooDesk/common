// Ubuntu WebService → Windows：凭据仅从私有临时夹具读取，不进入报告。
import { productID, productName } from './product-id.mjs';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash, X509Certificate } from 'node:crypto';
import { chromium } from 'playwright';
const root = process.argv[2];
const expected = process.argv[3];
assert.match(expected, /^[a-f0-9]{64}$/);
const cfg = JSON.parse(await readFile(`${root}/manual-test/config.json`, 'utf8'));
const credentials = JSON.parse(
  (await readFile(`${root}/manual-test/rdp-credentials.json`, 'utf8')).replace(/^\uFEFF/, ''),
);
const cert = new X509Certificate(await readFile(`${root}/manual-test/server.crt`));
const pin = createHash('sha256')
  .update(cert.publicKey.export({ type: 'spki', format: 'der' }))
  .digest('base64');
const browser = await chromium.launch({
  headless: true,
  args: [`--ignore-certificate-errors-spki-list=${pin}`],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page
  .context()
  .grantPermissions(['clipboard-read', 'clipboard-write'], { origin: cfg.public_origin });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text());
  if (m.type() === 'warning') console.error(m.text());
});
let csrf, target, latestSession;
page.on('response', async (response) => {
  if (
    response.ok() &&
    response.request().method() === 'POST' &&
    response.url().endsWith('/rdp/api/v2/sessions/')
  )
    latestSession = (await response.json()).data.business_session_id;
});
async function api(path, method = 'GET', body = null) {
  return page.evaluate(
    async ({ path, method, body, csrf }) => {
      const r = await fetch(`/${document.documentElement.dataset.productId}/webclient/rdp/api/v2/${path}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrf,
          'X-Request-ID': crypto.randomUUID(),
        },
        ...(body === null ? {} : { body: JSON.stringify(body) }),
      });
      if (r.status === 204) return null;
      const v = await r.json();
      if (!r.ok) throw Error(v.error?.message || `HTTP ${r.status}`);
      return v.data;
    },
    { path, method, body, csrf },
  );
}
async function reveal() {
  await page.locator('#toolbar-reveal').hover();
  await page.locator('#toolbar').hover();
}
async function login(password = credentials.password) {
  if (!(await page.locator('#rdp-credentials').evaluate((el) => el.open))) {
    await reveal();
    await page.click('#connect');
  }
  await page.fill('#rdp-username', credentials.username);
  await page.fill('#rdp-domain', credentials.domain);
  await page.fill('#rdp-password', password);
  await page.click('#rdp-credentials-form button[type=submit]');
}
async function confirm(decision) {
  await page.waitForSelector('#rdp-certificate[open]', { timeout: 45000 });
  assert.ok(
    (await page.textContent('#rdp-certificate-details')).includes(expected),
    'leaf certificate must match Windows certificate store',
  );
  await page.click(`#rdp-certificate-${decision}`);
}
const report = {
  topology: 'Ubuntu browser and WebService → Windows RDP',
  expectedCertificate: expected,
};
try {
  await page.goto(`${cfg.public_origin}/${productID}/webclient/rdp/?viewer=1`);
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
  assert.equal(await page.title(), `${productName}-RDP`);
  assert.equal(await page.locator('#text, #text-panel, #ctrl-alt-del, #reconnect').count(), 0);
  const list = await api('connection-targets/');
  assert.equal(list.items[0].target_id, 'local-rdp');
  target = list.items.find((t) => t.label === 'Windows RDP 验收');
  if (!target)
    target = await api('connection-targets/', 'POST', {
      label: 'Windows RDP 验收',
      host: credentials.host,
      port: credentials.port,
      username: '',
      domain: credentials.domain,
      certificate_sha256: '',
    });
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#target').options.length > 1);
  await page.locator(`#hosts button[data-target-id="${target.target_id}"]`).click();
  await login();
  await confirm('reject');
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'failed', {
    timeout: 45000,
  });
  report.certificateRejected = true;
  await login();
  await confirm('accept');
  await page.waitForFunction(
    () => document.querySelector('#status').dataset.state === 'active',
    null,
    { timeout: 90000 },
  );
  report.connected = true;
  await page.waitForFunction(
    () => {
      const c = document.querySelector('#rdp-screen');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let lit = 0;
      for (let i = 0; i < d.length; i += 400) if (d[i] + d[i + 1] + d[i + 2] > 40) lit++;
      return lit > 200;
    },
    null,
    { timeout: 90000 },
  );
  if (!process.env.RDP_INITIALIZED) {
    await page.waitForTimeout(1500);
    const box = await page.locator('#rdp-screen').boundingBox();
    await page.mouse.click(box.x + box.width * 0.45, box.y + box.height * 0.7);
    await page.waitForTimeout(15000);
    for (let i = 0; i < 3; i++) {
      await page.mouse.click(box.x + box.width * 0.82, box.y + box.height * 0.84);
      await page.waitForTimeout(1800);
    }
    await page.waitForTimeout(4000);
  }
  report.realDesktop = true;
  await page.screenshot({ path: `${root}/manual-test/rdp-desktop.png` });
  async function runCommand(command) {
    await page.locator('#rdp-ime').focus();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Meta+r', { delay: 80 });
    await page.waitForTimeout(750);
    await page.screenshot({ path: `${root}/manual-test/rdp-run-dialog.png` });
    for (const char of command) {
      const symbol = {
        '>': 'Shift+Period',
        '%': 'Shift+Digit5',
        '|': 'Shift+Backslash',
        '\\': 'Backslash',
        ' ': 'Space',
        '/': 'Slash',
        '-': 'Minus',
        '.': 'Period',
        '+': 'Shift+Equal',
        '=': 'Equal',
      }[char];
      await page.keyboard.press(symbol || (/[A-Z]/.test(char) ? `Shift+Key${char}` : char));
      await page.waitForTimeout(20);
    }
    await page.keyboard.press('Enter');
    await page.waitForTimeout(2000);
  }
  await runCommand(`cmd /c echo abcXYZ123>%TEMP%\\${productID}-rdp-input.txt`);
  await page.locator('#rdp-ime').focus();
  await page.keyboard.press('Meta+r', { delay: 80 });
  await page.waitForTimeout(750);
  await page.evaluate(() =>
    navigator.clipboard.writeText(`cmd /c echo clipAbcXYZ>%TEMP%\\${document.documentElement.dataset.productId}-rdp-clipboard.txt`),
  );
  await page.keyboard.press('Control+v', { delay: 80 });
  await page.waitForTimeout(500);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(2000);
  await runCommand('cmd /c echo remoteAbcXYZ|clip');
  await page.waitForFunction(
    async () => (await navigator.clipboard.readText()).includes('remoteAbcXYZ'),
    null,
    { timeout: 15000 },
  );
  report.remoteClipboard = true;
  const uploadName = `${productID}-rdp-${Date.now()}.bin`,
    uploadBytes = Buffer.alloc(131091);
  for (let i = 0; i < uploadBytes.length; i++) uploadBytes[i] = (i * 17) % 256;
  await runCommand('explorer.exe %TEMP%');
  await reveal();
  await page.click('#files-toggle');
  await page.setInputFiles('#rdp-file-upload', {
    name: uploadName,
    mimeType: 'application/octet-stream',
    buffer: uploadBytes,
  });
  await page.click('#rdp-files-close');
  await page.locator('#rdp-ime').focus();
  await page.keyboard.press('Control+v', { delay: 80 });
  await page.waitForFunction(
    (size) =>
      document.querySelector('#rdp-file-status').textContent.endsWith(`${size} / ${size} B`),
    uploadBytes.length,
    { timeout: 60000 },
  );
  await page.waitForTimeout(1500);
  await runCommand(
    `cmd /c powershell -NoProfile -STA -ExecutionPolicy Bypass -File %TEMP%\\${productID}-copy-file.ps1`,
  );
  await reveal();
  await page.click('#files-toggle');
  const remoteFile = page.locator('#rdp-remote-files li').filter({ hasText: uploadName });
  await remoteFile.waitFor({ timeout: 30000 });
  const saved = page.waitForEvent('download');
  await remoteFile.getByRole('button', { name: '下载' }).click();
  const downloaded = await saved;
  const output = `${root}/manual-test/rdp-file-download.bin`;
  await downloaded.saveAs(output);
  assert.deepEqual(await readFile(output), uploadBytes);
  report.fileRoundtrip = {
    name: uploadName,
    bytes: uploadBytes.length,
    sha256: createHash('sha256').update(uploadBytes).digest('hex'),
  };
  await page.click('#rdp-file-cancel');
  await page.click('#rdp-files-close');
  const oldSession = latestSession;
  await api(`sessions/${oldSession}/`, 'DELETE');
  await page.waitForFunction(
    () => document.querySelector('#status').dataset.state === 'active',
    null,
    { timeout: 60000 },
  );
  for (let n = 0; n < 100 && latestSession === oldSession; n++) await page.waitForTimeout(200);
  assert.notEqual(latestSession, oldSession);
  await page.waitForFunction(
    () => document.querySelector('#status').dataset.state === 'active',
    null,
    { timeout: 60000 },
  );
  assert.equal(await page.locator('#rdp-credentials').evaluate((el) => el.open), false);
  report.autoReconnect = true;
  await reveal();
  await page.selectOption('#mode', 'view');
  assert.equal(await page.getAttribute('#status', 'data-state'), 'active');
  await page.selectOption('#mode', 'control');
  await page.selectOption('#resolution', '1920x1080');
  await page.waitForFunction(() => document.querySelector('#rdp-screen').width === 1920, null, {
    timeout: 30000,
  });
  report.resize = true;
  await reveal();
  await page.click('#disconnect');
  await page.waitForFunction(() => document.querySelector('#status').textContent === '已断开');
  report.disconnected = true;
  await login('intentionally-wrong-rdp-password');
  await confirm('accept');
  await page.waitForFunction(
    () => document.querySelector('#status').dataset.state === 'failed',
    null,
    { timeout: 60000 },
  );
  report.wrongPasswordRejected = true;
  await login();
  await confirm('accept');
  await page.waitForFunction(
    () => document.querySelector('#status').dataset.state === 'active',
    null,
    { timeout: 90000 },
  );
  report.reconnect = true;
  await reveal();
  await page.click('#disconnect');
  await api(`connection-targets/${target.target_id}/`, 'DELETE', {
    expected_revision: target.revision,
  });
  report.errors = errors;
  await writeFile(`${root}/manual-test/rdp-report.json`, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} catch (e) {
  console.error(
    JSON.stringify({
      error: e.message,
      status: await page.textContent('#status').catch(() => ''),
      message: await page.textContent('#message').catch(() => ''),
      errors,
    }),
  );
  await page.screenshot({ path: `${root}/manual-test/rdp-failure.png` }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser.close();
}
