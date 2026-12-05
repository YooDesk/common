// Ubuntu WebService -> Windows coder会话实际播放音频 -> 浏览器 -> 单文件带音轨MP4。
import { productID } from './product-id.mjs';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash, X509Certificate } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
const root = process.argv[2],
  dir = `${root}/manual-test/rdp-audio`;
const cfg = JSON.parse(await readFile(`${root}/manual-test/config.json`, 'utf8'));
const credentials = JSON.parse(await readFile(`${dir}/credentials.json`, 'utf8'));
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
  window.showSaveFilePicker = async () =>
    (await navigator.storage.getDirectory()).getFileHandle('rdp-remote-audio.mp4', {
      create: true,
    });
});
const page = await context.newPage({ viewport: { width: 1440, height: 1000 } }),
  errors = [];
page.on('pageerror', (error) => errors.push(error.message));
let target, frame;
let latestSession;
let sessionCount = 0;
page.on('response', async (response) => {
  if (
    response.ok() &&
    response.request().method() === 'POST' &&
    response.url().endsWith('/rdp/api/v2/sessions/')
  ) {
    latestSession = (await response.json()).data.business_session_id;
    sessionCount++;
  }
});
async function api(path, method = 'GET', body = null) {
  return page.evaluate(
    async ({ path, method, body }) => {
      const csrf = (await (await fetch(`/${document.documentElement.dataset.productId}/webclient/access/v2/session/`)).json()).data
        .csrf_token;
      const response = await fetch(`/${document.documentElement.dataset.productId}/webclient/rdp/api/v2/${path}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrf,
          'X-Request-ID': crypto.randomUUID(),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (response.status === 204) return null;
      const value = await response.json();
      if (!response.ok) throw new Error(value.error?.message || `HTTP ${response.status}`);
      return value.data;
    },
    { path, method, body },
  );
}
try {
  await page.goto(`${cfg.public_origin}/${productID}/webclient/rdp/`);
  await page.fill('#credential', (await readFile(`${root}/manual-test/access.key`, 'utf8')).trim());
  await page.click('#login-form button');
  await page.waitForFunction(() => !document.body.classList.contains('login-required'));
  target = await api('connection-targets/', 'POST', {
    label: 'RDP isolated audio test',
    host: credentials.host,
    port: credentials.port,
    username: credentials.username,
    domain: credentials.domain,
    certificate_sha256: credentials.certificate_sha256,
  });
  await page.reload();
  await page.locator(`#hosts button[data-target-id="${target.target_id}"]`).click();
  frame = await (await page.locator('.desktop-frame').elementHandle()).contentFrame();
  await frame.locator('#rdp-credentials[open]').waitFor();
  await frame.fill('#rdp-password', credentials.password);
  await frame.click('#rdp-credentials-form button[type=submit]');
  await frame.waitForFunction(
    () => document.querySelector('#status').dataset.state === 'active',
    null,
    { timeout: 60000 },
  );
  console.log('rdp-audio-connected');
  await page.screenshot({ path: `${dir}/connected.png` });
  await frame.locator('#toolbar-pin').click();
  await frame.waitForFunction(() => !document.querySelector('#audio').disabled, null, {
    timeout: 60000,
  });
  await frame.locator('#audio').click();
  assert.equal(await frame.getAttribute('#audio', 'aria-pressed'), 'true');
  await frame.locator('#record').click();
  await frame.waitForFunction(
    () => document.querySelector('#record').dataset.recording === 'recording',
  );
  await frame.waitForTimeout(12000);
  console.log(
    JSON.stringify({
      firstAudioState: await frame.locator('#audio').evaluate((node) => ({ ...node.dataset })),
      message: await frame.textContent('#message'),
    }),
  );
  // 录制中断开真实RDP业务会话，自动重连后继续同一文件/音轨。
  const current = latestSession;
  if (current) {
    await api(`sessions/${current}/`, 'DELETE');
    await frame.waitForFunction(
      () => document.querySelector('#record').dataset.recording === 'paused',
    );
    await frame.waitForFunction(
      () =>
        document.querySelector('#status').dataset.state === 'active' &&
        document.querySelector('#record').dataset.recording === 'recording',
      null,
      { timeout: 60000 },
    );
    console.log('rdp-audio-connected');
    await frame.waitForTimeout(5000);
  }
  await frame.locator('#record').click();
  await frame.waitForFunction(() => document.querySelector('#record').dataset.recording === 'idle');
  const bytes = await page.evaluate(async () =>
    Array.from(
      new Uint8Array(
        await (
          await (
            await (await navigator.storage.getDirectory()).getFileHandle('rdp-remote-audio.mp4')
          ).getFile()
        ).arrayBuffer(),
      ),
    ),
  );
  const path = `${dir}/remote-audio.mp4`;
  await writeFile(path, Buffer.from(bytes));
  const info = JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', path], {
      encoding: 'utf8',
    }),
  );
  const audio = info.streams.find((stream) => stream.codec_type === 'audio');
  assert.ok(audio, 'RDP录制缺少远端音轨');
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
  const samples = execFileSync(
    'ffmpeg',
    ['-v', 'error', '-i', path, '-map', '0:a:0', '-ar', '48000', '-ac', '1', '-f', 'f32le', '-'],
    { maxBuffer: 32 * 1024 * 1024 },
  );
  let energy = 0;
  const start = Math.max(0, samples.length - 2 * 48000 * 4);
  for (let offset = start; offset < samples.length; offset += 4)
    energy += samples.readFloatLE(offset) ** 2;
  const rms = Math.sqrt(energy / ((samples.length - start) / 4));
  assert.ok(rms > 0.01, `RDP实际远端音轨为静音: ${rms}`);
  assert.deepEqual(errors, []);
  const report = {
    remoteWindowsPcmReceived: true,
    audioCodec: audio.codec_name,
    rms,
    bytes: bytes.length,
    reconnectAttempted: !!current,
  };
  await writeFile(`${dir}/report.json`, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} catch (error) {
  await page.screenshot({ path: `${dir}/failed.png` });
  console.error(
    JSON.stringify({
      error: error.message,
      sessionCount,
      status: frame ? await frame.textContent('#status') : '',
      message: frame ? await frame.textContent('#message') : '',
      audioState: frame
        ? await frame.locator('#audio').evaluate((node) => ({ ...node.dataset }))
        : {},
      errors,
    }),
  );
  throw error;
} finally {
  if (target)
    await api(`connection-targets/${target.target_id}/`, 'DELETE', {
      expected_revision: target.revision,
    }).catch(() => {});
  await browser.close();
}
