// 通过Windows资源管理器点击实际文件并复制；不使用Clipboard.SetFileDropList夹具。
import { productID } from './product-id.mjs';
import assert from 'node:assert/strict';
import { readFile, writeFile, access, rm } from 'node:fs/promises';
import { createHash, X509Certificate } from 'node:crypto';
import { chromium } from 'playwright';
const root = process.argv[2],
  dir = `${root}/manual-test/rdp-real`,
  cfg = JSON.parse(await readFile(`${root}/manual-test/config.json`, 'utf8')),
  credentials = JSON.parse(await readFile(`${dir}/credentials.json`, 'utf8'));
const cert = new X509Certificate(await readFile(`${root}/manual-test/server.crt`)),
  pin = createHash('sha256')
    .update(cert.publicKey.export({ type: 'spki', format: 'der' }))
    .digest('base64');
const browser = await chromium.launch({
  headless: true,
  args: [`--ignore-certificate-errors-spki-list=${pin}`],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
await page
  .context()
  .grantPermissions(['clipboard-read', 'clipboard-write'], { origin: cfg.public_origin });
const errors = [];
const sessionIds = [];
page.on('response', async (response) => {
  if (
    response.ok() &&
    response.request().method() === 'POST' &&
    response.url().endsWith('/rdp/api/v2/sessions/')
  ) {
    try {
      sessionIds.push((await response.json()).data.business_session_id);
    } catch {}
  }
});
page.on('pageerror', (error) => errors.push(error.message));
page.on('console', (message) => {
  if (message.type() === 'warning') console.error(message.text());
});
let target, frame, uploadName, secondTarget;
async function api(path, method = 'GET', body = null) {
  return page.evaluate(
    async ({ path, method, body }) => {
      const csrf = (await (await fetch(`/${document.documentElement.dataset.productId}/webclient/access/v2/session/`)).json()).data
        .csrf_token;
      const r = await fetch(`/${document.documentElement.dataset.productId}/webclient/rdp/api/v2/${path}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrf,
          'X-Request-ID': crypto.randomUUID(),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (r.status === 204) return null;
      const v = await r.json();
      if (!r.ok) throw Error(v.error?.message || `HTTP ${r.status}`);
      return v.data;
    },
    { path, method, body },
  );
}
async function stage(name) {
  console.log(name);
  await writeFile(`${dir}/stage.json`, JSON.stringify({ stage: name, uploadName }));
  await page.screenshot({ path: `${dir}/${name}.png` });
}
async function waitFile(name) {
  for (let n = 0; n < 300; n++) {
    try {
      await access(`${dir}/${name}`);
      return;
    } catch {}
    await page.waitForTimeout(500);
  }
  throw Error(`Missing test fixture ${name}`);
}
async function run(command) {
  await frame.locator('#rdp-ime').focus();
  await page.keyboard.press('Meta+r', { delay: 100 });
  await page.waitForTimeout(700);
  for (const char of command) {
    const key =
      {
        '>': 'Shift+Period',
        '%': 'Shift+Digit5',
        '|': 'Shift+Backslash',
        '\\': 'Backslash',
        ' ': 'Space',
        '/': 'Slash',
        '-': 'Minus',
        '.': 'Period',
        ':': 'Shift+Semicolon',
        ',': 'Comma',
        '=': 'Equal',
        '+': 'Shift+Equal',
      }[char] || (/[A-Z]/.test(char) ? `Shift+Key${char}` : char);
    await page.keyboard.press(key);
    await page.waitForTimeout(15);
  }
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1700);
}
async function screenClick(x, y) {
  const b = await frame.locator('#rdp-screen').boundingBox();
  const size = await frame.locator('#rdp-screen').evaluate((c) => ({ w: c.width, h: c.height }));
  await page.mouse.click(b.x + (x * b.width) / size.w, b.y + (y * b.height) / size.h);
}
try {
  await rm(`${dir}/upload-verified.flag`, { force: true });
  await page.goto(`${cfg.public_origin}/${productID}/webclient/rdp/`);
  await page.fill('#credential', (await readFile(`${root}/manual-test/access.key`, 'utf8')).trim());
  await page.click('#login-form button');
  await page.waitForFunction(() => !document.body.classList.contains('login-required'));
  await page.evaluate(() => navigator.clipboard.writeText(''));
  target = await api('connection-targets/', 'POST', {
    label: 'RDP real file transfer test',
    host: credentials.host,
    port: credentials.port,
    username: credentials.username,
    domain: credentials.domain,
    certificate_sha256: '110e31424b7d213f1c25d58bc2816e9177d3ecd2dbfe33504115ca56bf5b4e20',
  });
  await page.reload();
  await page.locator(`#hosts button[data-target-id="${target.target_id}"]`).click();
  frame = await (await page.locator('.desktop-frame').elementHandle()).contentFrame();
  await frame.locator('#rdp-credentials[open]').waitFor();
  await frame.fill('#rdp-password', credentials.password);
  await frame.click('#rdp-credentials-form button[type=submit]');
  await frame.waitForFunction(
    () => document.querySelector('#status').dataset.state === 'active',
    null,
    { timeout: 60000 },
  );
  await page.waitForTimeout(2000);
  if (!process.env.RDP_INITIALIZED) {
    await screenClick(575, 504);
    await page.waitForTimeout(15000);
    for (let n = 0; n < 3; n++) {
      await screenClick(1050, 605);
      await page.waitForTimeout(1800);
    }
    await page.waitForTimeout(3000);
  }
  await stage('desktop-ready');
  await waitFile('prepared.flag');
  await run(`explorer.exe %USERPROFILE%\\Downloads\\${productID}Transfer\\Outgoing`);
  await frame.locator('#rdp-ime').focus();
  await page.keyboard.press('Meta+ArrowUp', { delay: 100 });
  await page.keyboard.press('Control+Shift+Digit6', { delay: 80 });
  await page.waitForTimeout(1000);
  await stage('source-folder');
  await waitFile('copy-point.json');
  const point = JSON.parse(await readFile(`${dir}/copy-point.json`, 'utf8'));
  await screenClick(point.x, point.y);
  await frame.waitForFunction(
    ({ x, y }) => {
      const data = document
        .querySelector('#rdp-screen')
        .getContext('2d')
        .getImageData(x, y + 4, 1, 1).data;
      return data[2] > data[0] + 8 && data[0] < 245;
    },
    point,
    { timeout: 10000 },
  );
  if (process.env.RDP_COPY_BUTTON) await screenClick(170, 105);
  else await page.keyboard.press('Control+c', { delay: 100 });
  await stage('source-copied');
  await page.click('#files-toggle');
  const row = frame.locator('#rdp-remote-files li').filter({ hasText: 'download-check.bin' });
  await row.waitFor({ timeout: 20000 });
  const event = page.waitForEvent('download');
  await row.getByRole('button', { name: '下载' }).click();
  const download = await event;
  await download.saveAs(`${dir}/download-result.bin`);
  assert.equal(
    createHash('sha256')
      .update(await readFile(`${dir}/download-result.bin`))
      .digest('hex'),
    '276665d3708e6b50067b5ca65fe36b344143cf06a45fdbc693463e44a9de0961',
  );
  await stage('download-complete');
  await frame.click('#rdp-files-close');
  await run(`explorer.exe %USERPROFILE%\\Downloads\\${productID}Transfer\\Incoming`);
  await frame.locator('#rdp-ime').focus();
  await page.keyboard.press('Meta+ArrowUp', { delay: 100 });
  await page.click('#files-toggle');
  const bytes = Buffer.alloc(2097169);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 29) % 256;
  uploadName = `upload-check-${Date.now()}.bin`;
  await frame.setInputFiles('#rdp-file-upload', {
    name: uploadName,
    mimeType: 'application/octet-stream',
    buffer: bytes,
  });
  await frame.locator('#rdp-file-paste:not([disabled])').waitFor({ timeout: 15000 });
  await frame.click('#rdp-file-paste');
  await page.waitForTimeout(6000);
  await stage('upload-requested');
  await waitFile('upload-verified.flag');
  const initialConnections = sessionIds.length;
  await frame.click('#rdp-files-close');
  await page.click('#connection-new');
  await page.fill('#connection-label', 'Second RDP tab');
  await page.fill('#connection-host', credentials.host);
  await page.fill('#connection-port', String(credentials.port));
  await page.fill('#connection-rdp-username', 'other-user');
  const created = page.waitForResponse(
    (response) =>
      response.ok() &&
      response.request().method() === 'POST' &&
      response.url().endsWith('/rdp/api/v2/connection-targets/'),
  );
  await page.click('#connection-save');
  secondTarget = (await (await created).json()).data;
  await page.waitForFunction(() => document.querySelectorAll('.desktop-tab').length === 2);
  const second = await (await page.locator('.desktop-frame').last().elementHandle()).contentFrame();
  await second.locator('#rdp-credentials[open]').waitFor();
  assert.equal(await second.inputValue('#rdp-password'), '');
  await page.locator('.desktop-tab').first().click();
  await frame.waitForFunction(() => document.querySelector('#status').dataset.state === 'active');
  await page.locator('.desktop-tab').last().locator('.tab-close').click();
  assert.equal(await page.locator('.desktop-frame').count(), 1);
  assert.equal(sessionIds.length, initialConnections);
  assert.deepEqual(errors, []);
  const report = {
    realExplorerCopy: true,
    downloadBytes: (await readFile(`${dir}/download-result.bin`)).length,
    uploadBytes: bytes.length,
    uploadName,
    freshEmptyClipboard: true,
    multipleRdpTabs: true,
    switchPreservesRdpSession: true,
    uploadSha256: createHash('sha256').update(bytes).digest('hex'),
    errors,
  };
  await writeFile(`${dir}/report.json`, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} catch (error) {
  console.error(
    JSON.stringify({
      error: error.message,
      errors,
      status: await frame
        ?.locator('#rdp-file-status')
        .textContent()
        .catch(() => null),
    }),
  );
  await page.screenshot({ path: `${dir}/failure.png` });
  throw error;
} finally {
  if (secondTarget)
    await api(`connection-targets/${secondTarget.target_id}/`, 'DELETE', {
      expected_revision: secondTarget.revision,
    }).catch(() => {});
  if (target)
    await api(`connection-targets/${target.target_id}/`, 'DELETE', {
      expected_revision: target.revision,
    }).catch(() => {});
  await browser.close();
}
