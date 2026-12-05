// Ubuntu真实X11剪贴板与VNC双向同步；无需任何剪贴板面板。
import { productID } from './product-id.mjs';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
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
const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
const page = await context.newPage(),
  errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const env = { ...process.env, DISPLAY: ':0', XAUTHORITY: '/run/user/1000/gdm/Xauthority' };
const read = () =>
  execFileSync('xclip', ['-selection', 'clipboard', '-o'], {
    env,
    encoding: 'utf8',
    timeout: 5000,
  });
const write = (text) =>
  execFileSync('xclip', ['-selection', 'clipboard', '-i'], {
    env,
    input: text,
    timeout: 5000,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
const report = {};
async function eventually(check) {
  for (let n = 0; n < 30; n++) {
    if (await check()) return;
    await page.waitForTimeout(300);
  }
  throw Error('Clipboard synchronization timed out');
}
try {
  await page.goto(`${cfg.public_origin}/${productID}/webclient/vnc/?viewer=1`);
  await page.fill('#credential', (await readFile(`${root}/manual-test/access.key`, 'utf8')).trim());
  await page.click('#login-form button');
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'active');
  assert.equal(await page.locator('#text,#text-panel').count(), 0);
  await page.locator('#stage canvas').focus();
  await page.waitForTimeout(1000);
  await page.evaluate(() => navigator.clipboard.writeText('auto-local-VNC-中文-abcXYZ'));
  await eventually(() => read() === 'auto-local-VNC-中文-abcXYZ');
  report.upload = true;
  write('auto-remote-VNC-中文-abcXYZ');
  await eventually(() =>
    page.evaluate(
      async () => (await navigator.clipboard.readText()) === 'auto-remote-VNC-中文-abcXYZ',
    ),
  );
  report.download = true;
  await page.locator('#toolbar-reveal').hover();
  await page.locator('#toolbar').hover();
  await page.selectOption('#mode', 'view');
  await page.locator('#stage canvas').focus();
  await page.evaluate(() => navigator.clipboard.writeText('readonly-local'));
  await page.waitForTimeout(1200);
  assert.equal(read(), 'auto-remote-VNC-中文-abcXYZ');
  write('readonly-remote');
  await page.waitForTimeout(1200);
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'readonly-local');
  report.readonly = true;
  await page.locator('#toolbar-reveal').hover();
  await page.locator('#toolbar').hover();
  await page.selectOption('#mode', 'control');
  await page.locator('#stage canvas').focus();
  await page.evaluate(() => navigator.clipboard.writeText('restored-control'));
  await eventually(() => read() === 'restored-control');
  report.restored = true;
  assert.deepEqual(errors, []);
  report.errors = errors;
  await writeFile(
    `${root}/manual-test/native-clipboard-report.json`,
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report));
} catch (error) {
  console.error(
    JSON.stringify({
      error: error.message,
      status: await page.textContent('#status'),
      message: await page.textContent('#message'),
      focus: await page.evaluate(() => ({
        focused: document.hasFocus(),
        active: document.activeElement?.tagName,
        readonly: document.querySelector('#mode').value,
      })),
      errors,
    }),
  );
  throw error;
} finally {
  await browser.close();
}
