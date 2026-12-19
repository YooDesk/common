import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const browser = await chromium.launch({ channel: 'chromium' });
const load = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
try {
  for (const capture of [false, true, 'legacy']) {
    const page = await browser.newPage();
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
        const body = `export async function attachViewer(){return {intranet:{capture:${capture === true},watermark:{actor:'<Admin>',device:'Lab',viewer_ip:'192.0.2.1',device_ip:'10.0.0.2'}}}}`;
        return route.fulfill({ contentType: 'text/javascript', body });
      }
      const name = pathname.split('/').pop();
      if (name === 'recording.js') {
        if (capture === 'legacy') return route.fulfill({ contentType: 'text/javascript', body: '' });
        return route.fulfill({ contentType: 'text/javascript', body: await load('assets/viewers/recording.js') });
      }
      if (/^(app|audio-output|desk-(files|extensions|chat|clipboard))\.js$/.test(name)) {
        let body = await load(`packages/desk/${name}`);
        if (name === 'app.js') body = body.replace('var inputTail =', 'window.fixtureState = state; var inputTail =');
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
    assert.match(await mark.textContent(), /^<Admin> · 192\.0\.2\.1\nLab · 10\.0\.0\.2\n.+/);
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
    assert.deepEqual(errors, []);
    assert.deepEqual(actual.hidden, Array(3).fill(!capture));
    assert.equal(actual.pictures, Number(capture));
    assert.equal(actual.recordings, Number(capture));
    await page.close();
  }
} finally {
  await browser.close();
}
