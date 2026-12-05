// 使用隔离测试连接验证新增/直接删除与WebService两次实际重启后的持久状态。
import { productID } from './product-id.mjs';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash, X509Certificate } from 'node:crypto';
import { chromium } from 'playwright';
const root = process.argv[2],
  phase = process.argv[3];
const cfg = JSON.parse(await readFile(`${root}/manual-test/config.json`, 'utf8'));
const cert = new X509Certificate(await readFile(`${root}/manual-test/server.crt`));
const pin = createHash('sha256')
  .update(cert.publicKey.export({ type: 'spki', format: 'der' }))
  .digest('base64');
const browser = await chromium.launch({
  headless: true,
  args: [`--ignore-certificate-errors-spki-list=${pin}`],
});
const page = await browser.newPage();
let cap = 'vnc';
const file = `${root}/manual-test/connection-persistence.json`;
async function visit(c) {
  cap = c;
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
    async ({ prefix, cap, path, method, body }) => {
      const csrf = (await (await fetch(`${prefix}access/v2/session/`)).json()).data
        .csrf_token;
      const r = await fetch(`${prefix}${cap}/api/v2/${path}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrf,
          'X-Request-ID': crypto.randomUUID(),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (r.status === 204) return null;
      const value = await r.json();
      if (!r.ok) throw Error(value.error.message);
      return value.data;
    },
    { prefix: `/${productID}/webclient/`, cap, path, method, body },
  );
}
try {
  const state =
    phase === 'create' ? { created: {}, original: {} } : JSON.parse(await readFile(file, 'utf8'));
  for (const c of ['vnc', 'rdp', 'ssh']) {
    await visit(c);
    const list = await api('connection-targets/');
    if (phase === 'create') {
      state.original[c] = list.items.map((item) => item.target_id);
      const target = await api('connection-targets/', 'POST', {
        label: `Persistence ${c}`,
        host: '127.0.0.1',
        port: { vnc: 5900, rdp: 3389, ssh: 22 }[c],
        username: `saved-${c}-user`,
      });
      state.created[c] = target;
    } else {
      const target = state.created[c],
        found = list.items.find((item) => item.target_id === target.target_id);
      for (const id of state.original[c])
        assert.ok(list.items.some((item) => item.target_id === id));
      if (phase === 'delete') {
        assert.equal(found?.username, `saved-${c}-user`);
        const row = page.locator('#hosts li').filter({ hasText: `Persistence ${c}` });
        await row.waitFor();
        page.once('dialog', (dialog) => dialog.accept());
        await row.locator('.host-delete').click();
        await row.waitFor({ state: 'detached' });
        assert.ok(
          !(await api('connection-targets/')).items.some(
            (item) => item.target_id === target.target_id,
          ),
        );
      } else assert.equal(found, undefined);
    }
  }
  if (phase === 'create') await writeFile(file, JSON.stringify(state, null, 2));
  console.log(
    JSON.stringify({ phase, vnc: true, rdp: true, ssh: true, originalConnectionsPreserved: true }),
  );
} finally {
  await browser.close();
}
