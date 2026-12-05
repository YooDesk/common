// Ubuntu实际VNC/RustDesk桌面录制；不登录Windows，不以合成画面冒充RDP验收。
import { productID } from './product-id.mjs';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash, X509Certificate } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
const root = process.argv[2];
const cfg = JSON.parse(await readFile(`${root}/manual-test/config.json`, 'utf8'));
const cert = new X509Certificate(await readFile(`${root}/manual-test/server.crt`));
const pin = createHash('sha256')
  .update(cert.publicKey.export({ type: 'spki', format: 'der' }))
  .digest('base64');
const browser = await chromium.launch({
  headless: true,
  args: [`--ignore-certificate-errors-spki-list=${pin}`],
});
const context = await browser.newContext();
await context.addInitScript(() => {
  let sequence = 0;
  window.showSaveFilePicker = async () => {
    const dir = await navigator.storage.getDirectory();
    const protocol = document.querySelector('#record').dataset.recordName;
    return dir.getFileHandle(`live-${protocol}-${++sequence}.mp4`, { create: true });
  };
});
const page = await context.newPage(),
  errors = [],
  report = {};
page.on('pageerror', (error) => errors.push(error.message));
let latestVnc;
page.on('response', async (response) => {
  if (
    response.ok() &&
    response.request().method() === 'POST' &&
    response.url().endsWith('/vnc/api/v2/sessions/')
  ) {
    latestVnc = (await response.json()).data.business_session_id;
  }
});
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
async function exportVideo(name) {
  const bytes = await page.evaluate(async (name) => {
    const dir = await navigator.storage.getDirectory();
    return Array.from(
      new Uint8Array(await (await (await dir.getFileHandle(name)).getFile()).arrayBuffer()),
    );
  }, name);
  const path = `${root}/manual-test/recording/${name}`;
  await writeFile(path, Buffer.from(bytes));
  const info = JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path], {
      encoding: 'utf8',
    }),
  );
  assert.equal(info.streams[0].codec_name, 'h264');
  assert.ok(Number(info.format.duration) > 1);
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-xerror',
    '-i',
    path,
    '-enc_time_base',
    '-1',
    '-fps_mode',
    'passthrough',
    '-f',
    'null',
    '-',
  ]);
  return {
    bytes: bytes.length,
    duration: info.format.duration,
    width: info.streams[0].width,
    height: info.streams[0].height,
  };
}
try {
  await visit('vnc');
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'active');
  const frame = await (await page.locator('.desktop-frame').elementHandle()).contentFrame();
  await frame.locator('#toolbar-pin').click();
  await frame.locator('#record').click();
  await frame.waitForFunction(
    () => document.querySelector('#record').dataset.recording === 'recording',
  );
  await frame.waitForTimeout(4000);
  const oldSession = latestVnc;
  assert.ok(oldSession);
  await frame.evaluate(() => {
    window.recordStates = [];
    new MutationObserver(() =>
      window.recordStates.push(document.querySelector('#record').dataset.recording),
    ).observe(document.querySelector('#record'), {
      attributes: true,
      attributeFilter: ['data-recording'],
    });
  });
  await page.evaluate(async (id) => {
    const csrf = (await (await fetch(`/${document.documentElement.dataset.productId}/webclient/access/v2/session/`)).json()).data
      .csrf_token;
    const response = await fetch(`/${document.documentElement.dataset.productId}/webclient/vnc/api/v2/sessions/${id}/`, {
      method: 'DELETE',
      headers: { 'X-CSRF-Token': csrf, 'X-Request-ID': crypto.randomUUID() },
    });
    if (response.status !== 204) throw new Error('断线测试未成功关闭测试会话');
  }, oldSession);
  await frame.waitForFunction(
    () =>
      window.recordStates.includes('paused') &&
      document.querySelector('#status').dataset.state === 'active' &&
      document.querySelector('#record').dataset.recording === 'recording',
  );
  assert.notEqual(latestVnc, oldSession);
  await frame.waitForTimeout(2500);
  report.vncActualDisconnectResumesSameRecording = true;
  await frame.locator('#record').click();
  await frame.waitForFunction(() => document.querySelector('#record').dataset.recording === 'idle');
  report.vnc = await exportVideo('live-vnc-1.mp4');
  // 关闭会话标签必须等待编码器尾数据及文件关闭，不能直接销毁iframe。
  await frame.locator('#record').click();
  await frame.waitForFunction(
    () => document.querySelector('#record').dataset.recording === 'recording',
  );
  await frame.waitForTimeout(3500);
  await page.locator('.tab-close').click();
  await page.waitForFunction(() => !document.querySelector('.desktop-frame'));
  report.vncTabCloseSaves = await exportVideo('live-vnc-2.mp4');
  await visit('desk');
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'active', {
    timeout: 60000,
  });
  await page.locator('#toolbar-pin').click();
  await page.locator('#record').click();
  await page.waitForFunction(
    () => document.querySelector('#record').dataset.recording === 'recording',
  );
  await page.waitForTimeout(4000);
  await page.locator('#record').click();
  await page.waitForFunction(() => document.querySelector('#record').dataset.recording === 'idle');
  report.rustdesk = await exportVideo('live-rustdesk-1.mp4');
  await visit('rdp');
  await page.locator('#hosts button[data-target-id]').first().click();
  const rdp = await (await page.locator('.desktop-frame').elementHandle()).contentFrame();
  await rdp.waitForSelector('#rdp-credentials[open]');
  assert.equal(await rdp.locator('#record').isDisabled(), true);
  report.rdpUnauthenticatedDisabled = true;
  assert.deepEqual(errors, []);
  await writeFile(
    `${root}/manual-test/recording/live-report.json`,
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report));
} finally {
  await browser.close();
}
