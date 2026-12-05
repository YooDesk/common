import { productID } from './product-id.mjs';
// 真实VNC桌面：密码握手、实际像素和鼠标输入；秘密只从stdin读取。
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';

const config = JSON.parse(readFileSync(0, 'utf8'));
const report = { passed: false, phase: 'startup', errors: [] };
let browser;
try {
  browser = await chromium.launch({
    channel: 'chromium',
    headless: true,
    args: [`--ignore-certificate-errors-spki-list=${config.spki}`],
  });
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  page.setDefaultTimeout(20000);
  page.on('websocket', (socket) => {
    socket.on('framesent', ({ payload }) => {
      if (Buffer.isBuffer(payload) && payload.length === 6 && payload[0] === 5)
        report.last_pointer_sent = { x: payload.readUInt16BE(2), y: payload.readUInt16BE(4) };
    });
  });
  page.on('pageerror', (error) => report.errors.push(error.name));
  report.phase = 'local_access';
  await page.goto(config.origin + `/${productID}/webclient/vnc/?viewer=1&target=local-vnc`);
  await page.locator('#credential').fill(config.access_password);
  await page.locator('#login-form button[type=submit]').click();
  report.phase = 'vnc_authentication';
  await page.locator('#vnc-auth[open]').waitFor();
  await page.locator('#vnc-password').fill(config.vnc_password);
  await page.locator('#vnc-auth-form button[type=submit]').click();
  report.phase = 'real_frame';
  await page.waitForFunction(
    () => {
      const canvas = document.querySelector('#stage canvas');
      if (document.querySelector('#status').dataset.state !== 'active' || !canvas?.width)
        return false;
      const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
      let colored = 0;
      for (let i = 0; i < pixels.length; i += 4 * 97)
        if (pixels[i] || pixels[i + 1] || pixels[i + 2]) colored++;
      return colored > 100;
    },
    null,
    { timeout: 40000 },
  );
  const canvas = page.locator('#stage canvas');
  report.canvas = await canvas.evaluate((element) => ({
    width: element.width,
    height: element.height,
  }));
  report.phase = 'pointer_input';
  report.input_state = await page.evaluate(() => ({
    focused: document.hasFocus(),
    hidden: document.hidden,
    mode: document.querySelector('#mode')?.value,
    active_element: document.activeElement?.tagName,
  }));
  const bounds = await canvas.boundingBox();
  report.canvas_bounds = bounds;
  report.expected_pointer = config.pointer || { x: 200, y: 180 };
  await page.mouse.move(bounds.x + bounds.width * 0.75, bounds.y + bounds.height * 0.65);
  await page.waitForTimeout(150);
  await page.mouse.move(
    bounds.x + (report.expected_pointer.x * bounds.width) / report.canvas.width,
    bounds.y + (report.expected_pointer.y * bounds.height) / report.canvas.height,
  );
  // 等待最后一项真实指针事件交付，再交由宿主XQueryPointer独立核验。
  await page.waitForTimeout(350);
  if (config.screenshot) await page.screenshot({ path: config.screenshot });
  report.phase = 'complete';
  report.passed = report.errors.length === 0;
} catch (error) {
  report.error = error.name;
} finally {
  await browser?.close();
}
console.log(JSON.stringify(report));
if (!report.passed) process.exitCode = 1;
