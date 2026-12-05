import { productID } from './product-id.mjs';
// 真实SSH/SFTP：加密私钥、独立命令输出、多分片文件往返及清理。
import { readFileSync } from 'node:fs';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { chromium } from 'playwright';

const config = JSON.parse(readFileSync(0, 'utf8'));
const report = { passed: false, phase: 'startup', errors: [] };
let browser;
try {
  browser = await chromium.launch({
    channel: 'chromium',
    headless: true,
    args: [`--ignore-certificate-errors-spki-list=${config.spki}`],
  });
  const page = await browser.newPage({ acceptDownloads: true });
  page.setDefaultTimeout(25000);
  page.on('pageerror', (error) => report.errors.push(error.name));
  report.phase = 'local_access';
  await page.goto(config.origin + `/${productID}/webclient/ssh/`);
  await page.locator('#credential').fill(config.access_password);
  await page.locator('#login-form button[type=submit]').click();
  await page.locator('#hosts .host-connect').first().click();
  report.phase = 'encrypted_key';
  await page.locator('#ssh-challenge[open]').waitFor();
  if (!(await page.locator('#credential-fields').isVisible())) {
    report.challenge_title = await page.locator('#challenge-title').textContent();
    const description = await page.locator('#challenge-description').textContent();
    if (!config.expected_host_key || description.split('\n')[1] !== config.expected_host_key)
      throw new Error('host_key_mismatch');
    report.host_key_verified = true;
    await page.locator('#challenge-submit').click();
    await page.waitForFunction(
      () =>
        document.querySelector('#ssh-challenge').open &&
        !document.querySelector('#credential-fields').hidden,
    );
  }
  await page.locator('#auth-method').selectOption('private_key');
  await page.locator('#private-key').fill(config.private_key);
  await page.locator('#key-passphrase').fill(config.passphrase);
  await page.locator('#challenge-submit').click();
  await page.waitForFunction(
    () => document.querySelector('#status').dataset.state === 'active',
    null,
    { timeout: 45000 },
  );
  report.encrypted_key_authenticated = true;
  report.phase = 'terminal_output';
  const marker = `${productID}-ssh-` + randomUUID().replaceAll('-', '');
  const encoded = [...Buffer.from(marker + '\n')]
    .map((value) => '\\x' + value.toString(16).padStart(2, '0'))
    .join('');
  await page.locator('.terminal-pane:not([hidden]) .xterm-helper-textarea').focus();
  const command =
    config.platform === 'windows'
      ? 'powershell -NoProfile -Command "Write-Output ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(\'' +
        Buffer.from(marker).toString('base64') +
        '\')))"'
      : "printf '" + encoded + "'";
  await page.keyboard.type(command);
  await page.keyboard.press('Enter');
  await page.waitForFunction(
    (value) => document.querySelector('#terminals').textContent.includes(value),
    marker,
  );
  report.terminal_command_verified = true;
  report.phase = 'sftp_upload';
  await page.locator('#files-toggle').click();
  await page.waitForFunction(
    () =>
      document.querySelector('#file-error').textContent === '' &&
      document.querySelector('#remote-files').children.length > 0,
  );
  const name = `${productID}-lab-` + randomUUID() + '.bin';
  const payload = randomBytes(2 * 1024 * 1024 + 73);
  const expected = createHash('sha256').update(payload).digest('hex');
  await page
    .locator('#file-upload')
    .setInputFiles({ name, mimeType: 'application/octet-stream', buffer: payload });
  const entry = page
    .locator('#remote-files li')
    .filter({ has: page.getByRole('button', { name, exact: true }) });
  await entry.waitFor({ timeout: 45000 });
  report.phase = 'sftp_download';
  const downloaded = page.waitForEvent('download');
  await entry.locator('.entry-name').click();
  const download = await downloaded;
  const stream = await download.createReadStream();
  const hash = createHash('sha256');
  let length = 0;
  for await (const chunk of stream) {
    hash.update(chunk);
    length += chunk.length;
  }
  if (hash.digest('hex') !== expected || length !== payload.length)
    throw new Error('file_integrity_failed');
  report.sftp_roundtrip_bytes = length;
  report.sftp_sha256 = expected;
  report.phase = 'file_cleanup';
  await entry.getByRole('button', { name: '删除', exact: true }).click();
  await page.locator('#file-action-form button[type=submit]').click();
  await entry.waitFor({ state: 'detached' });
  report.test_file_removed = true;
  if (config.screenshot) await page.screenshot({ path: config.screenshot });
  report.phase = 'complete';
  report.passed = report.errors.length === 0;
} catch (error) {
  report.error = error.name;
} finally {
  await browser?.close();
}
console.log(JSON.stringify(report));
if (!report.passed) process.exitCode = 1;
