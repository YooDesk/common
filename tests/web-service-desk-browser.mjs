// 真实 Chromium 驱动的 WebService desk 页面验收。
//
// 由 web-service/tests/browser_e2e.rs 启动真实 WebService（真实 TLS、真实采集、真实注入）
// 后调用。脚本只输出结构化结果，不输出访问密钥、Cookie 或画面内容。
//
// 覆盖：登录 → 连接 → WebCodecs 解码真实帧 → 光标形状/位置 → 鼠标与键盘注入 →
//       剪贴板往返 → 断线后重连 → 关闭与退出。
import { chromium } from 'playwright';
import { verifyViewerFlow } from './desk-viewer-flow.mjs';
import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const url = process.env.WEB_SERVICE_URL;
const accessKey = process.env.WEB_SERVICE_ACCESS_KEY;
const spki = process.env.WEB_SERVICE_SPKI;
if (!url || !accessKey || !spki) {
  console.error('缺少 WEB_SERVICE_URL / ACCESS_KEY / SPKI');
  process.exit(2);
}

const result = {
  ok: false,
  loggedIn: false,
  secureContext: false,
  webCodecs: false,
  decodedFrames: false,
  decodedFrameCount: 0,
  cursorShapeSeen: false,
  cursorMoved: false,
  inputAccepted: false,
  clipboardRoundTrip: false,
  reconnected: false,
  errors: [],
};

