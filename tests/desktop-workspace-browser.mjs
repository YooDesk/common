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
  sessions = [];
page.on('pageerror', (error) => errors.push(error.message));
page.on('response', async (response) => {
  if (
    response.ok() &&
    response.request().method() === 'POST' &&
    /\/vnc\/api\/v2\/sessions\/$/.test(response.url())
  )
    try {
      sessions.push((await response.json()).data);
    } catch {
      /* 关闭标签会取消其未完成的响应读取。 */
    }
});
let target;
async function visit(cap) {
  await page.goto(`${cfg.public_origin}/${productID}/webclient/${cap}/`);
  if (await page.locator('#credential').isVisible()) {
    await page.fill(
      '#credential',
      (await readFile(`${root}/manual-test/access.key`, 'utf8')).trim(),
    );
    await page.click('#login-form button');
  }
  await page.waitForFunction(() => !document.body.classList.contains('login-required'));
}
async function api(path, method = 'GET', body = null) {
  return page.evaluate(
    async ({ prefix, path, method, body }) => {
      const csrf = (await (await fetch(`${prefix}access/v2/session/`)).json()).data
        .csrf_token;
      const r = await fetch(`${prefix}vnc/api/v2/${path}`, {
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
    { prefix: `/${productID}/webclient/`, path, method, body },
  );
}
async function activeFrame() {
  return (await page.locator('.desktop-frame:not([hidden])').elementHandle()).contentFrame();
}
const report = {};
try {
  await visit('vnc');
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'active');
  target = await api('connection-targets/', 'POST', {
    label: 'UI test · long host name · 连接名称很长的测试主机',
    host: '127.0.0.1',
    port: 5900,
  });
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'active');
  await page.locator(`#hosts button[data-target-id="${target.target_id}"]`).click();
  await page.waitForFunction(
    () =>
      document.querySelectorAll('.desktop-tab').length === 2 &&
      document.querySelector('#status').dataset.state === 'active',
  );
  assert.equal(await page.locator('.desktop-frame').count(), 2);
  const first = await (await page.locator('.desktop-frame').first().elementHandle()).contentFrame();
  const second = await activeFrame();
  assert.ok(new URL(second.url()).searchParams.get('target') === target.target_id);
  await first.waitForFunction(() => document.querySelector('#status').dataset.state === 'active');
  const count = sessions.length;
  await page.locator('.desktop-tab').first().click();
  await page.locator('.desktop-tab').last().click();
  for (let i = 0; i < 3; i++) {
    await page.locator('#hosts button[data-target-id]').first().click();
    assert.equal(await activeFrame(), first);
    await page.locator(`#hosts button[data-target-id="${target.target_id}"]`).click();
    assert.equal(await activeFrame(), second);
  }
  assert.equal(await page.locator('.desktop-tab').count(), 2);
  assert.equal(await page.locator('.desktop-frame').count(), 2);
  await page.waitForTimeout(400);
  assert.equal(sessions.length, count);
  report.simultaneousVnc = true;
  report.switchPreservesSessions = true;
  report.repeatedVncHostReusesSession = true;
  await page.screenshot({ path: `${root}/manual-test/workspace-vnc.png` });
  const checks = [];
  for (const width of [180, 230, 360]) {
    await page.locator('#hosts-resize').focus();
    await page.keyboard.press('Home');
    for (let value = 180; value < width; value += 16) await page.keyboard.press('ArrowRight');
    const card = page.locator('#hosts .host-card').filter({ hasText: target.label });
    const result = await card.evaluate((node) => {
      const card = node.getBoundingClientRect(),
        buttons = [...node.querySelectorAll('.host-action')].map((button) => {
          const r = button.getBoundingClientRect();
          return {
            x: r.x,
            y: r.y,
            right: r.right,
            bottom: r.bottom,
            width: r.width,
            textFits: button.scrollWidth <= button.clientWidth,
          };
        });
      return { right: card.right, bottom: card.bottom, buttons };
    });
    assert.equal(result.buttons.length, 2);
    assert.ok(
      result.buttons.every(
        (b) =>
          b.width >= 48 &&
          b.textFits &&
          b.right <= result.right + 1 &&
          b.bottom <= result.bottom + 1,
      ),
    );
    assert.ok(result.buttons[0].right <= result.buttons[1].x);
    checks.push(width);
  }
  report.actionLayoutWidths = checks;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: `${root}/manual-test/workspace-mobile.png` });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('.desktop-tab').last().locator('.tab-close').click();
  assert.equal(await page.locator('.desktop-frame').count(), 1);
  await first.waitForFunction(() => document.querySelector('#status').dataset.state === 'active');
  report.closeIsIndependent = true;
  for (const cap of ['rdp', 'ssh']) {
    await visit(cap);
    assert.ok(await page.locator('#hosts .host-card').count());
    const tabSelector = cap === 'ssh' ? '.ssh-tab' : '.desktop-tab';
    await page.locator('#hosts button[data-target-id]').first().click();
    await page.waitForSelector(tabSelector);
    const originalTab = await page.locator(tabSelector).first().elementHandle();
    if (cap === 'ssh') {
      await page.waitForSelector('#ssh-challenge[open]');
      await page.locator('#challenge-cancel').click();
    } else {
      const frame = await activeFrame();
      await frame.waitForSelector('#rdp-credentials[open]');
      assert.equal(await frame.locator('#toolbar').isVisible(), true);
      assert.equal(await frame.locator('#files-toggle').isVisible(), false);
      assert.equal(await frame.locator('#fullscreen').isVisible(), true);
      assert.equal(await page.locator('#files-toggle').isVisible(), true);
      report.rdpToolbarPreservedWithoutFileButton = true;
    }
    for (let i = 0; i < 3; i++) await page.locator('#hosts button[data-target-id]').first().click();
    assert.equal(await page.locator(tabSelector).count(), 1);
    assert.ok(await originalTab.evaluate((node) => node.isConnected));
    report[`${cap}ExistingTabReused`] = true;
    await page.screenshot({ path: `${root}/manual-test/workspace-${cap}.png` });
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify(report));
  await writeFile(
    `${root}/manual-test/desktop-workspace-report.json`,
    JSON.stringify(report, null, 2),
  );
} catch (error) {
  console.error(JSON.stringify({ error: error.message, errors }));
  await page.screenshot({ path: `${root}/manual-test/workspace-failed.png` });
  throw error;
} finally {
  if (target) {
    await api(`connection-targets/${target.target_id}/`, 'DELETE', {
      expected_revision: target.revision,
    }).catch(() => {});
  }
  await browser.close();
}
