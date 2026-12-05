// 隔离服务真实 Chromium 验收：密钥只在 VM 内从隔离 fixture 读取，不写报告。
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash, X509Certificate } from 'node:crypto';
import { chromium } from 'playwright';

const fixture = process.argv[2];
const config = JSON.parse(await readFile(resolve(fixture, 'config.json'), 'utf8'));
const certificate = new X509Certificate(await readFile(resolve(fixture, config.certificate)));
const pin = createHash('sha256')
  .update(certificate.publicKey.export({ type: 'spki', format: 'der' }))
  .digest('base64');
const browser = await chromium.launch({
  headless: true,
  args: [`--ignore-certificate-errors-spki-list=${pin}`],
});
const errors = [];
let page;
try {
  page = await browser.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${config.public_origin}/${config.product_id}/webclient/desk/`);
  await page.fill('#credential', (await readFile(resolve(fixture, config.access_key_file), 'utf8')).trim());
  await page.click('#login-form button');
  await page.waitForFunction(() => window[document.documentElement.dataset.productId + '-desk-diagnostics']?.decodedFrames >= 3, null, { timeout: 45000 });
  let input;
  if (process.argv[3]) {
    // 真实只看/控制切换会调用 input.release；同一业务会话之后仍须能注入。
    const inputSession = await page.evaluate(() => window[document.documentElement.dataset.productId + '-desk-diagnostics'].sessionId);
    await page.mouse.move(4, 3);
    await page.locator('#brand').hover();
    await page.locator('#toolbar-pin').click();
    await page.selectOption('#mode', 'view');
    await page.waitForFunction(() => window[document.documentElement.dataset.productId + '-desk-diagnostics'].readOnly && !window[document.documentElement.dataset.productId + '-desk-diagnostics'].modePending);
    await page.selectOption('#mode', 'control');
    await page.waitForFunction(() => !window[document.documentElement.dataset.productId + '-desk-diagnostics'].readOnly && !window[document.documentElement.dataset.productId + '-desk-diagnostics'].modePending);
    assert.equal(await page.evaluate(() => window[document.documentElement.dataset.productId + '-desk-diagnostics'].sessionId), inputSession);
    const probePath = process.argv[3];
    const probe = JSON.parse((await readFile(probePath, 'utf16le')).replace(/^\uFEFF/, ''));
    const marker = 'SYSTEM-worker-test-input';
    const statuses = await page.evaluate(async ({ probe, marker, product }) => {
      const diagnostic = window[document.documentElement.dataset.productId + '-desk-diagnostics'];
      const send = async (body) => {
        const response = await fetch(`/${product}/webclient/desk/api/v2/sessions/${diagnostic.sessionId}/input/`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': diagnostic.csrf, 'X-Request-ID': crypto.randomUUID() },
          body: JSON.stringify(body),
        });
        return response.status;
      };
      return [
        await send({ type: 'mouse', mask: 0, x: probe.x, y: probe.y }),
        await send({ type: 'mouse', mask: 9, x: probe.x, y: probe.y }),
        await send({ type: 'mouse', mask: 10, x: probe.x, y: probe.y }),
        await send({ type: 'key', text: marker }),
      ];
    }, { probe, marker, product: config.product_id });
    assert.deepEqual(statuses, [200, 200, 200, 200]);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try { input = JSON.parse((await readFile(probePath, 'utf16le')).replace(/^\uFEFF/, '')); } catch {}
      if (input?.text === marker && input.mouseEvents >= 1) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(input?.text, marker, '真实 VM 测试窗口必须收到远程键盘文本');
    assert(input.mouseEvents >= 1, '真实 VM 测试窗口必须收到远程鼠标点击');
  }
  const result = await page.evaluate(() => ({
    state: document.getElementById('status').dataset.state,
    decodedFrames: window[document.documentElement.dataset.productId + '-desk-diagnostics'].decodedFrames,
    sessionId: window[document.documentElement.dataset.productId + '-desk-diagnostics'].sessionId,
    width: document.getElementById('screen').width,
    height: document.getElementById('screen').height,
    secureContext: window.isSecureContext,
  }));
  assert.equal(result.state, 'active');
  assert.equal(result.secureContext, true);
  assert(result.width > 0 && result.height > 0);
  assert.deepEqual(errors, []);
  await writeFile(resolve(fixture, 'browser-report.json'), JSON.stringify({ ...result, input, errors }, null, 2));
  console.log(JSON.stringify({ ...result, input }));
} catch (error) {
  const state = page ? await page.evaluate(() => ({
    state: document.getElementById('status')?.dataset.state,
    status: document.getElementById('status')?.textContent,
    message: document.getElementById('message')?.textContent,
    decodedFrames: window[document.documentElement.dataset.productId + '-desk-diagnostics']?.decodedFrames || 0,
    sessionId: window[document.documentElement.dataset.productId + '-desk-diagnostics']?.sessionId,
    receivedFrames: window[document.documentElement.dataset.productId + '-desk-diagnostics']?.receivedFrames,
  })).catch(() => null) : null;
  const result = { error: error.message, state, errors };
  await writeFile(resolve(fixture, 'browser-report.json'), JSON.stringify(result, null, 2));
  console.error(JSON.stringify(result));
  throw error;
} finally {
  try {
  if (page) {
    await page.evaluate(async (product) => {
      const diagnostic = window[document.documentElement.dataset.productId + '-desk-diagnostics'];
      if (!diagnostic?.csrf) return;
      const headers = { 'X-CSRF-Token': diagnostic.csrf, 'X-Request-ID': crypto.randomUUID() };
      if (diagnostic.sessionId) {
        const response = await fetch(`/${product}/webclient/desk/api/v2/sessions/${diagnostic.sessionId}/`, { method: 'DELETE', headers });
        if (!response.ok) throw new Error(`测试桌面会话清理失败：${response.status}`);
      }
      const response = await fetch(`/${product}/webclient/access/v2/logout/`, { method: 'POST', headers: { ...headers, 'X-Request-ID': crypto.randomUUID() } });
      if (!response.ok) throw new Error(`测试访问身份清理失败：${response.status}`);
    }, config.product_id);
  }
  } finally {
  await browser.close();
  }
}
