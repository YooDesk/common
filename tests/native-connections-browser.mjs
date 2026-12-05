// Ubuntu实际页面：本机首项、其他主机连接、浅色、标题和配置CRUD/重启保留。
import { productID, productName } from './product-id.mjs';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash, X509Certificate } from 'node:crypto';
import { chromium } from 'playwright';
const root = process.argv[2],
  phase = process.argv[3] || 'create';
const cfg = JSON.parse(await readFile(`${root}/manual-test/config.json`, 'utf8'));
const cert = new X509Certificate(await readFile(`${root}/manual-test/server.crt`));
const pin = createHash('sha256')
  .update(cert.publicKey.export({ type: 'spki', format: 'der' }))
  .digest('base64');
const browser = await chromium.launch({
  headless: true,
  args: [`--ignore-certificate-errors-spki-list=${pin}`],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } }),
  errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (msg) => {
  if (msg.text().includes('Content Security Policy')) errors.push(msg.text());
});
let csrf;
async function api(cap, path, method = 'GET', body = null) {
  return page.evaluate(
    async ({ cap, path, method, body, csrf }) => {
      const r = await fetch(`/${document.documentElement.dataset.productId}/webclient/${cap}/api/v2/${path}`, {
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
      if (!r.ok) throw Error(v.error.message);
      return v.data;
    },
    { cap, path, method, body, csrf },
  );
}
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
  csrf = await page.evaluate(async () => {
    const r = await fetch(`/${document.documentElement.dataset.productId}/webclient/access/v2/session/`);
    return (await r.json()).data.csrf_token;
  });
  assert.equal(await page.title(), `${productName}-${cap.toUpperCase()}`);
}
async function reveal() {
  await page.locator('#toolbar-reveal').hover();
  await page.locator('#toolbar').hover();
}
const names = { vnc: '浏览器新建VNC测试', ssh: '浏览器新建SSH测试' };
const report = { phase };
try {
  await visit('vnc');
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'active');
  const vnc = await api('vnc', 'connection-targets/');
  assert.equal(vnc.items[0].target_id, 'local-vnc');
  assert.equal(vnc.items[0].host, '127.0.0.1');
  assert.equal(vnc.can_manage, true);
  if (phase === 'create') {
    await reveal();
    await page.click('#connection-new');
    await page.fill('#connection-label', names.vnc);
    await page.fill('#connection-host', 'localhost');
    await page.fill('#connection-port', '5900');
    await page.click('#connection-save');
    await page.waitForSelector('#connection-dialog:not([open])', { state: 'attached' });
    await page.waitForFunction(
      () =>
        document.querySelector('#status').dataset.state === 'active' &&
        document.querySelector('#target').selectedOptions[0].textContent === '浏览器新建VNC测试',
    );
    assert.equal(await page.title(), `${productName}-VNC`);
    report.vncOtherHost = true;
    await reveal();
    await page
      .locator('#hosts li')
      .filter({ has: page.locator('button[aria-current=true]') })
      .locator('.host-edit')
      .click();
    await page.fill('#connection-label', names.vnc + '-改名');
    await page.click('#connection-save');
    await page.waitForSelector('#connection-dialog:not([open])', { state: 'attached' });
    await page.waitForFunction(
      () =>
        document.querySelector('#target').selectedOptions[0].textContent ===
        '浏览器新建VNC测试-改名',
    );
  } else assert.ok(vnc.items.some((t) => t.label === names.vnc + '-改名'));
  await visit('ssh');
  await page.locator('#hosts li').first().waitFor();
  const ssh = await api('ssh', 'connection-targets/');
  assert.equal(ssh.items[0].target_id, 'local-ssh');
  assert.equal(ssh.items[0].host, '127.0.0.1');
  const colors = await page.evaluate(() => ({
    body: getComputedStyle(document.body).backgroundColor,
    sidebar: getComputedStyle(document.querySelector('#hosts-sidebar')).backgroundColor,
  }));
  assert.equal(colors.body, 'rgb(255, 255, 255)');
  assert.equal(colors.sidebar, 'rgb(248, 250, 255)');
  report.lightTheme = colors;
  if (phase === 'create') {
    await page.click('#new-tab');
    await page.fill('#connection-label', names.ssh);
    await page.fill('#connection-host', '192.168.2.243');
    await page.fill('#connection-port', '22');
    await page.fill('#connection-username', 'coder');
    await page.fill('#connection-root', '/home/coder');
    await page.fill(
      '#connection-fingerprint',
      (await readFile(`${root}/manual-test/native-ui-fixes/host-key.txt`, 'utf8')).trim(),
    );
    await page.selectOption('#connection-jump', 'local-ssh');
    await page.click('#connection-add-jump');
    await page.click('#connection-save');
    for (let hop = 0; hop < 2; hop++) {
      await page.waitForSelector('#ssh-challenge[open]');
      await page.selectOption('#auth-method', 'private_key');
      await page.fill(
        '#private-key',
        await readFile(`${root}/manual-test/native-ui-fixes/id_ed25519`, 'utf8'),
      );
      await page.click('#challenge-submit');
      await page.waitForSelector('#ssh-challenge:not([open])', { state: 'attached' });
    }
    await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'active');
    await page.locator('.terminal-pane:not([hidden]) .xterm-helper-textarea').focus();
    await page.keyboard.type("printf '\\x4e\\x45\\x57_HOST_OK\\n'");
    await page.keyboard.press('Enter');
    await page.waitForFunction(() =>
      document.querySelector('#terminals').textContent.includes('NEW_HOST_OK'),
    );
    report.sshOtherHost = true;
    report.managedJumpChain = true;
    await page.click('#files-toggle');
    await page.waitForFunction(
      () =>
        document.querySelector('#file-error').textContent === '' &&
        document.querySelector('#remote-files').children.length > 0,
    );
    assert.equal(
      await page.locator('#sftp-dock').evaluate((e) => getComputedStyle(e).backgroundColor),
      'rgb(248, 250, 255)',
    );
    report.sftpSameConnection = true;
    await page.screenshot({ path: `${root}/artifacts/ssh-light-connections.png` });
  } else {
    assert.ok(ssh.items.some((t) => t.label === names.ssh));
    report.persistedAfterRestart = true;
    await page
      .locator('#hosts')
      .getByRole('button', { name: `编辑 ${names.ssh}`, exact: true })
      .click();
    page.once('dialog', (dialog) => dialog.accept());
    await page.click('#connection-delete');
    await page.waitForSelector('#connection-dialog:not([open])', { state: 'attached' });
    assert.equal(
      (await api('ssh', 'connection-targets/')).items.some((t) => t.label === names.ssh),
      false,
    );
    const list = await api('vnc', 'connection-targets/');
    const target = list.items.find((t) => t.label === names.vnc + '-改名');
    await api('vnc', `connection-targets/${target.target_id}/`, 'DELETE', {
      expected_revision: target.revision,
    });
    const local = ssh.items[0];
    await page
      .locator('#hosts')
      .getByRole('button', { name: `编辑 ${local.label}`, exact: true })
      .click();
    assert.equal(await page.locator('#connection-host').getAttribute('readonly'), '');
    assert.equal(await page.locator('#connection-delete').isVisible(), false);
    await page.click('#connection-cancel');
    report.deleteAndLocalProtection = true;
  }
  assert.deepEqual(errors, []);
  report.errors = errors;
  await writeFile(
    `${root}/artifacts/native-connections-${phase}.json`,
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report));
} catch (error) {
  await page.screenshot({ path: `${root}/artifacts/native-connections-failure.png` });
  console.error(
    'UI:',
    await page
      .locator('#connection-error')
      .textContent()
      .catch(() => ''),
  );
  throw error;
} finally {
  await browser.close();
}
