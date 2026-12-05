// 真实浏览器编码/文件系统测试：选择器用OPFS替代，编码、流式写入、提交及解码不模拟。
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
const root = process.argv[2];
await mkdir(`${root}/manual-test/recording`, { recursive: true });
const server = createServer(async (req, res) => {
  const script = ['/recording.js', '/recording-storage.js', '/recording-writer.js'].includes(
    req.url,
  );
  res.setHeader('Content-Type', script ? 'text/javascript' : 'text/html');
  res.end(
    script
      ? await readFile(`${root}/frontend/packages/viewer${req.url}`)
      : '<html data-product-id="recording-fixture"><span id="status" data-state="active"></span><p id="message"></p><canvas id="screen" width="640" height="360"></canvas><button id="record" data-record-canvas="#screen" data-record-name="test">录屏</button><script type="module" src="/recording.js"></script>',
  );
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext();
const errors = [],
  report = {};
async function open(name, failWrites = false) {
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(
    ({ name, failWrites }) => {
      window.failWrites = failWrites;
      window.showSaveFilePicker = async () => {
        if (window.cancelPicker) throw new DOMException('Cancelled', 'AbortError');
        window.picks = (window.picks || 0) + 1;
        const dir = await navigator.storage.getDirectory();
        const handle = await dir.getFileHandle(name, { create: true });
        if (!window.failWrites) return handle;
        return {
          name,
          async createWritable() {
            const writer = await handle.createWritable();
            let writes = 0;
            return {
              write(data) {
                if (++writes >= 2)
                  throw new DOMException('测试目标磁盘写入失败', 'QuotaExceededError');
                return writer.write(data);
              },
              close: () => writer.close(),
              abort: () => writer.abort(),
            };
          },
        };
      };
    },
    { name, failWrites },
  );
  await page.goto(origin);
  await page.waitForFunction(() => !document.querySelector('#record').disabled);
  await page.evaluate(() => {
    const canvas = document.querySelector('canvas'),
      ctx = canvas.getContext('2d');
    window.draw = setInterval(() => {
      ctx.fillStyle = '#12a060';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#fff';
      ctx.fillRect((Date.now() / 10) % canvas.width, 20, 40, 40);
    }, 30);
  });
  return page;
}
async function exportFile(page, name, out, journal = false) {
  const bytes = await page.evaluate(
    async ({ name, journal }) => {
      let dir = await navigator.storage.getDirectory();
      if (journal) {
        dir = await dir.getDirectoryHandle(`${document.documentElement.dataset.productId}-recordings`);
        for await (const [entry, handle] of dir.entries())
          if (handle.kind === 'file') {
            name = entry;
            break;
          }
      }
      const file = await (await dir.getFileHandle(name)).getFile();
      return Array.from(new Uint8Array(await file.arrayBuffer()));
    },
    { name, journal },
  );
  const path = `${root}/manual-test/recording/${out}`;
  await writeFile(path, Buffer.from(bytes));
  assert.equal(Buffer.from(bytes).subarray(4, 8).toString(), 'ftyp');
  const info = JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path], {
      encoding: 'utf8',
    }),
  );
  assert.equal(info.streams[0].codec_name, 'h264');
  assert.equal(info.streams[0].width, 640);
  assert.equal(info.streams[0].height, 360);
  // 真实解码整份文件；ffprobe识别容器不足以证明画面可播放。
  execFileSync(
    'ffmpeg',
    [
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
    ],
    {
      stdio: 'pipe',
    },
  );
  return {
    bytes: bytes.length,
    duration: Number(info.format.duration),
    frames: Number(info.streams[0].nb_frames || 0),
  };
}
try {
  let page = await open('single.mp4');
  await page.evaluate(() => {
    window.cancelPicker = true;
  });
  await page.click('#record');
  assert.equal(await page.locator('#record').getAttribute('data-recording'), 'idle');
  await page.evaluate(() => {
    window.cancelPicker = false;
  });
  await page.click('#record');
  await page.waitForFunction(
    () => Number(document.querySelector('#record').dataset.savedBytes) > 0,
    { timeout: 15000 },
  );
  await page.waitForTimeout(5000);
  report.checkpoint = await exportFile(page, 'single.mp4', 'checkpoint.mp4', true);
  console.log('checkpoint playable', JSON.stringify(report.checkpoint));
  await page.evaluate(() => {
    document.querySelector('#status').dataset.state = 'connecting';
  });
  await page.waitForFunction(
    () => document.querySelector('#record').dataset.recording === 'paused',
  );
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    const canvas = document.querySelector('canvas');
    canvas.width = 360;
    canvas.height = 640;
    document.querySelector('#status').dataset.state = 'active';
  });
  await page.waitForFunction(
    () => document.querySelector('#record').dataset.recording === 'recording',
  );
  // 超过旧的60秒分段边界，验证仍只有一个文件/一次选择/一条编码流。
  await page.waitForTimeout(61000);
  await page.click('#record');
  await page.waitForFunction(() => document.querySelector('#record').dataset.recording === 'idle');
  assert.equal(await page.evaluate(() => window.picks), 1);
  report.singleFileResizeReconnect = await exportFile(page, 'single.mp4', 'single.mp4');
  assert.ok(report.singleFileResizeReconnect.duration >= 60);
  const image = execFileSync('ffmpeg', [
    '-v',
    'error',
    '-sseof',
    '-1',
    '-i',
    `${root}/manual-test/recording/single.mp4`,
    '-frames:v',
    '1',
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgb24',
    '-',
  ]);
  const left = (180 * 640 + 20) * 3,
    center = (180 * 640 + 320) * 3;
  assert.ok(image[left] < 20 && image[left + 1] < 20 && image[left + 2] < 20);
  assert.ok(image[center + 1] > 100);
  report.resizeLetterboxPixelsVerified = true;
  const names = await page.evaluate(async () => {
    const names = [];
    for await (const [name, handle] of (await navigator.storage.getDirectory()).entries())
      if (handle.kind === 'file') names.push(name);
    return names;
  });
  assert.deepEqual(names, ['single.mp4']);
  await page.close();
  page = await open('interrupted.mp4');
  await page.click('#record');
  await page.waitForFunction(
    () => Number(document.querySelector('#record').dataset.savedBytes) > 0,
    { timeout: 15000 },
  );
  await page.waitForTimeout(5000);
  const saved = Number(await page.locator('#record').getAttribute('data-saved-bytes'));
  // 实际崩溃渲染进程，不触发stop/保存；保留同源存储，由新页面独立恢复。
  const client = await context.newCDPSession(page);
  const crashed = page.waitForEvent('crash');
  void client.send('Page.crash').catch(() => {});
  await crashed;
  await page.close({ runBeforeUnload: false });
  page = await open('recovered.mp4');
  await page.locator('#record-recover').click();
  await page.locator('dialog p button').first().click();
  await page.waitForFunction(() =>
    document.querySelector('#message').textContent.includes('已恢复录屏'),
  );
  report.interruptedCheckpoint = await exportFile(page, 'recovered.mp4', 'interrupted.mp4');
  assert.ok(report.interruptedCheckpoint.bytes >= saved);
  await page.close();
  page = await open('failed.mp4', true);
  await page.click('#record');
  await page.waitForFunction(() =>
    document.querySelector('#message').textContent.includes('录屏失败'),
  );
  await page.waitForFunction(() => document.querySelector('#record').dataset.recording === 'idle');
  await page.locator('#record-recover').waitFor();
  report.destinationWriteFailurePreservesRecovery = true;
  await page.close();
  assert.deepEqual(errors, []);
  await writeFile(`${root}/manual-test/recording/report.json`, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
