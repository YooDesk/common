// 已部署业务矩阵：实际页面、受授权链路及协议数据，不访问目标LAN HTTP入口。
import { productID } from './product-id.mjs';
import { readFileSync, appendFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { createHash, randomUUID } from 'node:crypto';
import { waitForViewerTransport } from './edge-lab-transport-ready.mjs';
import { installBusinessHTTPTrace } from './edge-lab-business-http.mjs';

const config = JSON.parse(readFileSync(0, 'utf8'));
const sessionPrefix = `/${productID}/api/v2/sessions/`;
const results = [];
// 容量模式在全部业务完成握手后统一保持；任一失败不能被其他成功会话掩盖。
let prepared = 0;
let jointFailed = false;
let releaseHold;
const allPrepared = new Promise((resolve) => {
  releaseHold = resolve;
});
const concurrency = config.concurrency || 1;
let nextCase = 0;
let nextStart = Date.now();
const holdSamples = [];
const desktopObservers = new Map();
const pointerQueues = new Map();
let browserInputTail = Promise.resolve();
let jointHoldStartedAt = 0;
// Chromium共享输入焦点；仅串行测试端UI操作，独立上下文的网络/业务会话持续并发。
async function withBrowserInput(page, action) {
  const previous = browserInputTail;
  let release;
  browserInputTail = new Promise((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    if (config.hold_seconds && jointFailed) throw new Error('joint_peer_failed');
    await page.bringToFront();
    return await action();
  } finally {
    release();
  }
}
let finishedHolding = 0;
let releaseFinished;
const allFinished = new Promise((resolve) => {
  releaseFinished = resolve;
});

// 坐标只来自后端RustDesk消息；不依赖可被系统隐藏的光标图形，也不读取整幅图像。
async function cursorSample(frame) {
  return frame.evaluate(() => {
    const canvas = document.querySelector('#screen');
    if (!canvas) throw new Error('remote_cursor_observer_missing');
    return {
      width: canvas.width,
      height: canvas.height,
      messages: window[document.documentElement.dataset.productId + '-desk-diagnostics']?.cursorPositionMessages || 0,
      position: window[document.documentElement.dataset.productId + '-desk-diagnostics']?.lastCursorPosition || null,
      read_only: window[document.documentElement.dataset.productId + '-desk-diagnostics']?.readOnly,
      mode_pending: window[document.documentElement.dataset.productId + '-desk-diagnostics']?.modePending,
    };
  });
}

async function verifyPointer(item, page, view, result) {
  const previous = pointerQueues.get(item.target) || Promise.resolve();
  let unlock;
  pointerQueues.set(
    item.target,
    new Promise((resolve) => {
      unlock = resolve;
    }),
  );
  await previous;
  try {
    const observers = desktopObservers.get(item.target) || [];
    const observer = observers.find((frame) => frame !== view);
    if (!observer) throw new Error('remote_cursor_observer_missing');
    const before = await cursorSample(observer);
    const display = { width: before.width, height: before.height };
    const fx = (before.position?.x ?? display.width / 2) < display.width / 2 ? 0.7 : 0.25;
    const fy = (before.position?.y ?? display.height / 2) < display.height / 2 ? 0.65 : 0.3;
    const selector = { desk: '#screen', vnc: '#stage canvas', rdp: '#rdp-screen' }[item.protocol];
    const canvas = view.locator(selector);
    const dimensions = await canvas.evaluate((c) => ({ width: c.width, height: c.height }));
    const diagnostic = { protocol: item.protocol, before, display, dimensions };
    (result.pointer_attempts ||= []).push(diagnostic);
    if (dimensions.width !== display.width || dimensions.height !== display.height)
      throw new Error('input_observer_display_mismatch');
    const expected = { x: Math.round(fx * display.width), y: Math.round(fy * display.height) };
    const bounds = await canvas.boundingBox();
    // 多浏览器控制同一实际桌面时，另一页面移动OS光标不会移动本页的浏览器指针。
    // 先走一个不同位置，确保每次探针都产生真正的浏览器mousemove，再核对后端反馈。
    await page.mouse.move(bounds.x + (1 - fx) * bounds.width, bounds.y + (1 - fy) * bounds.height);
    // 留出实际系统光标采样时间，避免两次瞬间跳转被合并成与起点相同的位置。
    await page.waitForTimeout(150);
    diagnostic.intermediate = await cursorSample(observer);
    await page.mouse.move(bounds.x + fx * bounds.width, bounds.y + fy * bounds.height);
    const until = Date.now() + 4000;
    let after;
    do {
      after = await cursorSample(observer);
      diagnostic.after = after;
      if (
        after.messages > before.messages &&
        after.position &&
        Math.abs(after.position.x - expected.x) <= 64 &&
        Math.abs(after.position.y - expected.y) <= 64
      )
        break;
      if (Date.now() >= until) throw new Error('remote_pointer_feedback_missing');
      await page.waitForTimeout(100);
    } while (true);
    result.input_feedback_verified = true;
    (result.pointer_feedback ||= []).push({ at: Date.now(), expected, observed: after });
  } finally {
    unlock();
  }
}
let releaseRDP;
const rdpEstablished = new Promise((resolve) => {
  releaseRDP = resolve;
});
const browser = await chromium.launch({
  channel: 'chromium',
  headless: true,
  args: config.spki?.length
    ? [`--ignore-certificate-errors-spki-list=${config.spki.join(',')}`]
    : [],
});
try {
  const runCase = async (item) => {
    const started = Date.now();
    const result = { ...item, passed: false, phase: 'navigation', errors: [] };
    result.traffic = { websocket_payload_sent: 0, websocket_payload_received: 0 };
    const target = {
      ...config.targets[item.target],
      ...(item.device_id ? { device_id: item.device_id } : {}),
    };
    const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    await context.addInitScript(() => {
      const dispatch = EventTarget.prototype.dispatchEvent;
      window.__labBusinessCloses = [];
      window.__labTerminalEvents = [];
      window.__labTerminalOutputFlags = [];
      EventTarget.prototype.dispatchEvent = function (event) {
        if (
          event.type === 'message' &&
          typeof this.url === 'string' &&
          (event.data instanceof ArrayBuffer || ArrayBuffer.isView(event.data))
        ) {
          const path = new URL(this.url, location.href).pathname;
          if (path.includes('/webclient/ssh/') && path.endsWith('/stream/')) {
            const text = new TextDecoder().decode(event.data);
            for (const flag of [
              'fork',
              'Resource temporarily unavailable',
              'Cannot allocate memory',
              'Too many open files',
              'Permission denied',
              'maximum',
              'limit',
              'error',
              'Error',
              'failed',
              'Failed',
              'bash',
              'sh:',
            ])
              if (text.includes(flag) && !window.__labTerminalOutputFlags.includes(flag))
                window.__labTerminalOutputFlags.push(flag);
          }
        }
        // 仅保留固定终端控制消息，不采集终端输出、输入或任意服务端文本。
        if (
          event.type === 'message' &&
          typeof event.data === 'string' &&
          typeof this.url === 'string' &&
          window.__labTerminalEvents.length < 20
        ) {
          const path = new URL(this.url, location.href).pathname;
          if (path.includes('/webclient/ssh/') && path.endsWith('/stream/')) {
            try {
              const value = JSON.parse(event.data);
              const known = [
                'SSH connection closed',
                'terminal channel rejected',
                'PTY request failed',
                'PTY rejected',
                'shell request failed',
                'shell rejected',
                'terminal request timed out',
                'terminal setup timed out',
              ];
              if (
                value.type === 'terminal.error' ||
                value.type === 'terminal.ready' ||
                value.type === 'terminal.exit'
              )
                window.__labTerminalEvents.push({
                  at: Date.now(),
                  type: value.type,
                  message: known.includes(value.message) ? value.message : undefined,
                  exit_code: Number.isInteger(value.exit_code) ? value.exit_code : undefined,
                });
            } catch {}
          }
        }
        if (event.type === 'close' && typeof this.url === 'string') {
          const path = new URL(this.url, location.href).pathname;
          if (path.includes('/webclient/') && window.__labBusinessCloses.length < 20)
            window.__labBusinessCloses.push({
              at: Date.now(),
              channel: path.endsWith('/events/') ? 'events' : 'stream',
              code: event.code,
              reason: /^[A-Za-z_ ]{0,64}$/.test(event.reason || '') ? event.reason : 'other',
              clean: event.wasClean,
            });
        }
        return Reflect.apply(dispatch, this, [event]);
      };
      const Native = window.RTCPeerConnection;
      window.__labPeerConnections = [];
      window.RTCPeerConnection = class extends Native {
        constructor(...args) {
          super(...args);
          this.__labStates = [];
          this.__labCandidates = [];
          window.__labPeerConnections.push(this);
          this.addEventListener('icecandidate', ({ candidate }) => {
            if (candidate)
              this.__labCandidates.push({
                type: candidate.type,
                protocol: candidate.protocol,
                address: candidate.address,
                port: candidate.port,
              });
          });
          this.addEventListener('iceconnectionstatechange', () =>
            this.__labStates.push(this.iceConnectionState),
          );
        }
      };
    });
    const page = await context.newPage();
    page.setDefaultTimeout(25000);
    const redact = (value) => {
      let text = String(value || '').replace(/\?[^\s)]+/g, '?[redacted]');
      for (const secret of [
        target.access_password,
        target.rdp_password,
        target.ssh_passphrase,
        target.vnc_password,
        target.ssh_key,
      ].filter(Boolean))
        text = text.replaceAll(secret, '[redacted]');
      return text.slice(0, 1500);
    };
    page.on('pageerror', (error) =>
      result.errors.push({
        name: error.name,
        message: redact(error.message),
        stack: redact(error.stack),
      }),
    );
    result.http_failures = [];
    result.failed_requests = [];
    // 页面与业务授权分开记录，只保留固定端点、相对时间和状态，不保存凭据或SID。
    result.authorization_timeline = [];
    const authorizationStarted = Date.now();
    const authorizationRequests = new WeakMap();
    const authorizationEndpoint = (request) => {
      const path = new URL(request.url()).pathname;
      if (path === `/${productID}/transport/session/`) return 'session';
      if (path === `/${productID}/transport/keepalive/`) return 'keepalive';
      return undefined;
    };
    page.on('request', (request) => {
      if (authorizationEndpoint(request)) authorizationRequests.set(request, Date.now());
    });
    page.on('requestfailed', (request) => {
      if (result.failed_requests.length >= 30) return;
      const code = request.failure()?.errorText || '';
      result.failed_requests.push({
        path: new URL(request.url()).pathname,
        code: /^net::ERR_[A-Z_]+$/.test(code) ? code : 'network_request_failed',
      });
    });
    const httpDiagnostics = [];
    const viewerGrants = [];
    page.on('response', (response) => {
      const request = response.request();
      const endpoint = authorizationEndpoint(request);
      const path = new URL(request.url()).pathname;
      const grantUpdate = path.startsWith(sessionPrefix)
        ? /^[^/]+\/(negotiate|renew)\/$/.exec(path.slice(sessionPrefix.length))?.[1]
        : undefined;
      const grantSource =
        endpoint === 'session' && response.status() === 201 ? 'initial' : grantUpdate;
      if (grantSource && request.method() === 'POST' && response.ok()) {
        const observedAt = Date.now();
        viewerGrants.push(
          response
            .json()
            .then((body) => {
              const token =
                grantSource === 'initial' ? body?.data?.session?.grant : body?.data?.grant;
              if (
                typeof token !== 'string' ||
                token.length > 16384 ||
                token.split('.').length !== 3
              )
                throw new Error('viewer_grant_missing');
              const claims = JSON.parse(
                Buffer.from(token.split('.')[1], 'base64url').toString('utf8'),
              );
              const rate = claims.viewer_rate;
              const validRate = (value) =>
                Number.isInteger(value) && value >= 0 && value <= 1250000000;
              if (
                claims.aud !== 'raccess-session-v3' ||
                typeof claims.session_id !== 'string' ||
                !rate ||
                rate.v !== 1 ||
                Object.keys(rate).length !== 3 ||
                !validRate(rate.from_viewer_bytes_per_second) ||
                !validRate(rate.to_viewer_bytes_per_second)
              )
                throw new Error('viewer_rate_snapshot_invalid');
              return {
                rate,
                source: grantSource,
                observedAt,
                leaseVersion: claims.lease_version,
                identity_digest: createHash('sha256').update(claims.session_id).digest('hex'),
              };
            })
            .catch(() => null),
        );
      }
      if (endpoint && result.authorization_timeline.length < 256) {
        const now = Date.now();
        result.authorization_timeline.push({
          endpoint,
          method: request.method(),
          status: response.status(),
          at_ms: now - authorizationStarted,
          duration_ms: now - (authorizationRequests.get(request) ?? now),
        });
      }
      if (response.status() >= 400 && result.http_failures.length < 30) {
        const failure = {
          path: new URL(response.url()).pathname,
          status: response.status(),
          method: response.request().method(),
          content_type: response.headers()['content-type'],
        };
        result.http_failures.push(failure);
        httpDiagnostics.push(
          response
            .text()
            .then((text) => {
              try {
                const body = JSON.parse(text);
                const code =
                  typeof body.error === 'string' ? body.error : body.error?.code || body.code;
                if (typeof code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(code))
                  failure.code = code;
                failure.body_keys = Object.keys(body);
              } catch {
                const clean = text.trim();
                if (/^[A-Za-z0-9 _.,:'()-]{1,128}$/.test(clean)) failure.message = clean;
              }
            })
            .catch(() => {}),
        );
      }
    });
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (config.forbidden_http_origins.includes(url.origin)) result.direct_http_bypass = true;
    });
    page.on('websocket', (socket) => {
      socket.on('framesent', ({ payload }) => {
        result.traffic.websocket_payload_sent += Buffer.byteLength(payload);
      });
      socket.on('framereceived', ({ payload }) => {
        result.traffic.websocket_payload_received += Buffer.byteLength(payload);
      });
      const url = new URL(socket.url());
      const origin = url.origin.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:');
      if (config.forbidden_http_origins.includes(origin)) result.direct_http_bypass = true;
      if (url.pathname.endsWith('/signal/')) {
        result.signal_events ||= [];
        for (const [event, direction] of [
          ['framesent', 'out'],
          ['framereceived', 'in'],
        ]) {
          socket.on(event, ({ payload }) => {
            try {
              const message = JSON.parse(payload.toString());
              if (
                typeof message.type === 'string' &&
                /^[A-Za-z0-9_.-]{1,64}$/.test(message.type) &&
                result.signal_events.length < 80
              ) {
                const value = { direction, type: message.type, ms: Date.now() - started };
                const code = message.payload?.code || message.error?.code;
                if (typeof code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(code))
                  value.code = code;
                result.signal_events.push(value);
              }
            } catch {
              /* 二进制业务数据不记录。 */
            }
          });
        }
      }
    });
    let view;
    try {
      if (config.hold_seconds && jointFailed) throw new Error('joint_prepare_failed');
      // 单台Windows后端只有一个交互RDP桌面；先完成RDP登录，再创建跟随该会话的Desk。
      if (config.rdp_first && item.target === 'windows' && item.protocol !== 'rdp') {
        if (!(await rdpEstablished)) throw new Error('RDP_prerequisite_failed');
      }
      const url = new URL(
        `/${productID}/webclient/${item.protocol}/`,
        config.origins[item.ingress],
      );
      url.search = new URLSearchParams({
        device_id: target.device_id,
        guest: '1',
        transport: item.transport,
        viewer: '1',
      }).toString();
      const response = await page.goto(url.href);
      result.navigation_status = response?.status();
      if (!response?.ok()) throw new Error('viewer_navigation_rejected');
      const deadline = Date.now() + 35000;
      while (!view && Date.now() < deadline) {
        for (const frame of page.frames()) {
          if (await frame.locator('#login-form[data-ready="1"]').count()) {
            view = frame;
            break;
          }
        }
        if (!view) await page.waitForTimeout(100);
      }
      if (!view) throw new Error('viewer_business_page_missing');
      result.phase = 'business_access';
      await withBrowserInput(page, async () => {
        await view.locator('#credential').fill(target.access_password);
        await view.locator('#login-form button[type=submit]').click();
      });
      result.phase = 'selected_transport';
      const selected = await waitForViewerTransport(view);
      if (selected.path !== item.transport || selected.attempts.length !== 1)
        throw new Error('selected_transport_mismatch');
      if (
        item.transport === 'turn' &&
        (selected.pair.local !== 'relay' || selected.pair.remote !== 'relay')
      )
        throw new Error('TURN_pair_missing');
      if (
        item.transport === 'stun' &&
        (selected.pair.local === 'relay' || selected.pair.remote === 'relay')
      )
        throw new Error('unexpected_relay');
      if (item.transport === 'websocket' && selected.pair.local !== 'websocket')
        throw new Error('WebSocket_pair_missing');
      result.transport_state = selected;
      result.local_candidates = await view.evaluate(() =>
        (window.__labPeerConnections || []).flatMap((pc) => pc.__labCandidates),
      );
      await installBusinessHTTPTrace(view);
      result.phase = item.protocol + '_business_data';
      if (item.protocol === 'ssh') {
        await withBrowserInput(page, async () => {
          result.phase = 'ssh_host_connect';
          await view.locator('#hosts .host-connect').first().waitFor();
          const automatic = await view.evaluate(
            () =>
              new URLSearchParams(window[`${document.documentElement.dataset.productId}-viewer`]?.query ?? location.search).get(
                'gateway',
              ) === '1' && document.querySelectorAll('#hosts .host-connect').length === 1,
          );
          // SSH产品在远程单目标页自动建会话；重复点击会与已打开的认证模态框争抢。
          if (!automatic) await view.locator('#hosts .host-connect').first().click();
          result.phase = 'ssh_challenge';
          await view.locator('#ssh-challenge[open]').waitFor();
          if (!(await view.locator('#credential-fields').isVisible())) {
            const description = await view.locator('#challenge-description').textContent();
            if (description.split('\n')[1] !== target.ssh_host_key)
              throw new Error('SSH_host_key_mismatch');
            result.phase = 'ssh_host_key_accept';
            await view.locator('#challenge-submit').click();
            await view.waitForFunction(
              () =>
                document.querySelector('#ssh-challenge').open &&
                !document.querySelector('#credential-fields').hidden,
            );
          }
          result.phase = 'ssh_credentials';
          await view.locator('#auth-method').selectOption('private_key');
          await view.locator('#private-key').fill(target.ssh_key);
          await view.locator('#key-passphrase').fill(target.ssh_passphrase);
          result.phase = 'ssh_credentials_submit';
          await view.locator('#challenge-submit').click();
          await view.waitForFunction(() => {
            const trace = (window.__labSSHActiveWait ||= {
              started_at: Date.now(),
              polls: 0,
              changes: [],
            });
            trace.polls++;
            trace.last_at = Date.now();
            const state = document.querySelector('#status').dataset.state;
            if (trace.changes.at(-1)?.state !== state && trace.changes.length < 20)
              trace.changes.push({
                at: Date.now(),
                state: ['active', 'failed', 'connecting', ''].includes(state) ? state : 'other',
              });
            return state === 'active';
          });
          const marker = `${productID}_` + randomUUID().replaceAll('-', '');
          const encoded = [...Buffer.from(marker + '\n')]
            .map((v) => '\\x' + v.toString(16).padStart(2, '0'))
            .join('');
          const command =
            item.target === 'windows'
              ? 'powershell -NoProfile -Command "Write-Output ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(\'' +
                Buffer.from(marker).toString('base64') +
                '\')))"'
              : "printf '" + encoded + "'";
          await view.locator('.terminal-pane:not([hidden]) .xterm-helper-textarea').focus();
          await page.keyboard.insertText(command);
          await page.keyboard.press('Enter');
          await view.waitForFunction(
            (value) => document.querySelector('#terminals').textContent.includes(value),
            marker,
          );
          result.command_output_verified = true;
        });
      } else {
        await withBrowserInput(page, async () => {
          if (item.protocol === 'vnc') {
            await view.locator('#vnc-auth[open]').waitFor();
            await view.locator('#vnc-password').fill(target.vnc_password);
            await view.locator('#vnc-auth-form button[type=submit]').click();
          }
          if (item.protocol === 'rdp') {
            await view.locator('#toolbar-reveal').hover();
            await view.locator('#toolbar').hover();
            await view.locator('#connect').click();
            await view.locator('#rdp-username').fill(target.rdp_username);
            await view.locator('#rdp-password').fill(target.rdp_password);
            await view.locator('#rdp-credentials-form button[type=submit]').click();
          }
        });
        const selector = { desk: '#screen', vnc: '#stage canvas', rdp: '#rdp-screen' }[
          item.protocol
        ];
        await view.waitForFunction(
          ({ selector, protocol }) => {
            const canvas = document.querySelector(selector);
            if (!canvas?.width || document.querySelector('#status').dataset.state !== 'active')
              return false;
            if (protocol === 'desk' && window[document.documentElement.dataset.productId + '-desk-diagnostics']?.decodedFrames < 2) return false;
            const bytes = canvas
              .getContext('2d')
              .getImageData(0, 0, canvas.width, canvas.height).data;
            let colored = 0;
            for (let i = 0; i < bytes.length; i += 4 * 97)
              if (bytes[i] || bytes[i + 1] || bytes[i + 2]) colored++;
            return colored > 100;
          },
          { selector, protocol: item.protocol },
          { timeout: 60000 },
        );
        result.canvas = await view
          .locator(selector)
          .evaluate((canvas) => ({ width: canvas.width, height: canvas.height }));
        if (
          item.protocol === 'rdp' &&
          (await view.locator('#rdp-certificate').evaluate((dialog) => dialog.open))
        )
          throw new Error('unexpected_RDP_certificate_prompt');
        result.business_pixels_verified = true;
        if (item.protocol === 'desk') {
          const observers = desktopObservers.get(item.target) || [];
          observers.push(view);
          desktopObservers.set(item.target, observers);
        }
      }
      if (result.direct_http_bypass) throw new Error('target_HTTP_bypassed_gateway');
      if (item.protocol === 'rdp') releaseRDP(true);
      if (config.hold_seconds) {
        result.phase = 'joint_hold';
        result.business_socket_closes_at_ready = await view.evaluate(
          () => window.__labBusinessCloses.length,
        );
        prepared++;
        result.ready_at = Date.now();
        if (config.progress_file)
          appendFileSync(
            config.progress_file + '.ready.jsonl',
            JSON.stringify({
              at: result.ready_at,
              prepared,
              required: config.cases.length,
              device_id: target.device_id,
              target: item.target,
              protocol: item.protocol,
              transport: item.transport,
            }) + '\n',
          );
        if (prepared === config.cases.length) {
          jointHoldStartedAt = Date.now();
          releaseHold();
        }
        let deadlineTimer;
        try {
          await Promise.race([
            allPrepared,
            new Promise((_, reject) => {
              deadlineTimer = setTimeout(
                () => reject(new Error('joint_prepare_timeout')),
                config.prepare_timeout_ms || 600000,
              );
            }),
          ]);
        } finally {
          clearTimeout(deadlineTimer);
        }
        if (jointFailed) throw new Error('joint_prepare_failed');
        result.joint_hold_started_at = jointHoldStartedAt;
        const until = jointHoldStartedAt + config.hold_seconds * 1000;
        while (Date.now() < until) {
          const state = await view.evaluate(async () => ({
            business: document.querySelector('#status')?.dataset.state,
            transport: (await window[`${document.documentElement.dataset.productId}-transport-ready`]).state,
            decoded: window[document.documentElement.dataset.productId + '-desk-diagnostics']?.decodedFrames,
            transportLive: document.documentElement.dataset.transportState,
            businessSocketCloses: window.__labBusinessCloses.length,
          }));
          if (state.business !== 'active') throw new Error('business_closed_during_joint_hold');
          if (state.transport.path !== item.transport)
            throw new Error('transport_changed_during_joint_hold');
          if (state.transportLive !== 'connected')
            throw new Error('transport_closed_during_joint_hold');
          if (state.businessSocketCloses !== result.business_socket_closes_at_ready)
            throw new Error('business_socket_closed_during_joint_hold');
          if (item.protocol === 'ssh') {
            await withBrowserInput(page, async () => {
              const marker = 'HOLD_' + randomUUID().replaceAll('-', '');
              const command =
                item.target === 'windows'
                  ? 'powershell -NoProfile -Command "Write-Output ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(\'' +
                    Buffer.from(marker).toString('base64') +
                    '\')))"'
                  : "printf '" +
                    [...Buffer.from(marker + '\n')]
                      .map((v) => '\\x' + v.toString(16).padStart(2, '0'))
                      .join('') +
                    "'";
              await view.locator('.terminal-pane:not([hidden]) .xterm-helper-textarea').focus();
              await page.keyboard.insertText(command);
              await page.keyboard.press('Enter');
              await view.waitForFunction(
                (value) => document.querySelector('#terminals').textContent.includes(value),
                marker,
              );
              result.input_feedback_verified = true;
            });
          } else if (config.input_feedback) {
            await withBrowserInput(page, () => verifyPointer(item, page, view, result));
          }
          holdSamples.push({
            device_id: target.device_id,
            protocol: item.protocol,
            transport: item.transport,
            at: Date.now(),
            business: state.business,
            decoded: state.decoded,
          });
          await page.waitForTimeout(5000);
        }
        result.joint_hold_ms = Date.now() - (until - config.hold_seconds * 1000);
        result.joint_hold_ended_at = Date.now();
        finishedHolding++;
        if (finishedHolding === config.cases.length) releaseFinished();
        await allFinished;
      }
      const snapshots = await Promise.all(viewerGrants);
      if (
        snapshots.some((value) => !value) ||
        !snapshots.some((value) => value.source === 'initial')
      )
        throw new Error('viewer_rate_snapshot_unverified');
      const first = snapshots.find((value) => value.source === 'initial');
      if (
        snapshots.some(
          (value) =>
            value.identity_digest !== first.identity_digest ||
            value.rate.from_viewer_bytes_per_second !== first.rate.from_viewer_bytes_per_second ||
            value.rate.to_viewer_bytes_per_second !== first.rate.to_viewer_bytes_per_second,
        )
      )
        throw new Error('viewer_rate_snapshot_changed');
      result.viewer_rate = first.rate;
      result.viewer_identity_digest = first.identity_digest;
      result.viewer_rate_observations = {
        negotiation: snapshots.filter((value) => value.source === 'negotiate').length,
        renewal: snapshots.filter((value) => value.source === 'renew').length,
        renewal_versions: new Set(snapshots.filter((value) => value.source === 'renew').map((value) => value.leaseVersion)).size,
        last_renewal_at: Math.max(0, ...snapshots.filter((value) => value.source === 'renew').map((value) => value.observedAt)),
      };
      result.phase = 'complete';
      result.passed = result.errors.length === 0;
    } catch (error) {
      if (item.protocol === 'rdp') releaseRDP(false);
      if (config.hold_seconds) {
        jointFailed = true;
        releaseHold();
        releaseFinished();
      }
      result.error = error.name;
      if (/^[A-Za-z0-9_]{1,80}$/.test(error.message)) result.error_code = error.message;
      if (/^[A-Za-z0-9 _.,:'()-]{1,256}$/.test(error.message)) result.error_detail = error.message;
      const firstLine = error.message.split('\n')[0];
      if (/^[A-Za-z0-9 _.,:'()-]{1,256}$/.test(firstLine)) result.error_detail = firstLine;
      if (view) {
        if (item.protocol === 'ssh') {
          result.ssh_ui = await view
            .evaluate(() => ({
              host_buttons: [...document.querySelectorAll('#hosts .host-connect')].map((b) => ({
                disabled: b.disabled,
                visible: b.getClientRects().length > 0,
              })),
              challenge_open: document.querySelector('#ssh-challenge')?.open,
              credentials_hidden: document.querySelector('#credential-fields')?.hidden,
              submit_disabled: document.querySelector('#challenge-submit')?.disabled,
              challenge_error: document
                .querySelector('#challenge-error')
                ?.textContent?.slice(0, 256),
              clicks: window.__labBusinessHTTPTrace?.clicks,
              submits: window.__labBusinessHTTPTrace?.submits,
            }))
            .catch(() => ({}));
          result.ssh_http_timeline = await view
            .evaluate(() => window.__labBusinessHTTPTrace?.requests ?? [])
            .catch(() => []);
          if (result.ssh_ui.challenge_error)
            result.ssh_ui.challenge_error = redact(result.ssh_ui.challenge_error);
        }
        result.business_http_timeline = await view
          .evaluate(() => window.__labBusinessHTTPTrace?.requests ?? [])
          .catch(() => []);
        result.business_state = await view
          .evaluate(() => ({
            state: document.querySelector('#status')?.dataset.state,
            status: document.querySelector('#status')?.textContent,
            message: document.querySelector('#message')?.textContent,
            login_error: document.querySelector('#login-error')?.textContent,
            login_hidden: document.querySelector('#login')?.hidden,
            desk_reconnect_reason: window[document.documentElement.dataset.productId + '-desk-diagnostics']?.lastReconnectReason,
            desk_reconnect_pong_age_ms: window[document.documentElement.dataset.productId + '-desk-diagnostics']?.lastReconnectPongAgeMs,
            desk_socket_closes: window.__labBusinessCloses,
            terminal_events: window.__labTerminalEvents,
            terminal_output_flags: window.__labTerminalOutputFlags,
            ssh_active_wait: window.__labSSHActiveWait,
            visibility: document.visibilityState,
            focused: document.hasFocus(),
          }))
          .catch(() => ({}));
        for (const secret of [
          target.access_password,
          target.rdp_password,
          target.ssh_passphrase,
          target.vnc_password,
        ].filter(Boolean)) {
          for (const key of ['status', 'message', 'login_error'])
            if (result.business_state[key])
              result.business_state[key] = result.business_state[key].replaceAll(
                secret,
                '[redacted]',
              );
        }
      }
      if (!view)
        result.page_states = await Promise.all(
          page.frames().map(async (frame) => {
            try {
              return await frame.evaluate(() => ({
                title: document.title,
                text: document.body.innerText.slice(0, 500),
              }));
            } catch {
              return {};
            }
          }),
        );
      result.rtc = await Promise.all(
        page.frames().map(async (frame) => {
          try {
            return await frame.evaluate(() =>
              (window.__labPeerConnections || []).map((pc) => ({
                states: pc.__labStates,
                local_candidates: pc.__labCandidates,
                remote_candidate_types: [
                  ...(pc.remoteDescription?.sdp || '').matchAll(/a=candidate:.*? typ (\w+)/g),
                ].map((match) => match[1]),
                remote_candidates: (
                  (pc.remoteDescription?.sdp || '').match(/^a=candidate:.+$/gm) || []
                ).map((line) => {
                  const parts = line.trim().split(' ');
                  return { protocol: parts[2], address: parts[4], port: parts[5], type: parts[7] };
                }),
                connection_state: pc.connectionState,
                ice_state: pc.iceConnectionState,
              })),
            );
          } catch {
            return [];
          }
        }),
      );
    } finally {
      await Promise.race([
        Promise.allSettled(httpDiagnostics),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
      result.traffic.rtc_pairs = await Promise.all(
        page.frames().map(async (frame) => {
          try {
            return await frame.evaluate(async () => {
              const pairs = [];
              for (const pc of window.__labPeerConnections || []) {
                const stats = await pc.getStats();
                for (const row of stats.values())
                  if (row.type === 'candidate-pair' && row.state === 'succeeded' && row.nominated)
                    pairs.push({
                      bytes_sent: row.bytesSent || 0,
                      bytes_received: row.bytesReceived || 0,
                    });
              }
              return pairs;
            });
          } catch {
            return [];
          }
        }),
      );
      await context.close();
    }
    results.push(result);
    result.elapsed_ms = Date.now() - started;
    if (config.progress_file) appendFileSync(config.progress_file, JSON.stringify(result) + '\n');
  };
  const worker = async () => {
    while (nextCase < config.cases.length) {
      const item = config.cases[nextCase++];
      const start = nextStart;
      nextStart += config.start_interval_ms || 0;
      let startTimer;
      const paced = new Promise((resolve) => {
        startTimer = setTimeout(resolve, Math.max(0, start - Date.now()));
      });
      if (config.hold_seconds) await Promise.race([paced, allPrepared]);
      else await paced;
      clearTimeout(startTimer);
      if (config.hold_seconds && jointFailed) {
        const result = {
          ...item,
          passed: false,
          phase: 'joint_not_started',
          error_code: 'joint_peer_failed',
        };
        results.push(result);
        if (config.progress_file)
          appendFileSync(config.progress_file, JSON.stringify(result) + '\n');
        continue;
      }
      await runCase(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, config.cases.length) }, worker));
} finally {
  await browser.close();
}
console.log(
  JSON.stringify({
    cases: results,
    hold_samples: holdSamples,
    passed: results.length > 0 && results.every((item) => item.passed),
  }),
);
if (!results.length || results.some((item) => !item.passed)) process.exitCode = 1;
