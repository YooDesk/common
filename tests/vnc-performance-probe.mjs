// 在Ubuntu上测实际X11窗口变化，分别记录画面更新和WebSocket收包；不是消息数冒充FPS。
import { productID } from './product-id.mjs';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash, X509Certificate } from 'node:crypto';
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
const root = process.argv[2],
  tag = process.argv[3] || 'before';
const cfg = JSON.parse(await readFile(`${root}/manual-test/config.json`, 'utf8'));
const cert = new X509Certificate(await readFile(`${root}/manual-test/server.crt`));
const pin = createHash('sha256')
  .update(cert.publicKey.export({ type: 'spki', format: 'der' }))
  .digest('base64');
const browser = await chromium.launch({
  headless: true,
  args: [`--ignore-certificate-errors-spki-list=${pin}`],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
let packets = 0,
  bytes = 0;
const keys = [];
page.on('websocket', (ws) => {
  ws.on('framereceived', ({ payload }) => {
    packets++;
    bytes += payload.length;
  });
  ws.on('framesent', ({ payload }) => {
    if (Buffer.isBuffer(payload) && payload[0] === 4 && keys.length < 60)
      keys.push({ down: payload[1], keysym: payload.readUInt32BE(4) });
  });
});
try {
  if (tag.startsWith('direct')) {
    await page.goto('http://127.0.0.1:6080/vnc.html?autoconnect=1&resize=scale');
    await page.waitForFunction(
      () => document.querySelector('#noVNC_container canvas')?.width > 500,
    );
  } else {
    await page.goto(`${cfg.public_origin}/${productID}/webclient/vnc/`);
    await page.fill(
      '#credential',
      (await readFile(`${root}/manual-test/access.key`, 'utf8')).trim(),
    );
    await page.click('#login-form button');
    await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'active');
  }
  const probe = JSON.parse(await readFile(`${root}/artifacts/vnc-desktop-probe.json`, 'utf8'));
  const selector = tag.startsWith('direct') ? '#noVNC_container canvas' : '#stage canvas';
  const result = await page.locator(selector).evaluate(async (canvas, probe) => {
    const ctx = canvas.getContext('2d');
    let previous = '',
      changes = 0,
      frames = 0;
    const gaps = [];
    const start = performance.now();
    let last = start;
    await new Promise((resolve) => {
      function tick() {
        const now = performance.now(),
          p = ctx.getImageData(probe.x + 30, probe.y + 30, 1, 1).data,
          hex = [...p].join(',');
        frames++;
        if (hex !== previous) {
          changes++;
          gaps.push(now - last);
          last = now;
          previous = hex;
        }
        if (now - start < 8000) requestAnimationFrame(tick);
        else resolve();
      }
      requestAnimationFrame(tick);
    });
    gaps.sort((a, b) => a - b);
    return {
      seconds: (performance.now() - start) / 1000,
      changes,
      fps: changes / 8,
      browserAnimationFrames: frames,
      medianGapMs: gaps[Math.floor(gaps.length / 2)],
      p95GapMs: gaps[Math.floor(gaps.length * 0.95)],
    };
  }, probe);
  const canvas = page.locator(selector),
    bounds = await canvas.boundingBox();
  const dimensions = await canvas.evaluate((c) => ({ w: c.width, h: c.height }));
  const x = ((probe.x + 60) * bounds.width) / dimensions.w,
    y = ((probe.y + 260) * bounds.height) / dimensions.h;
  await canvas.click({ position: { x, y } });
  await page.keyboard.type('abc');
  for (const key of ['KeyX', 'KeyY', 'KeyZ']) await page.keyboard.press(`Shift+${key}`);
  await page.waitForTimeout(250);
  const input = JSON.parse(await readFile(`${root}/artifacts/vnc-desktop-probe.json`, 'utf8'));
  let dragging = null;
  if (tag === 'after') {
    const startX = bounds.x + ((probe.x + 320) * bounds.width) / dimensions.w,
      startY = bounds.y + ((probe.y + 100) * bounds.height) / dimensions.h;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    const measuring = canvas.evaluate(async (c, probe) => {
      const ctx = c.getContext('2d');
      let last = '',
        changes = 0;
      const start = performance.now();
      await new Promise((resolve) => {
        function tick() {
          const color = [...ctx.getImageData(probe.x + 320, probe.y + 100, 1, 1).data].join(',');
          if (color !== last) {
            changes++;
            last = color;
          }
          if (performance.now() - start < 2400) requestAnimationFrame(tick);
          else resolve();
        }
        requestAnimationFrame(tick);
      });
      return { changes, fps: changes / 2.4 };
    }, probe);
    for (let i = 0; i < 100; i++) {
      await page.mouse.move(startX + 35 * Math.sin(i / 8), startY + 25 * Math.cos(i / 8));
      await page.waitForTimeout(16);
    }
    await page.mouse.up();
    dragging = await measuring;
    await page.waitForTimeout(200);
    const moved = JSON.parse(await readFile(`${root}/artifacts/vnc-desktop-probe.json`, 'utf8'));
    dragging.windowMoved = moved.x !== probe.x || moved.y !== probe.y;
    dragging.rendered = await canvas.evaluate((c, moved) => {
      const ctx = c.getContext('2d'),
        at = (x, y) => [...ctx.getImageData(x, y, 1, 1).data].join(',');
      return {
        edge: at(moved.x + 20, moved.y + 50),
        middle: at(moved.x + 300, moved.y + 50),
        outside: at(moved.x - 20, moved.y + 50),
      };
    }, moved);
    dragging.correctRenderedPosition =
      dragging.rendered.edge === dragging.rendered.middle &&
      dragging.rendered.outside !== dragging.rendered.middle;
  }
  const report = {
    ...result,
    packets,
    bytes,
    keys,
    input,
    typed: Buffer.from(input.text_hex, 'hex').toString(),
    tag,
    dragging,
  };
  await writeFile(`${root}/artifacts/vnc-performance-${tag}.json`, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
  if (tag === 'after') {
    assert.equal(report.typed, 'abcXYZ');
    assert.ok(report.fps >= 30);
    assert.ok(dragging.fps >= 25);
    assert.equal(dragging.windowMoved, true);
    assert.equal(dragging.correctRenderedPosition, true);
  }
} finally {
  await browser.close();
}
