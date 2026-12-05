// 远端主机实际系统播放 -> RustDesk捕获/传输 -> 浏览器解码播放 -> 有声MP4；不注入音频包。
import { productID } from './product-id.mjs';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash, X509Certificate } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { chromium } from 'playwright';
const root = process.argv[2],
  dir = `${root}/manual-test/rustdesk-audio`;
await mkdir(dir, { recursive: true });
const cfg = JSON.parse(await readFile(`${root}/manual-test/config.json`, 'utf8'));
const cert = new X509Certificate(await readFile(`${root}/manual-test/server.crt`));
const pin = createHash('sha256')
  .update(cert.publicKey.export({ type: 'spki', format: 'der' }))
  .digest('base64');
execFileSync('ffmpeg', [
  '-v',
  'error',
  '-y',
  '-f',
  'lavfi',
  '-i',
  'sine=frequency=660:sample_rate=48000:duration=40',
  '-af',
  'volume=2',
  '-ac',
  '2',
  `${dir}/source.wav`,
]);
const browser = await chromium.launch({
  headless: true,
  args: [`--ignore-certificate-errors-spki-list=${pin}`],
});
const context = await browser.newContext();
await context.addInitScript(() => {
  window.showSaveFilePicker = async () =>
    (await navigator.storage.getDirectory()).getFileHandle('rustdesk-real-audio.mp4', {
      create: true,
    });
});
const page = await context.newPage(),
  errors = [];
page.on('pageerror', (error) => errors.push(error.message));
let player,
  playerError = '';
try {
  await page.goto(`${cfg.public_origin}/${productID}/webclient/desk/`);
  await page.fill('#credential', (await readFile(`${root}/manual-test/access.key`, 'utf8')).trim());
  await page.click('#login-form button');
  await page.waitForFunction(
    () => document.querySelector('#status').dataset.state === 'active',
    null,
    { timeout: 60000 },
  );
  await page.locator('#toolbar-pin').click();
  assert.equal(await page.locator('#audio').isVisible(), true, '远端没有声明RustDesk音频能力');
  player = spawn('pw-play', ['--volume=0.5', `${dir}/source.wav`]);
  player.stderr.on('data', (chunk) => {
    playerError += chunk;
  });
  player.on('error', (error) => {
    playerError += error.message;
  });
  await page.locator('#audio').click();
  await page.waitForFunction(
    () => window[document.documentElement.dataset.productId + '-desk-diagnostics']?.audioDecoded >= 20 && window[document.documentElement.dataset.productId + '-desk-diagnostics']?.audioEnergy > 0.001,
    null,
    { timeout: 20000 },
  );
  assert.equal(await page.locator('#audio').getAttribute('aria-pressed'), 'true');
  const playback = await page.evaluate(() => ({
    frames: window[document.documentElement.dataset.productId + '-desk-diagnostics'].audioDecoded,
    energy: window[document.documentElement.dataset.productId + '-desk-diagnostics'].audioEnergy,
    format: window[document.documentElement.dataset.productId + '-desk-diagnostics'].audioFormat,
  }));
  await page.locator('#record').click();
  await page.waitForFunction(
    () => document.querySelector('#record').dataset.recording === 'recording',
  );
  await page.waitForTimeout(5000);
  await page.locator('#record').click();
  await page.waitForFunction(() => document.querySelector('#record').dataset.recording === 'idle');
  const bytes = await page.evaluate(async () =>
    Array.from(
      new Uint8Array(
        await (
          await (
            await (await navigator.storage.getDirectory()).getFileHandle('rustdesk-real-audio.mp4')
          ).getFile()
        ).arrayBuffer(),
      ),
    ),
  );
  const path = `${dir}/real-audio.mp4`;
  await writeFile(path, Buffer.from(bytes));
  const info = JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', path], {
      encoding: 'utf8',
    }),
  );
  const audio = info.streams.find((stream) => stream.codec_type === 'audio');
  assert.ok(audio, 'RustDesk MP4没有音轨');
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
  const pcm = execFileSync('ffmpeg', [
    '-v',
    'error',
    '-i',
    path,
    '-map',
    '0:a:0',
    '-t',
    '3',
    '-ar',
    '48000',
    '-ac',
    '1',
    '-f',
    'f32le',
    '-',
  ]);
  const samples = pcm.length / 4;
  let energy = 0,
    re = 0,
    im = 0;
  for (let i = 0; i < samples; i++) {
    const sample = pcm.readFloatLE(i * 4),
      angle = (2 * Math.PI * 660 * i) / 48000;
    energy += sample * sample;
    re += sample * Math.cos(angle);
    im += sample * Math.sin(angle);
  }
  const rms = Math.sqrt(energy / samples),
    tonePower = (re * re + im * im) / samples ** 2;
  assert.ok(rms > 0.01, `RustDesk远端音轨静音或过低: ${rms}`);
  assert.ok(tonePower > 0.00001, '录制音轨缺少远端660Hz测试声');
  assert.deepEqual(errors, []);
  const report = {
    actualHostAudio: true,
    playback,
    recordedAudioCodec: audio.codec_name,
    rms,
    tonePower,
    bytes: bytes.length,
  };
  await writeFile(`${dir}/report.json`, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} catch (error) {
  await page.screenshot({ path: `${dir}/failed.png` });
  console.error(
    JSON.stringify({
      error: error.message,
      message: await page.textContent('#message'),
      diagnostic: await page.evaluate(() => ({
        audioDecoded: window[document.documentElement.dataset.productId + '-desk-diagnostics']?.audioDecoded,
        audioEnergy: window[document.documentElement.dataset.productId + '-desk-diagnostics']?.audioEnergy,
        audioError: window[document.documentElement.dataset.productId + '-desk-diagnostics']?.audioError,
        capabilities: window[document.documentElement.dataset.productId + '-desk-diagnostics']?.capabilities,
      })),
      playerError,
      errors,
    }),
  );
  throw error;
} finally {
  player?.kill();
  await browser.close();
}