let browser;
let inspectedPages = [];
try {
  browser = await chromium.launch({
    channel: 'chromium',
    headless: true,
    ignoreDefaultArgs: ['--mute-audio'],
    args: [`--ignore-certificate-errors-spki-list=${spki}`, ...(process.env.BROWSER_NETLOG ? [`--log-net-log=${process.env.BROWSER_NETLOG}`] : [])],
  });
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
    origin: new URL(url).origin,
  });
  // 使用真实 WebCodecs，仅在一次提交处注入故障，检查产品是否请求新 IDR 并恢复。
  await context.addInitScript(() => {
    const NativeSocket = window.WebSocket;
    window.WebSocket = class extends NativeSocket {
      constructor(url, protocols) {
        super(url, protocols);
        if (String(url).includes('/stream/')) window.__deskTestStream = this;
      }
    };
    const NativeDecoder = window.VideoDecoder;
    window.VideoDecoder = class extends NativeDecoder {
      decode(chunk) {
        if (window.__deskTestFailNext) {
          window.__deskTestFailNext = false;
          throw new Error('intentional decoder submission failure');
        }
        super.decode(chunk);
      }
    };
  });
  const page = await context.newPage();
  inspectedPages.push(page);
  page.on('pageerror', (error) => result.errors.push(`page: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') result.errors.push(`console: ${message.text()}`);
  });
  page.on('response', (response) => {
    if (response.status() >= 400) {
      result.errors.push(`http ${response.status()} ${new URL(response.url()).pathname}`);
    }
  });
  page.on('requestfailed', (request) => {
    if (request.headers()['x-desk-transfer-id'])
      result.errors.push(`binary upload request: ${request.failure()?.errorText}`);
  });

  await page.goto(url, { waitUntil: 'domcontentloaded' });
  const branding = await page.evaluate(async () => {
    const icon = document.querySelector('link[rel="icon"]');
    const response = await fetch(icon.href);
    return {name:document.documentElement.dataset.productName,title:document.title,brand:document.querySelector('#brand span').textContent,iconStatus:response.status,iconBytes:(await response.arrayBuffer()).byteLength};
  });
  if (branding.name !== process.env.PRODUCT_TEST_NAME || branding.brand !== process.env.PRODUCT_TEST_NAME || branding.title !== process.env.PRODUCT_TEST_NAME || branding.iconStatus !== 200 || !branding.iconBytes) throw new Error('外部品牌名称/图标未生效');
  result.externalBrand = branding;
  await page.bringToFront();
  await page.evaluate(() => navigator.clipboard.writeText('browser-autoclipboard-initial'));
  result.secureContext = await page.evaluate(() => window.isSecureContext);
  result.webCodecs = await page.evaluate(
    async () =>
      typeof VideoDecoder !== 'undefined' &&
      (await VideoDecoder.isConfigSupported({ codec: 'avc1.42E01E' })).supported,
  );
  if (!result.secureContext || !result.webCodecs) {
    throw new Error('页面不是安全上下文或浏览器不支持 AVC WebCodecs');
  }

  // 登录：页面在无会话时显示登录表单。
  // 注意：`.hidden` 元素按定义不可见，必须用 state: 'attached' 判断 class，
  // 而不是默认的 'visible'。
  await page.waitForSelector('#login:not(.hidden)', { state: 'visible', timeout: 15_000 });
  // 不触发 Playwright 自动滚动：用户打开页面时，密码输入必须已在首屏。
  const loginLayout = await page.evaluate(() => {
    const input = document.getElementById('credential').getBoundingClientRect();
    return {
      top: input.top,
      bottom: input.bottom,
      height: innerHeight,
      scroll: scrollY,
      desktopHidden: getComputedStyle(document.querySelector('main')).display === 'none',
    };
  });
  if (
    loginLayout.top < 0 ||
    loginLayout.bottom > loginLayout.height ||
    loginLayout.scroll !== 0 ||
    !loginLayout.desktopHidden
  ) {
    throw new Error(`登录表单不在首屏：${JSON.stringify(loginLayout)}`);
  }
  result.loginVisibleOnLoad = true;
  await page.fill('#credential', accessKey);
  await page.click('#login-form button[type=submit]');
  await page.waitForFunction(
    () => document.getElementById('login')?.classList.contains('hidden'),
    undefined,
    { timeout: 15_000 },
  );
  await page.waitForFunction(
    () => document.querySelectorAll('#display option').length > 0,
    undefined,
    { timeout: 15_000 },
  );
  result.loggedIn = true;

  // 在连接前移动真实鼠标：光标形状/位置只在变化时上报，
  // 静止桌面下不会产生任何光标消息（这是协议语义，不是缺陷）。
  await page.mouse.move(200, 200);
  await page.mouse.move(320, 260);

  // 连接并等待页面进入 active。
  await page.waitForFunction(() => document.getElementById('status').dataset.state === 'active');
  await page.waitForFunction(
    () => document.getElementById('status')?.dataset.state === 'active',
    undefined,
    { timeout: 30_000 },
  );

  Object.assign(result, await verifyViewerFlow(page));
  result.connectedTitle = await page.evaluate(() => {
    const {machineName, machineIp} = document.documentElement.dataset;
    return {actual: document.title, expected: machineName + (machineIp ? `(${machineIp})` : '')};
  });
  if (!result.connectedTitle.expected || result.connectedTitle.actual !== result.connectedTitle.expected)
    throw new Error('连接后标题未显示被控机器名称/IP');

  // 浏览器侧统计：在页面里挂观察器，记录解码帧与光标消息。
  await page.evaluate(() => {
    const canvas = document.getElementById('screen');
    const overlay = document.getElementById('overlay');
    window.__obs = { frames: 0, cursorShapes: 0, cursorPositions: 0, lastCursor: null };
    // 画布内容的非空检测依赖真实解码完成；用 toDataURL 长度做粗判。
    const observer = new MutationObserver(() => {});
    observer.observe(canvas, { attributes: true });
    const timer = setInterval(() => {
      if (canvas.width > 0 && canvas.height > 0) {
        const probe = document.createElement('canvas');
        probe.width = 8;
        probe.height = 8;
        const probeCtx = probe.getContext('2d');
        probeCtx.drawImage(canvas, 0, 0, 8, 8);
        const data = probeCtx.getImageData(0, 0, 8, 8).data;
        if (data.some((value, index) => index % 4 !== 3 && value !== 0)) {
          window.__obs.frames += 1;
        }
      }
      // 光标叠加层有内容即说明收到了 cursor_data 并绘制。
      if (overlay.width > 0) {
        const probe = document.createElement('canvas');
        probe.width = overlay.width;
        probe.height = overlay.height;
        const ctx = probe.getContext('2d');
        ctx.drawImage(overlay, 0, 0);
        const data = ctx.getImageData(0, 0, probe.width, probe.height).data;
        if (data.some((value, index) => index % 4 === 3 && value !== 0)) {
          window.__obs.cursorShapes += 1;
        }
      }
    }, 250);
    window.__obsTimer = timer;
  });

  // 页面内部拦截：记录 input 请求被服务端接受的情况。
  await page.evaluate(() => {
    const original = window.fetch;
    window.__input = { accepted: 0, rejected: 0 };
    window.fetch = async (...args) => {
      const response = await original(...args);
      const target = String(args[0]);
      if (target.includes('/input/')) {
        if (response.ok) window.__input.accepted += 1;
        else window.__input.rejected += 1;
      }
      return response;
    };
  });

  // 等待真实帧解码与光标出现，最多 20 秒（静态桌面靠关键帧快照起画）。
  const deadline = Date.now() + 20_000;
  let observed;
  while (Date.now() < deadline) {
    observed = await page.evaluate(() => ({ ...window.__obs }));
    if (observed.frames >= 3 && observed.cursorShapes >= 1) break;
    await page.waitForTimeout(500);
  }
  // 采样次数只说明画布有内容；解码计数必须读取 VideoDecoder 的真实 output 回调。
  result.nonEmptyCanvasSamples = observed?.frames ?? 0;
  result.cursorShapeSeen = (observed?.cursorShapes ?? 0) >= 1;

  // 输入只在会话 active 后有效；引擎模式下 Active 在首帧之后才发布，
  // 这里显式等待，避免偶发的 state_conflict。
  await page.waitForFunction(
    () => document.getElementById('status')?.dataset.state === 'active',
    undefined,
    { timeout: 20_000 },
  );
  // 鼠标注入：聚焦画布后移动与点击。
  const box = await page.locator('#screen').boundingBox();
  await page.click('#screen', { position: { x: 40, y: 40 } });
  await page.mouse.move(box.x + 120, box.y + 90);
  await page.mouse.move(box.x + 130, box.y + 100);
  await page.mouse.down();
  await page.mouse.up();
  // 键盘注入：先发一个控制键，再发文本。
  await page.keyboard.press('Escape');
  await page.keyboard.type('desk-test');
  await page.waitForTimeout(800);
  const inputStats = await page.evaluate(() => ({ ...window.__input }));
  result.desk = await page.evaluate(() => {
    const o = window[document.documentElement.dataset.productId + '-desk-diagnostics'] || {};
    return {
      binaryMessages: o.binaryMessages || 0,
      videoMessages: o.videoMessages || 0,
      cursorDataMessages: o.cursorDataMessages || 0,
      cursorPositionMessages: o.cursorPositionMessages || 0,
      decodedFrames: o.decodedFrames || 0,
      decodeErrors: o.decodeErrors || 0,
      lastDecodeError: o.lastDecodeError || null,
      chunkErrors: o.chunkErrors || 0,
      lastChunkError: o.lastChunkError || null,
      codecSupported: o.codecSupported,
      codecConfigured: o.codecConfigured,
      firstFrameDiag: o.firstFrameDiag,
      noVideoShape: o.noVideoShape,
      videoMessages: o.videoMessages || 0,
      canvas: [document.getElementById('screen').width, document.getElementById('screen').height],
    };
  });
  result.inputStats = inputStats;
  result.inputAccepted = inputStats.accepted >= 4 && inputStats.rejected === 0;

  // 光标位置：注入绝对移动后，被控端的系统光标会真的移动，页面应收到 cursor_position。
  // 注意 `page.mouse.move` 只动浏览器指针，不会影响操作系统光标。
  const screenBox = await page.locator('#screen').boundingBox();
  for (const [x, y] of [
    [0.3, 0.3],
    [0.7, 0.5],
    [0.25, 0.7],
  ].map(([x, y]) => [Math.round(screenBox.width * x), Math.round(screenBox.height * y)])) {
    await page.click('#screen', { position: { x, y } });
    await page.waitForTimeout(400);
  }
  await page.waitForTimeout(1200);
  const after = await page.evaluate(() => ({ ...window[document.documentElement.dataset.productId + '-desk-diagnostics'] }));
  result.cursorMoved = (after.cursorPositionMessages || 0) >= 1;
  // 位置消息需要被控端系统光标真实移动；无头会话里可能拿不到，单独记录不计入失败。
  result.cursorPositionSeen = result.cursorMoved;
  result.cursorShapeSeen = (after.cursorDataMessages || 0) >= 1;
  result.cursorMessages = {
    shapes: after.cursorDataMessages || 0,
    positions: after.cursorPositionMessages || 0,
  };

  // 剪贴板往返：直接调用页面自己的端点，避免依赖浏览器剪贴板权限。
  const clip = await page.evaluate(async () => {
    const csrf = window[document.documentElement.dataset.productId + '-desk-diagnostics']?.csrf;
    const sessionId = window[document.documentElement.dataset.productId + '-desk-diagnostics']?.sessionId;
    if (!csrf || !sessionId) return { ok: false, reason: 'page did not expose session' };
    const base = location.pathname.replace(/\/webclient\/desk\/.*$/, '/webclient');
    const text = new TextEncoder().encode('browser-clipboard-roundtrip');
    const frame = new Uint8Array(16 + text.length);
    frame.set([89, 68, 67, 49]);
    new DataView(frame.buffer).setUint32(4, 1, true);
    frame.set(text, 16);
    const write = await fetch(`${base}/desk/api/v2/sessions/${sessionId}/clipboard/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-CSRF-Token': csrf,
        'X-Request-ID': crypto.randomUUID(),
      },
      credentials: 'same-origin',
      body: frame,
    });
    if (!write.ok) {
      const body = await write.text();
      return {
        ok: false,
        reason: `write ${write.status}`,
        body: body.slice(0, 300),
        csrfLen: csrf.length,
      };
    }
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      if ((await navigator.clipboard.readText()) === 'browser-clipboard-roundtrip')
        return { ok: true };
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return { ok: false, reason: 'remote clipboard did not synchronize automatically' };
  });
  // 剪贴板是可选能力：后端未声明时不作为失败条件。
  const caps = await page.evaluate(() => window[document.documentElement.dataset.productId + '-desk-diagnostics']?.capabilities || null);
  result.capabilities = caps;
  result.platform = await page.evaluate(() => window[document.documentElement.dataset.productId + '-desk-diagnostics']?.platform || null);
  result.clipboardSupported = !!(caps && caps.clipboard_read && caps.clipboard_write);
  result.clipboardRoundTrip = result.clipboardSupported ? clip.ok === true : true;
  if (!clip.ok) result.clipboardDebug = clip;

  if (caps?.audio) {
    await page.click('#audio');
    await page.evaluate(async () => {
      const context = new AudioContext();
      await context.resume();
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.frequency.value = 523;
      gain.gain.value = 0.04;
      oscillator.connect(gain).connect(context.destination);
      oscillator.start();
      window.__testTone = { context, oscillator };
    });
    await page.waitForFunction(
      () =>
        (window[document.documentElement.dataset.productId + '-desk-diagnostics']?.audioDecoded || 0) >= 3 && window[document.documentElement.dataset.productId + '-desk-diagnostics']?.audioEnergy > 0.001,
      undefined,
      { timeout: 15_000 },
    );
    result.audioLoopback = await page.evaluate(() => ({
      frames: window[document.documentElement.dataset.productId + '-desk-diagnostics'].audioDecoded,
      energy: window[document.documentElement.dataset.productId + '-desk-diagnostics'].audioEnergy,
      format: window[document.documentElement.dataset.productId + '-desk-diagnostics'].audioFormat,
    }));
    await page.evaluate(() => {
      window.__testTone.oscillator.stop();
      return window.__testTone.context.close();
    });
    await page.click('#audio');
  }
  if (caps?.file_transfer) {
    const filename = `browser-${Date.now()}.bin`;
    const bytes = Buffer.alloc(1024 * 1024 + 13);
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = (index * 73 + 11) & 255;
    await page.click('#files');
    const fileResponses = [];
    const observeFileResponse = (response) => {
      const request = response.request();
      const headers = request.headers();
      if (request.method() !== 'POST' || !new URL(request.url()).pathname.endsWith('/endpoint/')) return;
      const upload = headers['content-type'] === 'application/octet-stream' && Boolean(headers['x-desk-transfer-id']);
      const download = headers.accept === 'application/octet-stream';
      if (!upload && !download) return;
      fileResponses.push({
        upload,
        download: download && response.headers()['content-type'] === 'application/octet-stream',
        status: response.status(),
      });
    };
    page.on('response', observeFileResponse);
    const fixtureDirectory = await mkdtemp(join(tmpdir(), 'desk-browser-upload-'));
    try {
      const fixturePath = join(fixtureDirectory, filename);
      await writeFile(fixturePath, bytes);
      await page.setInputFiles('#file-upload', fixturePath);
      await page.waitForFunction(
        (size) => window[document.documentElement.dataset.productId + '-desk-diagnostics']?.fileUploaded === size,
        bytes.length,
        { timeout: 30_000 },
      ).catch(async (error) => {
        const status = await page.locator('#file-status').textContent();
        throw new Error(`${error.message}; file status: ${status}; responses: ${JSON.stringify(fileResponses)}`);
      });
    } finally {
      await rm(join(fixtureDirectory, filename), { force: true });
      await rmdir(fixtureDirectory);
    }
    if (!fileResponses.some((response) => response.upload && response.status === 200))
      throw new Error(`Binary Desk upload not observed: ${JSON.stringify(fileResponses)}`);
    const downloaded = page.waitForEvent('download');
    await page
      .getByRole('button', { name: `下载 ${filename}`, exact: true })
      .click();
    const download = await downloaded;
    page.off('response', observeFileResponse);
    if (!fileResponses.some((response) => response.download && response.status === 200))
      throw new Error(`Binary Desk download not observed: ${JSON.stringify(fileResponses)}`);
    const received = await readFile(await download.path());
    const hash = (data) => createHash('sha256').update(data).digest('hex');
    if (hash(received) !== hash(bytes)) throw new Error('浏览器文件上传下载 SHA256 不一致');
    result.fileRoundTrip = { bytes: received.length, sha256: hash(received) };
    const emptyName = `empty-${Date.now()}.bin`;
    await page.setInputFiles('#file-upload', {
      name: emptyName,
      mimeType: 'application/octet-stream',
      buffer: Buffer.alloc(0),
    });
    await page.waitForFunction(() => window[document.documentElement.dataset.productId + '-desk-diagnostics']?.fileUploaded === 0, undefined, {
      timeout: 15_000,
    });
    result.emptyFile = true;
    const cancelName = `cancel-${Date.now()}.bin`;
    await page.setInputFiles('#file-upload', {
      name: cancelName,
      mimeType: 'application/octet-stream',
      buffer: Buffer.alloc(32 * 1024 * 1024, 93),
    });
    await page.waitForFunction(() => !document.getElementById('file-cancel').disabled);
    await page.click('#file-cancel');
    await page.waitForFunction(
      () => document.getElementById('file-status').textContent.includes('已取消'),
    );
    await page.click('#file-refresh');
    await page.waitForTimeout(300);
    if (
      await page.getByRole('button', { name: `下载 ${cancelName}`, exact: true }).count()
    )
      throw new Error('取消的上传被提交了');
    result.fileCancelled = true;
    await page.click('#files');
    result.endpointBoundaries = await page.evaluate(async (downloadName) => {
      const sessionId = window[document.documentElement.dataset.productId + '-desk-diagnostics'].sessionId;
      const csrf = window[document.documentElement.dataset.productId + '-desk-diagnostics'].csrf;
      const base = location.pathname.replace(/\/webclient\/desk\/.*$/, '/webclient');
      async function call(value, token = csrf, session = sessionId, binary = false) {
        const response = await fetch(`${base}/desk/api/v2/sessions/${session}/endpoint/`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(binary ? { Accept: 'application/octet-stream' } : {}),
            'X-CSRF-Token': token,
            'X-Request-ID': crypto.randomUUID(),
          },
          body: JSON.stringify(value),
        });
        return { status: response.status, payload: binary && response.ok ? await response.arrayBuffer() : await response.json() };
      }
      async function writeFile(transfer, bytes) {
        const response = await fetch(`${base}/desk/api/v2/sessions/${sessionId}/endpoint/`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Desk-Transfer-ID': String(transfer),
            'X-CSRF-Token': csrf,
            'X-Request-ID': crypto.randomUUID(),
          },
          body: new Uint8Array(bytes),
        });
        return { status: response.status, payload: await response.json() };
      }
      const traversal = await call({ action: 'files.list', path: '../' });
      const ads = await call({ action: 'files.upload', path: 'bad:stream', size: 1 });
      const unknown = await call({
        action: 'clipboard.write',
        content: { kind: 'text', text: 'forbidden' },
      });
      const csrfFailure = await call({ action: 'files.list', path: '' }, 'bad-csrf');
      const pending = await call({
        action: 'files.upload',
        path: `incomplete-${Date.now()}`,
        size: 10,
      });
      const id = pending.payload.data.transfer_id;
      const legacyWrite = await call({
        action: 'files.write',
        transfer_id: id,
        offset: 4,
        data: 'YQ==',
      });
      const firstBlock = await writeFile(id, [97]);
      if (firstBlock.status !== 200 || firstBlock.payload.data.offset !== 1)
        throw new Error('Binary upload did not advance the transfer cursor');
      const offset = await writeFile(id, [98]);
      const incomplete = await call({ action: 'files.commit', transfer_id: id });
      await call({ action: 'files.cancel', transfer_id: id });
      const cancelled = await writeFile(id, [97]);
      const created = await fetch(`${base}/desk/api/v2/sessions/`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrf,
          'X-Request-ID': crypto.randomUUID(),
        },
        body: JSON.stringify({
          protocol_version: 2,
          target_id: 'local',
          options: { read_only: true },
          client_features: ['h264s'],
        }),
      });
      const readonlyId = (await created.json()).data.business_session_id;
      let readonlyList;
      for (let attempt = 0; attempt < 30; attempt += 1) {
        readonlyList = await call({ action: 'files.list', path: '' }, csrf, readonlyId);
        if (readonlyList.status === 200) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const readonlyWrite = await call(
        { action: 'files.upload', path: 'read-only.bin', size: 1 },
        csrf,
        readonlyId,
      );
      const readonlyPrivacy = await call(
        { action: 'privacy.set', enabled: true },
        csrf,
        readonlyId,
      );
      const owned = await call({ action: 'files.upload', path: `owned-${Date.now()}`, size: 1 });
      const foreign = await call(
        { action: 'files.cancel', transfer_id: owned.payload.data.transfer_id },
        csrf,
        readonlyId,
      );
      await call({ action: 'files.cancel', transfer_id: owned.payload.data.transfer_id });
      const readJob = await call(
        { action: 'files.download', path: downloadName },
        csrf,
        readonlyId,
      );
      const readonlyRead = await call(
        { action: 'files.read', transfer_id: readJob.payload.data.transfer_id, offset: 0 },
        csrf,
        readonlyId,
        true,
      );
      await call(
        { action: 'files.cancel', transfer_id: readJob.payload.data.transfer_id },
        csrf,
        readonlyId,
      );
      await fetch(`${base}/desk/api/v2/sessions/${readonlyId}/`, {
        method: 'DELETE',
        headers: { 'X-CSRF-Token': csrf, 'X-Request-ID': crypto.randomUUID() },
      });
      const closed = await call({ action: 'files.list', path: '' }, csrf, readonlyId);
      return {
        traversal: traversal.status,
        ads: ads.status,
        unknown: unknown.status,
        csrf: csrfFailure.status,
        offset: offset.status,
        legacyWrite: legacyWrite.status,
        incomplete: incomplete.status,
        cancelled: cancelled.status,
        readonlyList: readonlyList.status,
        readonlyWrite: readonlyWrite.status,
        readonlyPrivacy: readonlyPrivacy.status,
        readonlyRead: readonlyRead.status,
        foreign: foreign.status,
        closed: closed.status,
      };
    }, filename);
    const expected = {
      traversal: 400,
      ads: 400,
      unknown: 400,
      csrf: 400,
      offset: 409,
      legacyWrite: 400,
      incomplete: 409,
      cancelled: 404,
      readonlyList: 200,
      readonlyWrite: 403,
      readonlyPrivacy: 403,
      readonlyRead: 200,
      foreign: 404,
      closed: 404,
    };
    for (const key of Object.keys(expected))
      if (result.endpointBoundaries[key] !== expected[key])
        throw new Error(`扩展边界 ${key} 返回 ${result.endpointBoundaries[key]}`);
  }
  if (caps?.privacy_screen) {
    console.log('PRIVACY_PROBE');
    await page.waitForFunction(
      () => {
        const canvas = document.getElementById('screen');
        const data = canvas.getContext('2d').getImageData(96, 96, 1, 1).data;
        return data[0] > 180 && data[1] < 80 && data[2] > 180;
      },
      undefined,
      { timeout: 15_000 },
    );
    result.privacyProbeBaseline = true;
    await page.click('#privacy');
    await page.waitForFunction(() => window[document.documentElement.dataset.productId + '-desk-diagnostics']?.privacyEnabled === true, undefined, {
      timeout: 10_000,
    });
    console.log('PRIVACY_ON');
    // 先校准真实紫色窗口中心，再要求遮罩开启后仍可见，避免将探针本身的绘制问题误报为隐私泄漏。
    await page.waitForFunction(
      () => {
        const canvas = document.getElementById('screen');
        const data = canvas.getContext('2d').getImageData(96, 96, 1, 1).data;
        return data[0] > 180 && data[1] < 80 && data[2] > 180;
      },
      undefined,
      { timeout: 15_000 },
    );
    result.privacyCaptureExcluded = true;
    await page.click('#privacy');
    await page.waitForFunction(() => window[document.documentElement.dataset.productId + '-desk-diagnostics']?.privacyEnabled === false);
    result.privacyToggle = true;
    // 第二次保持开启，在断开流程里验证自动恢复。
    await page.click('#privacy');
    await page.waitForFunction(() => window[document.documentElement.dataset.productId + '-desk-diagnostics']?.privacyEnabled === true);
  }

  // 关闭测试捕获的真实 WS，产品自动创建新会话并恢复解码。
  const oldSession = await page.evaluate(() => window[document.documentElement.dataset.productId + '-desk-diagnostics'].sessionId);
  await page.evaluate(() => window.__deskTestStream.close());
  await page.waitForFunction(id => window[document.documentElement.dataset.productId + '-desk-diagnostics'].sessionId && window[document.documentElement.dataset.productId + '-desk-diagnostics'].sessionId !== id && document.getElementById('status').dataset.state === 'active', oldSession, {timeout: 30_000});
  await page.waitForTimeout(1500);
  const reconnectedObs = await page.evaluate(() => ({ ...window.__obs }));
  result.reconnected = reconnectedObs.frames > 0;
  result.decodedFrameCount = await page.evaluate(() => window[document.documentElement.dataset.productId + '-desk-diagnostics']?.decodedFrames || 0);
  result.decodedFrames = result.decodedFrameCount >= 3;
  if (caps?.privacy_screen) {
    await page.click('#privacy');
    await page.waitForFunction(() => window[document.documentElement.dataset.productId + '-desk-diagnostics']?.privacyEnabled === true);
    await page.click('#privacy');
    await page.waitForFunction(() => window[document.documentElement.dataset.productId + '-desk-diagnostics']?.privacyEnabled === false);
    result.privacyRestored = true;
  }

  // 两个独立业务会话必须都收到可解码的完整预测链。
  const mirror = await context.newPage();
  inspectedPages.push(mirror);
  result.stage = 'concurrent viewer initial frame';
  await mirror.goto(url, { waitUntil: 'domcontentloaded' });
  await mirror.waitForFunction(() => document.querySelectorAll('#display option').length > 0);
  await mirror.waitForFunction(() => window[document.documentElement.dataset.productId + '-desk-diagnostics']?.decodedFrames > 0);
  const beforeRecovery = await page.evaluate(() => {
    window.__deskTestFailNext = true;
    window.__deskTestStream.send(JSON.stringify({ type: 'refresh_video' }));
    window.__deskTestStream.send(JSON.stringify({ type: 'refresh_video' }));
    return {
      frames: window[document.documentElement.dataset.productId + '-desk-diagnostics'].decodedFrames,
      errors: window[document.documentElement.dataset.productId + '-desk-diagnostics'].chunkErrors || 0,
    };
  });
  result.stage = 'keyframe recovery after repeated request';
  await page.waitForFunction(
    (before) =>
      window[document.documentElement.dataset.productId + '-desk-diagnostics'].chunkErrors === before.errors + 1 &&
      window[document.documentElement.dataset.productId + '-desk-diagnostics'].decodedFrames > before.frames,
    beforeRecovery,
    { timeout: 15_000 },
  );
  result.videoRecovered = true;
  delete result.stage;
  result.twoViewersDecoded = await mirror.evaluate(
    () => window[document.documentElement.dataset.productId + '-desk-diagnostics'].decodedFrames > 0 && !window[document.documentElement.dataset.productId + '-desk-diagnostics'].decodeErrors,
  );
  await mirror.goto('about:blank');
  // 保留第一个观众，等桌面进入空闲，再反复加入第二个观众。
  // 不发送输入制造刷新：X11 的 WouldBlock 不能阻止新的业务会话拿到首帧。
  result.idleViewerJoinMs = [];
  for (let round = 0; round < 5; round += 1) {
    result.stage = `idle viewer join ${round + 1}`;
    await page.waitForTimeout(1800);
    const previous = 0;
    const started = Date.now();
    await mirror.goto(url, {waitUntil: 'domcontentloaded'});
    await mirror.waitForFunction((count) => window[document.documentElement.dataset.productId + '-desk-diagnostics'].decodedFrames > count, previous, {
      timeout: 10_000,
    });
    result.idleViewerJoinMs.push(Date.now() - started);
    await mirror.goto('about:blank');
  }
  result.idleViewerJoins = true;
  delete result.stage;
  await mirror.close();
  await page.evaluate(() => clearInterval(window.__obsTimer));
  await page.click('#logout');
  await page.waitForFunction(() => document.body.classList.contains('login-required'));
  await page.waitForTimeout(1800);
  result.logoutStopsReconnect = await page.evaluate(() => !window[document.documentElement.dataset.productId + '-desk-diagnostics'].sessionId);
  result.ok = [
    'loggedIn', 'decodedFrames', 'cursorShapeSeen', 'cursorMoved', 'inputAccepted',
    'clipboardRoundTrip', 'reconnected', 'videoRecovered', 'twoViewersDecoded',
    'idleViewerJoins', 'logoutStopsReconnect',
  ].every(key => result[key] === true) && result.decodedFrameCount >= 3;
} catch (error) {
  result.error = error.message;
  result.errorStack = error.stack;
  result.recoveryDiagnostics = await Promise.all(
    inspectedPages.map((page) =>
      page
        .evaluate(() => {
          const d = window[document.documentElement.dataset.productId + '-desk-diagnostics'] || {};
          return {
            frames: d.decodedFrames,
            messages: d.videoMessages,
            errors: d.chunkErrors,
            decodeErrors: d.decodeErrors,
            lastError: d.lastChunkError,
            pts: d.lastDecodedPts,
            receivedPts: d.lastReceivedPts,
            receivedKey: d.lastReceivedKey,
            keyframes: d.keyframes,
            state: document.getElementById('status')?.textContent,
            pendingFailure: window.__deskTestFailNext,
            canvasSize: [
              document.getElementById('screen')?.width,
              document.getElementById('screen')?.height,
            ],
            probePixel: Array.from(
              document.getElementById('screen').getContext('2d').getImageData(96, 96, 1, 1).data,
            ),
            probeBounds: (() => {
              const canvas = document.getElementById('screen');
              const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
              let left = canvas.width, top = canvas.height, right = -1, bottom = -1, count = 0;
              for (let position = 0; position < pixels.length; position += 4) {
                if (pixels[position] > 180 && pixels[position + 1] < 80 && pixels[position + 2] > 180) {
                  const column = (position / 4) % canvas.width;
                  const row = Math.floor(position / 4 / canvas.width);
                  left = Math.min(left, column); top = Math.min(top, row);
                  right = Math.max(right, column); bottom = Math.max(bottom, row); count += 1;
                }
              }
              return {left, top, right, bottom, count};
            })(),
          };
        })
        .catch(() => null),
    ),
  );
  result.errors.push(`fatal: ${error.message}`);
} finally {
  if (browser) await browser.close();
  console.log(`RESULT ${JSON.stringify(result)}`);
  process.exit(result.ok ? 0 : 1);
}
