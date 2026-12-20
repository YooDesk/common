import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const browser = await chromium.launch({ channel: 'chromium' });
const load = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
async function verifyChatConsent(page) {
  page.setDefaultTimeout(5000);
  const changes = [];
  let active = false;
  await page.route('**/sessions/test/endpoint/', route => {
    const body = route.request().postDataJSON();
    if (body.action !== 'chat.read') {
      changes.push(body);
      active = body.action === 'chat.audit.start';
    }
    return route.fulfill({ json: { v: 2, data: { items: [], sequence: 0, chat_audit: active } } });
  });
  await page.evaluate(() => {
    document.querySelector('#login').classList.add('hidden');
    document.querySelector('#chat-panel').hidden = false;
    window.fixtureState.capabilities = { chat: true };
    window.fixtureChat.start();
  });
  const start = page.getByRole('button', { name: '申请记录聊天' });
  page.once('dialog', dialog => dialog.dismiss());
  await start.click();
  assert.deepEqual(changes, []);
  page.once('dialog', dialog => dialog.accept());
  await start.click();
  await page.getByRole('button', { name: /正在记录聊天/ }).click();
  await start.waitFor();
  assert.deepEqual(changes, [{ action: 'chat.audit.start' }, { action: 'chat.audit.stop' }]);
  await page.evaluate(() => window.fixtureChat.stop());
  assert.equal(await start.isHidden(), true);
}

async function verifyFileConsent(page) {
  page.setDefaultTimeout(5000);
  const starts = [];
  let available = true;
  await page.route('**/sessions/test/endpoint/', async route => {
    const request = route.request();
    const reply = data => route.fulfill({ json: { v: 2, data } });
    if (request.headers()['x-desk-transfer-id']) return reply({ offset: request.postDataBuffer().length });
    const body = request.postDataJSON();
    if (body.action === 'files.list') return reply({ path: '/test', file_audit_available: available,
      entries: [{ name: 'example.txt', type: 'file', size: 3 }] });
    if (body.action === 'files.read') return route.fulfill({ contentType: 'application/octet-stream', body: 'abc' });
    if (body.action === 'files.commit') return reply({ name: 'local.txt' });
    starts.push([body.action, body.audit]);
    return reply({ transfer_id: starts.length, name: body.path, size: 3 });
  });
  await page.evaluate(() => {
    document.querySelector('#login').classList.add('hidden');
    window.fixtureExtensions.applyCapabilities({ file_transfer: true });
  });
  await page.locator('#files').click();
  const consent = page.getByRole('checkbox', { name: /同意记录接下来选择的文件/ });
  await consent.waitFor();
  assert.equal(await consent.isChecked(), false);
  const upload = () => page.locator('#file-upload').setInputFiles({ name: 'local.txt', mimeType: 'text/plain', buffer: Buffer.from('abc') });
  const completed = page.locator('#file-tasks [data-state="completed"]');
  await upload();
  await completed.first().waitFor();
  await consent.check();
  await upload();
  await completed.nth(1).waitFor();
  await page.getByRole('button', { name: '下载 example.txt' }).click();
  await completed.nth(2).waitFor();
  assert.deepEqual(starts, [['files.upload', undefined], ['files.upload', true], ['files.download', true]]);
  available = false;
  await page.locator('#file-refresh').click();
  await consent.waitFor({ state: 'hidden' });
  available = true;
  await page.locator('#file-refresh').click();
  assert.equal(await consent.isChecked(), false);
  await consent.check();
  await page.evaluate(() => window.fixtureExtensions.teardown());
  await page.locator('#files').click();
  assert.equal(await consent.isChecked(), false);
}

