// Live authorized viewer integration; opt-in only. Never outputs invitation credentials.
import { productID } from './product-id.mjs';
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
const adminURL = process.env.VIEWER_TEST_CONNECTOR_ADMIN_URL;
if (!adminURL)
  throw new Error('Set VIEWER_TEST_CONNECTOR_ADMIN_URL explicitly for this live integration test');
const browser = await chromium.launch();
let secret = '';
try {
  const admin = await browser.newPage();
  await admin.goto(adminURL);
  const data = await admin.evaluate(async () => {
    const headers = { 'x-connector-admin-page': '1' };
    const summary = await (await fetch('/api/admin/summary', { headers })).json();
    const account = await (await fetch('/api/admin/saas/desktop', { headers })).json();
    const response = await fetch('/api/admin/invitation/create', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ expire_seconds: 300 }),
    });
    if (!response.ok) throw new Error('invitation failed');
    return { summary, account, invitation: await response.json() };
  });
  secret = data.invitation.token;
  for (const protocol of (process.env.VIEWER_TEST_PROTOCOLS || 'desk,ssh,vnc,rdp').split(',')) {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    let transportBoots = 0;
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith('/transport/session/'))
        transportBoots++;
    });
    const errors = [];
    await page.addInitScript((fastFailure) => {
      window.__transportRequests = [];
      const observe = (fn) =>
        function (input, init) {
          const path = new URL(input?.url || input, location.origin).pathname;
          const entry = {
            operation: path.split('/').filter(Boolean).at(-1),
            method: init?.method || input?.method || 'GET',
          };
          if (/^[a-f0-9]{8}-[a-f0-9-]{27}$/.test(entry.operation))
            entry.operation = 'session-state';
          const started = performance.now();
          if (path.includes('/webclient/')) window.__transportRequests.push(entry);
          return fn.call(this, input, init).then(
            (response) => {
              entry.status = response.status;
              entry.elapsed = Math.round(performance.now() - started);
              return response;
            },
            (error) => {
              entry.error = error.name;
              entry.elapsed = Math.round(performance.now() - started);
              throw error;
            },
          );
        };
      let current = observe(window.fetch);
      Object.defineProperty(window, 'fetch', {
        configurable: true,
        get: () => current,
        set: (fn) => {
          current = observe(fn);
        },
      });
      window.__transportPCs = [];
      window.__transportSockets = [];
      const observeSocket = (Constructor) => {
        function Socket(url, protocols) {
          const socket =
            protocols === undefined ? new Constructor(url) : new Constructor(url, protocols);
          if (new URL(url, location.origin).pathname.includes('/webclient/')) {
            const record = {
              operation: new URL(url, location.origin).pathname.split('/').filter(Boolean).at(-1),
              messages: 0,
              bytes: 0,
            };
            window.__transportSockets.push(record);
            socket.addEventListener('open', () => {
              record.open = true;
            });
            socket.addEventListener('message', (e) => {
              record.messages++;
              if (typeof e.data === 'string') {
                try {
                  if (JSON.parse(e.data).type === 'pong') record.pongs = (record.pongs || 0) + 1;
                } catch {}
              }
              record.bytes +=
                typeof e.data === 'string' ? e.data.length : e.data.byteLength || e.data.size || 0;
            });
            socket.addEventListener('close', (e) => {
              record.close = e.code;
            });
            socket.addEventListener('error', () => {
              record.error = true;
            });
          }
          return socket;
        }
        Object.setPrototypeOf(Socket, Constructor);
        Socket.prototype = Constructor.prototype;
        return Socket;
      };
      let currentSocket = observeSocket(window.WebSocket);
      Object.defineProperty(window, 'WebSocket', {
        configurable: true,
        get: () => currentSocket,
        set: (Constructor) => {
          currentSocket = observeSocket(Constructor);
        },
      });
      const Native = RTCPeerConnection;
      window.RTCPeerConnection = class extends Native {
        get connectionState() {
          return this.__testFailed ? 'failed' : super.connectionState;
        }
        constructor(...args) {
          super(...args);
          window.__transportPCs.push(this);
          const statsTimer = setInterval(async () => {
            if (this.connectionState === 'closed') {
              clearInterval(statsTimer);
              return;
            }
            const stats = await this.getStats();
            this.__lastSnapshot = [...stats.values()]
              .filter((s) => s.type === 'candidate-pair')
              .sort((a, b) => (b.requestsSent || 0) - (a.requestsSent || 0))
              .slice(0, 3)
              .map((s) => ({
                state: s.state,
                nominated: s.nominated,
                local: stats.get(s.localCandidateId)?.candidateType,
                remote: stats.get(s.remoteCandidateId)?.candidateType,
                requests: s.requestsSent,
                responses: s.responsesReceived,
                bytesSent: s.bytesSent,
                bytesReceived: s.bytesReceived,
                rtt: s.currentRoundTripTime,
              }));
          }, 1000);
        }
        async setRemoteDescription(...args) {
          await super.setRemoteDescription(...args);
          if (fastFailure && this.getConfiguration().iceTransportPolicy !== 'relay')
            setTimeout(() => {
              this.__testFailed = true;
              this.dispatchEvent(new Event('connectionstatechange'));
            }, 100);
        }
      };
    }, process.env.VIEWER_TEST_FAST_FAILURE === '1');
    if (process.env.VIEWER_TEST_FAULT === 'wss')
      await page.route('**/transport/session/', async (route) => {
        const response = await route.fetch();
        if (route.request().method() !== 'POST') return route.fulfill({ response });
        const data = await response.json();
        data.data.policy.allowTURN = false;
        return route.fulfill({ response, json: data });
      });
    if (process.env.VIEWER_TEST_FAULT)
      await page.addInitScript((mode) => {
        const Native = window.WebSocket;
        function rewrite(text) {
          const m = JSON.parse(text);
          if (!m.payload) return text;
          const candidate = (s) => {
            const f = s.split(' ');
            if (f.length < 8) return s;
            if (mode === 'turn' && f[7] === 'relay') return s;
            f[4] = '192.0.2.1';
            f[5] = '9';
            return f.join(' ');
          };
          if (m.payload.sdp)
            m.payload.sdp = m.payload.sdp
              .split('\r\n')
              .map((s) => (s.startsWith('a=candidate:') ? 'a=' + candidate(s.slice(2)) : s))
              .join('\r\n');
          if (m.type === 'ice_candidate' && m.payload.candidate?.candidate)
            m.payload.candidate.candidate = candidate(m.payload.candidate.candidate);
          return JSON.stringify(m);
        }
        function Socket(url, protocols) {
          const native = new Native(url, protocols);
          if (!new URL(url).pathname.endsWith('/signal/')) return native;
          const proxy = new EventTarget();
          for (const key of ['protocol', 'readyState', 'bufferedAmount'])
            Object.defineProperty(proxy, key, { get: () => native[key] });
          proxy.send = (text) => native.send(rewrite(text));
          proxy.close = (...args) => native.close(...args);
          native.addEventListener('message', (event) =>
            proxy.dispatchEvent(new MessageEvent('message', { data: rewrite(event.data) })),
          );
          for (const type of ['open', 'close', 'error'])
            native.addEventListener(type, () => proxy.dispatchEvent(new Event(type)));
          return proxy;
        }
        Object.setPrototypeOf(Socket, Native);
        window.WebSocket = Socket;
      }, process.env.VIEWER_TEST_FAULT);
    page.on('pageerror', (e) => errors.push(e.message));
    if (process.env.VIEWER_TEST_FAULT) {
      page.on('response', async (r) => {
        if (r.url().includes('/transport/') || r.url().endsWith('/negotiate/'))
          console.log(
            JSON.stringify({
              http: r.status(),
              operation: new URL(r.url()).pathname.split('/').filter(Boolean).at(-1),
              resource: new URL(r.url()).pathname.includes('/transport/')
                ? 'gateway-sdk'
                : 'business',
            }),
          );
        if (r.url().endsWith('/negotiate/') && r.ok()) {
          const value = await r.json();
          console.log(
            JSON.stringify({
              lease_remaining_ms: Date.parse(value.data.lease_expires_at) - Date.now(),
            }),
          );
        }
      });
      page.on('websocket', (ws) => {
        if (ws.url().endsWith('/signal/'))
          ws.on('framereceived', (frame) => {
            try {
              const m = JSON.parse(frame.payload);
              console.log(
                JSON.stringify({
                  signal: m.type,
                  ice: m.payload?.ice_config?.ice_transport_policy,
                }),
              );
            } catch {}
          });
      });
    }
    page.on('response', (r) => {
      if (r.url().includes('/api/v2/sessions/') && r.status() >= 400)
        console.log(
          JSON.stringify({
            control_status: r.status(),
            operation: new URL(r.url()).pathname.split('/').at(-2),
          }),
        );
    });
    const url = new URL(protocol + '/', data.summary.viewerBase);
    url.searchParams.set('device_id', data.account.session_code);
    const requestedTransport = process.env.VIEWER_TEST_TRANSPORT;
    if (requestedTransport) url.searchParams.set('transport', requestedTransport);
    url.hash = new URLSearchParams({ invite: secret }).toString();
    const navigated = await page.goto(url.href);
    assert.equal(navigated.status(), 200, 'viewer navigation failed');
    await page.waitForFunction(() => !!window[`${document.documentElement.dataset.productId}-transport-ready`], null, { timeout: 30000 });
    await page.evaluate(() =>
      Promise.race([
        window[`${document.documentElement.dataset.productId}-transport-ready`].then(() => true),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('transport deadline')), 90000),
        ),
      ]),
    );
    console.log(
      JSON.stringify({
        protocol,
        selected: await page.evaluate(async () => (await window[`${document.documentElement.dataset.productId}-transport-ready`]).state),
      }),
    );
    if (requestedTransport) {
      const selected = await page.evaluate(
        async () => (await window[`${document.documentElement.dataset.productId}-transport-ready`]).state,
      );
      assert.equal(selected.path, requestedTransport === 'wss' ? 'websocket' : requestedTransport);
      assert.equal(selected.attempts.length, 1, 'explicit path silently switched');
      if (selected.path === 'websocket') assert.equal(selected.pair.local, 'websocket');
      if (selected.path === 'turn') {
        assert.equal(selected.pair.local, 'relay');
        assert.equal(selected.pair.remote, 'relay');
      }
    }
    if (protocol === 'desk')
      await page
        .waitForFunction(() => window[document.documentElement.dataset.productId + '-desk-diagnostics']?.decodedFrames > 0, null, { timeout: 40000 })
        .catch(async (error) => {
          console.log(
            JSON.stringify(
              await page.evaluate(async () => ({
                status: document.querySelector('#status')?.textContent,
                message: document.querySelector('#message')?.textContent,
                path: document.documentElement.dataset.transportPath,
                state: document.documentElement.dataset.transportState,
                frames: window[document.documentElement.dataset.productId + '-desk-diagnostics']?.decodedFrames,
                requests: window.__transportRequests,
                sockets: window.__transportSockets,
                rtc: await Promise.all(
                  window.__transportPCs.map(async (pc) => {
                    const stats = await pc.getStats();
                    return {
                      state: pc.connectionState,
                      counters: [...stats.values()]
                        .filter(
                          (s) =>
                            (s.type === 'candidate-pair' && s.nominated) ||
                            s.type === 'data-channel',
                        )
                        .map((s) => ({
                          type: s.type,
                          bytesSent: s.bytesSent,
                          bytesReceived: s.bytesReceived,
                          messagesSent: s.messagesSent,
                          messagesReceived: s.messagesReceived,
                          currentRoundTripTime: s.currentRoundTripTime,
                        })),
                    };
                  }),
                ),
              })),
            ),
          );
          throw error;
        });
    else await page.locator('#connection-new-tab').waitFor({ state: 'visible', timeout: 30000 });
    const state = await page.evaluate(async () => ({
      state: (await window[`${document.documentElement.dataset.productId}-transport-ready`]).state,
      path: document.documentElement.dataset.transportPath,
    }));
    console.log(
      JSON.stringify({
        protocol,
        pc_snapshots: await page.evaluate(() =>
          window.__transportPCs.map((pc) => pc.__lastSnapshot),
        ),
      }),
    );
    let expected = { turn: 'turn', all: 'websocket', wss: 'websocket' }[
      process.env.VIEWER_TEST_FAULT
    ];
    if (
      process.env.VIEWER_TEST_BUSINESS_FIRST === '1' &&
      process.env.VIEWER_TEST_FAULT === 'turn'
    ) {
      assert.ok(['turn', 'websocket'].includes(state.path));
      assert.ok(state.state.attempts.some((attempt) => attempt.path === 'turn'));
      if (state.path === 'websocket') {
        assert.ok(
          state.state.attempts.some(
            (attempt) => attempt.path === 'turn' && attempt.outcome === 'unavailable',
          ),
        );
        assert.ok(
          state.state.attempts.some(
            (attempt) => attempt.path === 'websocket' && attempt.outcome === 'connected',
          ),
        );
      }
      expected = undefined;
    }
    if (expected) assert.equal(state.path, expected);
    if (state.path === 'turn') {
      assert.equal(state.state.pair.local, 'relay');
      assert.equal(state.state.pair.remote, 'relay');
    }
    if (process.env.VIEWER_TEST_FAULT === 'all')
      assert.deepEqual(
        state.state.attempts.map((x) => x.path),
        ['stun', 'turn', 'websocket'],
      );
    assert.equal(errors.length, 0, errors.join('; '));
    assert.ok(await page.locator('#login').isHidden());
    if (process.env.VIEWER_TEST_BULK === '1') {
      // 静态参考走原资源通道，大响应走 SDK；逐字节摘要核对，隔离媒体编码与传输。
      const path = `/${productID}/webclient/assets/ssh.js`;
      const reference = await ctx.request.get(new URL(path, url).href);
      assert.equal(reference.status(), 200);
      const body = await reference.body();
      const expectedHash = createHash('sha256').update(body).digest('hex');
      const transferred = await page.evaluate(async (path) => {
        const start = performance.now();
        let status,
          received = 0;
        const chunks = [];
        try {
          const response = await fetch(path, { signal: AbortSignal.timeout(15000) });
          status = response.status;
          const reader = response.body.getReader();
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            chunks.push(value);
            received += value.length;
          }
        } catch (error) {
          return {
            status,
            bytes: received,
            error: error.name,
            elapsed_ms: Math.round(performance.now() - start),
            requests: window.__transportRequests,
            rtc: await Promise.all(
              window.__transportPCs.map(async (pc) =>
                [...(await pc.getStats()).values()]
                  .filter(
                    (s) =>
                      (s.type === 'candidate-pair' && s.nominated) || s.type === 'data-channel',
                  )
                  .map((s) => ({
                    type: s.type,
                    bytesReceived: s.bytesReceived,
                    bytesSent: s.bytesSent,
                    currentRoundTripTime: s.currentRoundTripTime,
                  })),
              ),
            ),
          };
        }
        const bytes = new Uint8Array(received);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.length;
        }
        const hash = await crypto.subtle.digest('SHA-256', bytes);
        return {
          status,
          bytes: bytes.byteLength,
          hash: [...new Uint8Array(hash)]
            .map((value) => value.toString(16).padStart(2, '0'))
            .join(''),
          elapsed_ms: Math.round(performance.now() - start),
        };
      }, path);
      console.log(JSON.stringify({ protocol, bulk: transferred }));
      assert.equal(transferred.status, 200);
      assert.equal(transferred.bytes, body.length);
      assert.equal(transferred.hash, expectedHash);
    }
    if (protocol === 'desk')
      await page.waitForFunction(
        () =>
          window.__transportSockets.some(
            (socket) => socket.operation === 'events' && socket.open && socket.pongs > 0,
          ),
        null,
        { timeout: 10000 },
      );
    let secondWindow;
    if (process.env.VIEWER_TEST_SECOND_WINDOW === '1') {
      secondWindow = await ctx.newPage();
      const response = await secondWindow.goto(url.href);
      assert.equal(response.status(), 200);
      await secondWindow.waitForFunction(
        () => document.documentElement.dataset.transportState === 'connected',
        null,
        { timeout: 90000 },
      );
      await secondWindow.waitForFunction(
        () =>
          document.querySelector('#login')?.hidden ||
          document.querySelector('#login')?.classList.contains('hidden'),
        null,
        { timeout: 30000 },
      );
    }
    const hold = Number(process.env.VIEWER_TEST_HOLD_MS || 0);
    assert.ok(Number.isInteger(hold) && hold >= 0 && hold <= 60000);
    if (hold) {
      await page.waitForTimeout(hold);
      await page.evaluate(() => {
        const frame = document.createElement('iframe');
        frame.id = 'sdk-test-child';
        frame.hidden = true;
        const url = new URL(location.href);
        url.searchParams.set('viewer', '1');
        url.hash = '';
        frame.src = url.href;
        document.body.append(frame);
      });
      const child = page.frameLocator('#sdk-test-child');
      await child
        .locator('html[data-transport-state="connected"]')
        .waitFor({ state: 'attached', timeout: 30000 });
      const result = await page.evaluate(async () => {
        const frame = document.querySelector('#sdk-test-child').contentWindow;
        const path = `/${document.documentElement.dataset.productId}/webclient/${document.documentElement.dataset.capability}/connector-access/v2/session/`;
        return (await frame.fetch(new frame.Request(new URL(path, location.origin)))).status;
      });
      assert.equal(result, 200);
      assert.equal(transportBoots, 1);
      console.log(
        JSON.stringify({
          protocol,
          held_ms: hold,
          child_shared_transport: true,
          cross_realm_request: result,
        }),
      );
    }
    if (secondWindow) {
      assert.equal(await page.locator('html').getAttribute('data-transport-state'), 'connected');
      await secondWindow.evaluate(() =>
        window[`${document.documentElement.dataset.productId}-transport-ready`].then((transport) => transport.close()),
      );
      await secondWindow.close();
      console.log(
        JSON.stringify({ protocol, multiple_windows: true, original_connection_preserved: true }),
      );
    }
    console.log(
      JSON.stringify({ protocol, ...state, authenticated: true, realDesk: protocol === 'desk' }),
    );
    await page.evaluate(() =>
      window[`${document.documentElement.dataset.productId}-transport-ready`].then((transport) => transport.close()),
    );
    await ctx.close();
  }
} catch (e) {
  console.error(String(e.message).replaceAll(secret || 'not-a-secret', '[redacted]'));
  process.exitCode = 1;
} finally {
  await browser.close();
}
