// Ubuntu SSH 主机运行：真实 X11 VNC、SSH PTY 与同连接 SFTP；不操作开发机桌面。
import { productID } from './product-id.mjs';
import assert from 'node:assert/strict';
import { readFile, writeFile, readdir, symlink, rm } from 'node:fs/promises';
import { createHash, X509Certificate } from 'node:crypto';
import { chromium } from 'playwright';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
const root = process.argv[2];
const config = JSON.parse(await readFile(`${root}/manual-test/config.json`, 'utf8'));
const key = (await readFile(`${root}/manual-test/access.key`, 'utf8')).trim();
const sshKey = await readFile(`${root}/manual-test/protocol/id_ed25519`, 'utf8');
const encryptedKey = await readFile(`${root}/manual-test/protocol/id_encrypted`, 'utf8');
const certificate = new X509Certificate(await readFile(`${root}/manual-test/server.crt`));
const pin = createHash('sha256')
  .update(certificate.publicKey.export({ type: 'spki', format: 'der' }))
  .digest('base64');
const browser = await chromium.launch({
  headless: true,
  args: [`--ignore-certificate-errors-spki-list=${pin}`],
});
const errors = [],
  report = {};
const directory = `${productID}-protocol-browser-${Date.now()}`;
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  permissions: ['clipboard-read', 'clipboard-write'],
});
const page = await context.newPage();
const schema = JSON.parse(await readFile(`${root}/protocol/business-v2.schema.json`, 'utf8'));
const ajv = new Ajv({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(schema);
const validators = Object.fromEntries(
  [
    'SessionResponse',
    'CredentialResponse',
    'StreamTicketResponse',
    'TransferResponse',
    'DirectoryListResponse',
  ].map((name) => [name, ajv.compile({ $ref: `urn:raccess:business:v2#/$defs/${name}` })]),
);
const contractErrors = [];
page.on('response', async (response) => {
  if (!response.ok() || !response.url().includes('/api/v2/')) return;
  const path = new URL(response.url()).pathname;
  let kind = null;
  if (/\/sessions\/(?:[a-f0-9-]+\/)?$/.test(path)) kind = 'SessionResponse';
  if (path.endsWith('/credentials/')) kind = 'CredentialResponse';
  if (path.endsWith('/stream-tickets/')) kind = 'StreamTicketResponse';
  if (/\/transfers\/(?:[a-f0-9-]+\/(?:complete\/)?)?$/.test(path)) kind = 'TransferResponse';
  if (path.endsWith('/entries/') && response.request().method() === 'GET')
    kind = 'DirectoryListResponse';
  if (kind && response.status() !== 204) {
    try {
      const value = await response.json();
      if (!validators[kind](value)) contractErrors.push({ kind, errors: validators[kind].errors });
    } catch (error) {
      contractErrors.push({ kind, message: error.message });
    }
  }
});
let latestSSH = null,
  latestVNC = null;
let lastResize = null;
page.on('websocket', (socket) =>
  socket.on('framesent', ({ payload }) => {
    if (typeof payload === 'string' && payload.startsWith('{')) {
      try {
        const v = JSON.parse(payload);
        if (v.type === 'terminal.resize') lastResize = { rows: v.rows, cols: v.cols };
      } catch (error) {
        errors.push(error.message);
      }
    }
  }),
);
page.on('response', async (response) => {
  if (
    response.request().method() === 'POST' &&
    response.url().endsWith('/ssh/api/v2/sessions/') &&
    response.ok()
  )
    latestSSH = (await response.json()).data;
});
page.on('response', async (response) => {
  if (
    response.ok() &&
    response.request().method() === 'POST' &&
    response.url().endsWith('/vnc/api/v2/sessions/')
  )
    latestVNC = (await response.json()).data;
});
page.on('pageerror', (error) => errors.push(error.message));
page.on('console', (msg) => {
  if (msg.text().includes('Content Security Policy')) errors.push(msg.text());
  if (msg.type() === 'error') console.log('browser:', msg.text());
});
async function login(cap) {
  await page.goto(
    `${config.public_origin}/${productID}/webclient/${cap}/${cap === 'ssh' ? '' : '?viewer=1'}`,
  );
  if (await page.locator('#credential').isVisible()) {
    await page.fill('#credential', key);
    await page.click('#login-form button');
  }
  await page.waitForFunction(() => !document.body.classList.contains('login-required'));
}
async function reveal() {
  await page.locator('#toolbar-reveal').hover();
  await page.locator('#toolbar').hover();
}
async function authenticate() {
  await page.waitForSelector('#ssh-challenge[open]');
  if (await page.locator('#credential-fields').isVisible()) {
    await page.selectOption('#auth-method', 'private_key');
    await page.fill('#private-key', sshKey);
  }
  await page.click('#challenge-submit');
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'active', {
    timeout: 20000,
  });
}
async function api(path, method = 'GET', body = null, extraHeaders = {}) {
  return page.evaluate(
    async ({ path, method, body, extraHeaders }) => {
      const access = await (await fetch(`/${document.documentElement.dataset.productId}/webclient/access/v2/session/`)).json();
      const response = await fetch(path, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': access.data.csrf_token,
          'X-Request-ID': crypto.randomUUID(),
          ...extraHeaders,
        },
        ...(body === null ? {} : { body: JSON.stringify(body) }),
      });
      return {
        status: response.status,
        body: response.status === 204 ? null : await response.json(),
      };
    },
    { path, method, body, extraHeaders },
  );
}
async function forceReconnect(cap) {
  const old = cap === 'vnc' ? latestVNC : latestSSH;
  await api(`/${productID}/webclient/${cap}/api/v2/sessions/${old.business_session_id}/`, 'DELETE');
  for (let n = 0; n < 200; n++) {
    const current = cap === 'vnc' ? latestVNC : latestSSH;
    if (current.business_session_id !== old.business_session_id) break;
    await page.waitForTimeout(100);
  }
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'active');
}
async function chooseVnc(id) {
  await page.locator(`#hosts button[data-target-id="${id}"]`).click();
}
async function waitVncFrame() {
  await page.waitForFunction(() => {
    const canvas = document.querySelector('#stage canvas');
    if (!canvas || canvas.width < 500) return false;
    const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    const colors = new Set();
    for (let i = 0; i < data.length; i += 4000)
      colors.add(`${data[i]},${data[i + 1]},${data[i + 2]}`);
    return colors.size > 4;
  });
}
try {
  await login('vnc');
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'active', {
    timeout: 20000,
  });
  await waitVncFrame();
  report.vncCanvas = await page.locator('#stage canvas').evaluate((canvas) => {
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    const colors = new Set();
    for (let i = 0; i < pixels.length; i += 4000)
      colors.add(`${pixels[i]},${pixels[i + 1]},${pixels[i + 2]}`);
    return { width: canvas.width, height: canvas.height, colors: colors.size };
  });
  console.log('VNC frame:', JSON.stringify(report.vncCanvas));
  assert.ok(report.vncCanvas.width > 500 && report.vncCanvas.colors > 4);
  await reveal();
  await page.click('#toolbar-pin');
  const before = await page.locator('#toolbar').boundingBox();
  const handle = await page.locator('#toolbar-drag').boundingBox();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + 60, handle.y + 40);
  await page.mouse.up();
  const after = await page.locator('#toolbar').boundingBox();
  assert.ok(Math.abs(after.x - before.x) > 30);
  await page.selectOption('#mode', 'view');
  await page.selectOption('#mode', 'control');
  assert.equal(await page.locator('#status').textContent(), '已连接');
  report.vncModeWithoutReconnect = true;
  await page.click('#settings');
  await page.selectOption('#scaling', 'native');
  await page.selectOption('#scaling', 'fit');
  await page.locator('#quality').fill('8');
  await page.locator('#compression').fill('4');
  await page.click('#settings-close');
  const downloadEvent = page.waitForEvent('download');
  await page.click('#screenshot');
  const download = await downloadEvent;
  assert.ok(download.suggestedFilename().endsWith('.png'));
  report.screenshot = true;
  await page.screenshot({ path: `${root}/artifacts/vnc-viewer.png` });
  await forceReconnect('vnc');
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'active');
  report.vncReconnect = true;
  await reveal();
  await chooseVnc('vnc-layout-fixture');
  await page.waitForFunction(() => document.querySelectorAll('#vnc-display option').length === 3);
  await page.waitForFunction(() => document.querySelector('#stage canvas')?.width === 640);
  await reveal();
  await page.selectOption('#vnc-display', '202');
  await page.waitForFunction(() => document.querySelector('#stage canvas')?.width === 320);
  const blue = await page
    .locator('#stage canvas')
    .evaluate((c) => [...c.getContext('2d').getImageData(160, 120, 1, 1).data]);
  assert.deepEqual(blue, [0, 0, 255, 255]);
  const canvasBounds = await page.locator('#stage canvas').boundingBox();
  await page
    .locator('#stage canvas')
    .click({ position: { x: canvasBounds.width / 2, y: canvasBounds.height / 2 } });
  await page.waitForTimeout(100);
  const pointer = JSON.parse(await readFile(`${root}/artifacts/vnc-layout-input.json`, 'utf8'));
  assert.ok(Math.abs(pointer.x - 480) <= 1);
  assert.ok(Math.abs(pointer.y - 120) <= 1);
  report.vncMultiDisplay = { screens: 2, crop: '320x240', pointerX: pointer.x, fixture: true };
  await reveal();
  await page.selectOption('#vnc-display', 'all');
  await page.waitForFunction(() => document.querySelector('#stage canvas')?.width === 640);
  await reveal();
  await page.selectOption('#vnc-display', '202');
  await page.click('#settings');
  await page.selectOption('#special-key', 'F1');
  await page.click('#send-key');
  await page.click('#settings-close');
  await page.waitForFunction(
    () =>
      document.querySelector('#vnc-display').hidden &&
      document.querySelector('#stage canvas')?.width === 320,
  );
  report.vncDisplayRemoval = true;
  await reveal();
  await chooseVnc('vnc-auth-fixture');
  await page.waitForSelector('#vnc-auth[open]');
  await page.fill('#vnc-password', 'wrong-test-password');
  await page.click('#vnc-auth-form button[type=submit]');
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'failed');
  await reveal();
  await chooseVnc('vnc-auth-fixture');
  await page.waitForSelector('#vnc-auth[open]');
  await page.fill('#vnc-password', 'protocol-vnc-test');
  await page.click('#vnc-auth-form button[type=submit]');
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'active');
  report.vncPasswordFailureAndRecovery = true;
  await reveal();
  await page.click('#logout');
  await page.waitForSelector('#login');

  await login('ssh');
  await page
    .locator('#hosts')
    .getByRole('button', { name: /^Ubuntu SSH/ })
    .click();
  await authenticate();
  await page.locator('.terminal-pane:not([hidden]) .xterm-helper-textarea').focus();
  await page.keyboard.type("printf '\\x52\\x45\\x4d\\x4f\\x54\\x45_SSH_OK\\n'");
  await page.keyboard.press('Enter');
  await page.waitForFunction(() =>
    document.querySelector('#terminals').textContent.includes('REMOTE_SSH_OK'),
  );
  report.sshTerminal = true;
  await page.keyboard.insertText("printf '中文终端测试\\n'");
  await page.keyboard.press('Enter');
  await page.waitForFunction(
    () => document.querySelector('#terminals').textContent.split('中文终端测试').length >= 3,
  );
  await page.keyboard.type('sleep 30');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  await page.keyboard.press('Control+c');
  await page.keyboard.type("printf '\\x43\\x54\\x52\\x4c_C_OK\\n'");
  await page.keyboard.press('Enter');
  await page.waitForFunction(
    () => document.querySelector('#terminals').textContent.includes('CTRL_C_OK'),
    null,
    { timeout: 5000 },
  );
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.waitForTimeout(200);
  await page.keyboard.type("printf '\\x52\\x45\\x53\\x49\\x5a\\x45:'; stty size");
  await page.keyboard.press('Enter');
  await page.waitForFunction(() =>
    /RESIZE:\d+ \d+/.test(document.querySelector('#terminals').textContent),
  );
  const remoteSize = await page.locator('#terminals').textContent();
  const size = remoteSize.match(/RESIZE:(\d+) (\d+)/);
  assert.deepEqual({ rows: Number(size[1]), cols: Number(size[2]) }, lastResize);
  report.utf8CtrlCAndResize = true;
  await page.click('#files-toggle');
  await page.waitForFunction(
    () =>
      document.querySelector('#file-error').textContent === '' &&
      document.querySelector('#remote-files').children.length > 0,
  );
  report.sftpList = true;
  await page.click('#file-mkdir');
  await page.fill('#file-action-name', directory);
  await page.click('#file-action-form button[type=submit]');
  await page.getByRole('button', { name: `▸ ${directory}`, exact: true }).click();
  const content = Buffer.from('普通浏览器 SFTP\n' + 'file data '.repeat(300000));
  await page.setInputFiles('#file-upload', {
    name: '中文-upload.bin',
    mimeType: 'application/octet-stream',
    buffer: content,
  });
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('#transfers small')].some((e) => e.textContent === '已完成'),
    { timeout: 30000 },
  );
  const actual = await readFile(`/home/coder/${directory}/中文-upload.bin`);
  assert.equal(
    createHash('sha256').update(actual).digest('hex'),
    createHash('sha256').update(content).digest('hex'),
  );
  report.uploadSha256 = createHash('sha256').update(actual).digest('hex');
  const save = page.waitForEvent('download');
  await page.getByRole('button', { name: '中文-upload.bin', exact: true }).click();
  const saved = await save;
  await saved.saveAs(`${root}/artifacts/protocol-downloaded.bin`);
  const downloaded = await readFile(`${root}/artifacts/protocol-downloaded.bin`);
  assert.deepEqual(downloaded, content);
  report.downloadIntegrity = true;
  const row = page.locator('#remote-files li').filter({ hasText: '中文-upload.bin' });
  await row.getByRole('button', { name: '改名' }).click();
  await page.fill('#file-action-name', 'renamed.bin');
  await page.click('#file-action-form button[type=submit]');
  await page.getByRole('button', { name: 'renamed.bin', exact: true }).waitFor();
  report.rename = true;
  const sftpBase = `/${productID}/webclient/ssh/api/v2/sessions/${latestSSH.business_session_id}/`;
  await symlink('/etc', `/home/coder/${directory}/outside`);
  assert.equal(
    (await api(`${sftpBase}entries/?path=${encodeURIComponent(`${directory}/outside`)}`)).status,
    403,
  );
  assert.equal((await api(`${sftpBase}entries/?path=../etc`)).status, 400);
  report.pathAndSymlinkBoundary = true;
  const duplicate = await api(`${sftpBase}transfers/`, 'POST', {
    direction: 'upload',
    path: `${directory}/renamed.bin`,
    size: '0',
    conflict: 'fail',
  });
  assert.equal(duplicate.status, 409);
  report.noOverwrite = true;
  const cancelResponse = page.waitForResponse(
    (r) => r.url().endsWith('/transfers/') && r.request().method() === 'POST',
  );
  await page.setInputFiles('#file-upload', {
    name: 'cancel.bin',
    mimeType: 'application/octet-stream',
    buffer: Buffer.alloc(16 * 1024 * 1024, 42),
  });
  await cancelResponse;
  await page
    .locator('#transfers li')
    .last()
    .getByRole('button', { name: '取消', exact: true })
    .click();
  await page.waitForFunction(() =>
    [...document.querySelectorAll('#transfers small')].some((e) => e.textContent === '已取消'),
  );
  assert.equal(
    (await readdir(`/home/coder/${directory}`)).some(
      (name) => name.startsWith('.remote-upload-') || name === 'cancel.bin',
    ),
    false,
  );
  report.uploadCancellation = true;
  await page.screenshot({ path: `${root}/artifacts/ssh-sftp-viewer.png` });
  await page
    .locator('#hosts')
    .getByRole('button', { name: /^Ubuntu SSH/ })
    .click();
  await authenticate();
  assert.equal(await page.locator('.ssh-tab').count(), 2);
  report.independentTabs = true;
  await page.locator('.ssh-tab').last().locator('button').click();
  await page.waitForFunction(() => document.querySelectorAll('.ssh-tab').length === 1);
  assert.equal(await page.locator('#status').textContent(), '已连接');
  await forceReconnect('ssh');
  report.sshReconnect = true;
  await page
    .locator('#hosts')
    .getByRole('button', { name: /^Ubuntu through two jumps/ })
    .click();
  for (let hop = 0; hop < 3; hop++) {
    await page.waitForSelector('#ssh-challenge[open]');
    await page.selectOption('#auth-method', 'private_key');
    await page.fill('#private-key', encryptedKey);
    await page.fill('#key-passphrase', 'protocol-test-passphrase');
    await page.click('#challenge-submit');
    await page.waitForSelector('#ssh-challenge:not([open])', { state: 'attached' });
  }
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'active');
  report.encryptedKeyAndTwoJumps = true;
  await page
    .locator('#hosts')
    .getByRole('button', { name: /^Interactive auth fixture/ })
    .click();
  await page.waitForSelector('#ssh-challenge[open]');
  assert.equal(await page.locator('#challenge-title').textContent(), '核对 SSH 主机指纹');
  await page.click('#challenge-submit');
  await page.waitForSelector('#ssh-challenge:not([open])', { state: 'attached' });
  await page.waitForSelector('#ssh-challenge[open]');
  await page.selectOption('#auth-method', 'keyboard_interactive');
  await page.click('#challenge-submit');
  await page.waitForSelector('#ssh-challenge:not([open])', { state: 'attached' });
  for (let round = 1; round <= 2; round++) {
    await page.waitForSelector('#ssh-challenge[open]');
    assert.equal(
      await page.locator('#interactive-fields input').getAttribute('type'),
      round === 1 ? 'password' : 'text',
    );
    await page.locator('#interactive-fields input').fill(round === 1 ? 'round-one' : 'round-two');
    await page.click('#challenge-submit');
    await page.waitForSelector('#ssh-challenge:not([open])', { state: 'attached' });
  }
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'active');
  report.multiRoundInteractiveAndHostKey = true;
  await page
    .locator('#hosts')
    .getByRole('button', { name: /^Two factor fixture/ })
    .click();
  await page.waitForSelector('#ssh-challenge[open]');
  await page.selectOption('#auth-method', 'password');
  await page.fill('#ssh-password', 'protocol-password');
  await page.click('#challenge-submit');
  await page.waitForSelector('#ssh-challenge:not([open])', { state: 'attached' });
  for (const value of ['round-one', 'round-two']) {
    await page.waitForSelector('#ssh-challenge[open]');
    await page.locator('#interactive-fields input').fill(value);
    await page.click('#challenge-submit');
    await page.waitForSelector('#ssh-challenge:not([open])', { state: 'attached' });
  }
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'active');
  report.passwordPlusSecondFactor = true;
  await page
    .locator('#hosts')
    .getByRole('button', { name: /^Password auth fixture/ })
    .click();
  await page.waitForSelector('#ssh-challenge[open]');
  await page.selectOption('#auth-method', 'password');
  await page.fill('#ssh-password', 'incorrect-test-password');
  await page.click('#challenge-submit');
  await page.waitForSelector('#ssh-challenge[open]');
  await page.fill('#ssh-password', 'protocol-password');
  await page.click('#challenge-submit');
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'active');
  report.sshPasswordFailureRecovery = true;
  await page
    .locator('#hosts')
    .getByRole('button', { name: /^Password auth fixture/ })
    .click();
  await page.waitForSelector('#ssh-challenge[open]');
  await page.click('#challenge-cancel');
  await page.waitForFunction(() => document.querySelector('#status').textContent === '已取消');
  report.sshAuthenticationCancel = true;
  await page.click('#logout');
  await page.waitForSelector('#login');
  assert.deepEqual(errors, []);
  assert.deepEqual(contractErrors, []);
  report.contracts = true;
  report.pageErrors = errors;
  await writeFile(
    `${root}/artifacts/remote-protocol-browser.json`,
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report));
  await rm(`/home/coder/${directory}`, { recursive: true });
} catch (error) {
  await page.screenshot({ path: `${root}/artifacts/remote-protocol-failure.png` }).catch(() => {});
  console.error(
    'failure URL:',
    page.url(),
    'status:',
    await page
      .locator('#status')
      .textContent()
      .catch(() => 'none'),
    'message:',
    await page
      .locator('#message')
      .textContent()
      .catch(() => 'none'),
  );
  throw error;
} finally {
  await rm(`/home/coder/${directory}`, { recursive: true, force: true });
  await browser.close();
}