try {
  for (const [capture, mask, opacity] of [[false, 127, 32], [true, 0, 100], [false, 9, 100], [true, 36, 0], [false, 36, 32], ['legacy', 65, 32]]) {
    const page = await browser.newPage({ timezoneId: 'UTC' });
    await page.clock.install({ time: new Date('2026-01-02T03:04:20Z') });
    const errors = [];
    await page.addInitScript(() => {
      window.showSaveFilePicker = async () => {};
      MediaRecorder.isTypeSupported = () => true;
    });
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('https://fixture.test/**', async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/fixture/webclient/desk/') {
        const html = (await load('pages/desk.html'))
          .replaceAll('__PRODUCT_ID__', 'fixture')
          .replaceAll('__PRODUCT_NAME__', 'Fixture');
        return route.fulfill({ contentType: 'text/html', body: html });
      }
      if (pathname === '/fixture/transport/viewer.js') {
        const watermark = {mask, opacity, actor: '<Admin>', device: 'Lab', viewer_ip: '192.0.2.1', device_ip: '10.0.0.2'};
        if (mask === 36 && opacity === 0) Object.assign(watermark, {viewer_mac: '02:00:00:00:00:01', device_mac: '02:00:00:00:00:02'});
        const body = `export async function attachViewer(){return {intranet:{capture:${capture === true},watermark:${JSON.stringify(watermark)}}}}`;
        return route.fulfill({ contentType: 'text/javascript', body });
      }
      const name = pathname.split('/').pop();
      if (name === 'app.css') return route.fulfill({ contentType: 'text/css', body: await load('assets/desk.css') });
      if (name === 'recording.js') {
        if (capture === 'legacy') return route.fulfill({ contentType: 'text/javascript', body: '' });
        return route.fulfill({ contentType: 'text/javascript', body: await load('assets/viewers/recording.js') });
      }
      if (/^(app|audio-output|desk-(files|extensions|chat|clipboard))\.js$/.test(name)) {
        let body = await load(`packages/desk/${name}`);
        if (name === 'app.js') body = body.replace('var inputTail =', 'window.fixtureState = state; window.fixtureChat = chat; window.fixtureExtensions = extensions; var inputTail =');
        return route.fulfill({ contentType: 'text/javascript', body });
      }
      return route.fulfill({ status: 401, json: {} });
    });
    await page.goto('https://fixture.test/fixture/webclient/desk/?gateway=1&capture=1');
    if (capture === 'legacy') {
      await page.waitForFunction(() => document.querySelector('#login-error').textContent.includes('请更新受控端录屏组件'), null, { timeout: 5000 });
      assert.equal(await page.locator('.intranet-watermark').count(), 0);
      assert.equal(await page.locator('#screenshot').isHidden(), true);
      await page.close();
      continue;
    }
    await page.waitForFunction((allowed) => window.fixtureState && document.querySelector('#record-settings') &&
      document.documentElement.dataset.deskCapture === (allowed ? 'allowed' : 'denied'), capture, { timeout: 5000 });
    const mark = page.locator('.intranet-watermark');
    if (mask === 127) {
      assert.match(await mark.textContent(), /^<Admin> · 192\.0\.2\.1\nLab · 10\.0\.0\.2\n.+03:04$/);
      await page.clock.fastForward(41000);
      assert.match(await mark.textContent(), /03:05$/);
    } else if (mask === 9) {
      assert.equal(await mark.textContent(), '<Admin>\nLab');
    } else if (mask === 36 && opacity === 0) {
      assert.equal(await mark.textContent(), '02:00:00:00:00:01\n02:00:00:00:00:02');
    } else {
      assert.equal(await mark.count(), 0);
    }
    if (await mark.count()) assert.equal(await mark.evaluate(element => getComputedStyle(element).opacity), String(opacity / 100));
    assert.equal(await mark.locator('*').count(), 0);
    const actual = await page.evaluate(async () => {
      const byId = (id) => document.getElementById(id);
      Object.assign(window.fixtureState, { sessionId: 'test', hasVideoFrame: true });
      document.body.classList.remove('login-required');
      byId('status').dataset.state = 'active';
      let pictures = 0, recordings = 0;
      HTMLCanvasElement.prototype.toBlob = () => pictures++;
      window.showSaveFilePicker = async () => { recordings++; throw new DOMException('cancel', 'AbortError'); };
      await new Promise((resolve) => setTimeout(resolve, 0));
      byId('screenshot').dispatchEvent(new Event('click'));
      await byId('record').onclick();
      return { pictures, recordings, hidden: ['screenshot', 'record', 'record-settings'].map((id) => byId(id).hidden) };
    });
    if (mask === 127) await verifyFileConsent(page);
    if (mask === 9) await verifyChatConsent(page);
    assert.deepEqual(errors, []);
    assert.deepEqual(actual.hidden, Array(3).fill(!capture));
    assert.equal(actual.pictures, Number(capture));
    assert.equal(actual.recordings, Number(capture));
    await page.close();
  }
} finally {
  await browser.close();
}
