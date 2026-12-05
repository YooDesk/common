// 真正的WebAudio PCM播放、MP4音轨编码与解码；不使用麦克风或录制本机系统声音。
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
const root = process.argv[2];
await mkdir(`${root}/manual-test/recording-audio`, { recursive: true });
const scripts = new Map([
  ['/recording.js', 'frontend/packages/viewer/recording.js'],
  ['/recording-storage.js', 'frontend/packages/viewer/recording-storage.js'],
  ['/recording-writer.js', 'frontend/packages/viewer/recording-writer.js'],
  ['/audio-output.js', 'frontend/packages/desk/audio-output.js'],
  ['/desk-extensions.js', 'frontend/packages/desk/desk-extensions.js'],
]);
const server = createServer(async (req, res) => {
  res.setHeader('Content-Type', scripts.has(req.url) ? 'text/javascript' : 'text/html');
  res.end(
    scripts.has(req.url)
      ? await readFile(`${root}/${scripts.get(req.url)}`)
      : '<html data-product-id="audio-fixture"><span id="status" data-state="active"></span><p id="message"></p><button id="audio">开启声音</button><canvas id="screen" width="2560" height="1440"></canvas><button id="record" data-record-canvas="#screen" data-record-name="audio-test">录屏</button><script src="/audio-output.js"></script><script type="module" src="/recording.js"></script>',
  );
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext();
const page = await context.newPage(),
  errors = [],
  report = {};
page.on('pageerror', (error) => errors.push(error.message));
await page.addInitScript(() => {
  let sequence = 0;
  window.showSaveFilePicker = async () =>
    (await navigator.storage.getDirectory()).getFileHandle(`audio-${++sequence}.mp4`, {
      create: true,
    });
});
try {
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.evaluate(() => {
    const output = window[`${document.documentElement.dataset.productId}-audio-output`]({
      button: document.querySelector('#audio'),
      report: (text) => {
        throw new Error(text);
      },
    });
    const canvas = document.querySelector('canvas'),
      ctx = canvas.getContext('2d');
    let position = 0;
    window.tone = setInterval(() => {
      const bytes = new Uint8Array(960 * 2 * 2),
        view = new DataView(bytes.buffer);
      for (let frame = 0; frame < 960; frame++, position++)
        for (let channel = 0; channel < 2; channel++)
          view.setInt16(
            (frame * 2 + channel) * 2,
            Math.round(10000 * Math.sin((2 * Math.PI * (channel ? 880 : 440) * position) / 48000)),
            true,
          );
      output.pcm(bytes, 2, 48000);
      ctx.fillStyle = '#123456';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#fff';
      ctx.fillRect(position % 1000, 20, 50, 50);
    }, 20);
  });
  await page.waitForFunction(() => !document.querySelector('#record').disabled);
  await page.click('#record-settings');
  assert.equal(await page.inputValue('#record-resolution'), 'original');
  assert.equal(await page.inputValue('#record-fps'), '60');
  assert.equal(await page.isChecked('#record-audio'), true);
  await page.click('#record-settings-save');
  await page.click('#record');
  await page.waitForFunction(
    () => document.querySelector('#record').dataset.recording === 'recording',
  );
  await page.waitForTimeout(4000);
  // 扬声器默认关闭；录制必须仍包含远端PCM，并且不请求麦克风。
  assert.equal(await page.getAttribute('#audio', 'aria-pressed'), 'false');
  await page.click('#record');
  await page.waitForFunction(() => document.querySelector('#record').dataset.recording === 'idle');
  const bytes = await page.evaluate(async () =>
    Array.from(
      new Uint8Array(
        await (
          await (
            await (await navigator.storage.getDirectory()).getFileHandle('audio-1.mp4')
          ).getFile()
        ).arrayBuffer(),
      ),
    ),
  );
  const path = `${root}/manual-test/recording-audio/stereo-original-60.mp4`;
  await writeFile(path, Buffer.from(bytes));
  const info = JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', path], {
      encoding: 'utf8',
    }),
  );
  const video = info.streams.find((stream) => stream.codec_type === 'video'),
    audio = info.streams.find((stream) => stream.codec_type === 'audio');
  assert.equal(video.width, 2560);
  assert.equal(video.height, 1440);
  const [numerator, denominator] = video.avg_frame_rate.split('/').map(Number);
  assert.ok(numerator / denominator > 30, `实际录制帧率没有超过30: ${video.avg_frame_rate}`);
  assert.ok(['aac', 'opus'].includes(audio.codec_name));
  assert.equal(audio.channels, 2);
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
    '2',
    '-ar',
    '48000',
    '-ac',
    '2',
    '-f',
    'f32le',
    '-',
  ]);
  const frames = pcm.length / 8;
  function power(channel, frequency) {
    let real = 0,
      imaginary = 0;
    for (let frame = 0; frame < frames; frame++) {
      const sample = pcm.readFloatLE((frame * 2 + channel) * 4),
        angle = (2 * Math.PI * frequency * frame) / 48000;
      real += sample * Math.cos(angle);
      imaginary += sample * Math.sin(angle);
    }
    return (real * real + imaginary * imaginary) / (frames * frames);
  }
  assert.ok(power(0, 440) > power(0, 880) * 10);
  assert.ok(power(1, 880) > power(1, 440) * 10);
  report.stereoPcmToMp4 = true;
  report.audioCodec = audio.codec_name;
  report.speakerMuteDoesNotMuteRecording = true;
  report.originalResolution = [video.width, video.height];
  report.fps = numerator / denominator;
  // 可选30fps/720p/仅画面设置可保存；帧率和分辨率不再写死。
  await page.click('#record-settings');
  await page.selectOption('#record-fps', '30');
  await page.selectOption('#record-resolution', '720p');
  await page.uncheck('#record-audio');
  await page.click('#record-settings-save');
  await page.click('#record');
  await page.waitForFunction(
    () => document.querySelector('#record').dataset.recording === 'recording',
  );
  assert.ok((await page.textContent('#message')).includes('1280×720 / 30fps，仅画面'));
  await page.waitForTimeout(1500);
  await page.click('#record');
  await page.waitForFunction(() => document.querySelector('#record').dataset.recording === 'idle');
  report.settings720p30VideoOnly = true;
  // RustDesk路径：真实Opus包 -> 现有AudioDecoder -> 共用输出 -> MP4音轨。
  const ogg = execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=660:sample_rate=48000:duration=0.5',
    '-c:a',
    'libopus',
    '-frame_duration',
    '10',
    '-f',
    'ogg',
    '-',
  ]);
  const packets = [];
  let offset = 0,
    partial = [];
  while (offset < ogg.length) {
    assert.equal(ogg.subarray(offset, offset + 4).toString(), 'OggS');
    const count = ogg[offset + 26],
      sizes = ogg.subarray(offset + 27, offset + 27 + count);
    let position = offset + 27 + count;
    for (const size of sizes) {
      partial.push(ogg.subarray(position, position + size));
      position += size;
      if (size < 255) {
        const packet = Buffer.concat(partial);
        partial = [];
        if (!['OpusHead', 'OpusTags'].includes(packet.subarray(0, 8).toString()))
          packets.push([...packet]);
      }
    }
    offset = position;
  }
  await page.reload();
  await page.addScriptTag({ url: '/desk-extensions.js' });
  await page.evaluate(() => {
    for (const id of ['privacy', 'files']) {
      const button = document.createElement('button');
      button.id = id;
      document.body.append(button);
    }
    window['audio-fixture-desk-files'] = () => ({
      applyCapabilities() {},
      updateAvailability() {},
      teardown() {},
      async pause() {},
    });
    window.extensions = window['audio-fixture-desk-extensions']({
      request: async () => {},
      api: '/test',
      state: { sessionId: 'fixture', readonly: false, modePending: false },
    });
    window.extensions.applyCapabilities({ audio: true });
    window.extensions.consume({ audioFormat: 'format' }, () => [
      [1, 0, 48000],
      [2, 0, 1],
    ]);
    const canvas = document.querySelector('canvas');
    canvas.width = 640;
    canvas.height = 360;
    canvas.getContext('2d').fillRect(0, 0, 640, 360);
  });
  await page.click('#record');
  await page.waitForFunction(
    () => document.querySelector('#record').dataset.recording === 'recording',
  );
  await page.evaluate((packets) => {
    let index = 0;
    window.opusTimer = setInterval(
      () =>
        window.extensions.consume(
          { audio: Uint8Array.from(packets[index++ % packets.length]) },
          (packet) => [[1, 2, packet]],
        ),
      10,
    );
  }, packets);
  await page.waitForFunction(
    () => window[document.documentElement.dataset.productId + '-desk-diagnostics']?.audioDecoded >= 20 && window[document.documentElement.dataset.productId + '-desk-diagnostics']?.audioEnergy > 0.001,
  );
  await page.waitForTimeout(1500);
  await page.click('#record');
  await page.waitForFunction(() => document.querySelector('#record').dataset.recording === 'idle');
  const rustdeskBytes = await page.evaluate(async () =>
    Array.from(
      new Uint8Array(
        await (
          await (
            await (await navigator.storage.getDirectory()).getFileHandle('audio-1.mp4')
          ).getFile()
        ).arrayBuffer(),
      ),
    ),
  );
  const rustdeskPath = `${root}/manual-test/recording-audio/rustdesk-opus.mp4`;
  await writeFile(rustdeskPath, Buffer.from(rustdeskBytes));
  const decoded = execFileSync('ffmpeg', [
    '-v',
    'error',
    '-i',
    rustdeskPath,
    '-map',
    '0:a:0',
    '-ac',
    '1',
    '-f',
    'f32le',
    '-',
  ]);
  let energy = 0;
  for (let index = 0; index < decoded.length; index += 4) energy += decoded.readFloatLE(index) ** 2;
  assert.ok(Math.sqrt(energy / (decoded.length / 4)) > 0.01);
  report.rustdeskOpusDecoderToMp4 = true;
  assert.deepEqual(errors, []);
  await writeFile(
    `${root}/manual-test/recording-audio/report.json`,
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report));
} catch (error) {
  console.error(
    JSON.stringify({ error: error.message, message: await page.textContent('#message'), errors }),
  );
  throw error;
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
