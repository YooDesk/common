// 普通Chromium使用真实账号和产品API；只返回指标，不输出Cookie/grant。
import { productID } from './product-id.mjs';
import { chromium } from 'playwright';
import { productBrowserLifecycle } from './product-browser-lifecycle.mjs';
import { remoteDiagnostics } from './remote-diagnostics.mjs';
import { blockProductTargets, probeProductTargets } from './product-network-guard.mjs';

let browser;
let phase = 'launch';
const diagnostics = remoteDiagnostics();
const lifecycle = productBrowserLifecycle();
let output;
try {
  const origin = process.env.REMOTE_ACCESS_PRODUCT_ORIGIN;
  const nativeOrigin = process.env.REMOTE_ACCESS_PRODUCT_FORBID_NATIVE;
  const backendOrigin = process.env.REMOTE_ACCESS_PRODUCT_FORBID_BACKEND;
  browser = await chromium.launch({
    channel: 'chromium',
    headless: true,
    args: [`--ignore-certificate-errors-spki-list=${process.env.REMOTE_ACCESS_PRODUCT_SPKI}`],
  });
  const context = await browser.newContext();
  if (process.env.REMOTE_ACCESS_PRODUCT_MODE === 'resume') {
    await context.addInitScript(() => {
      const NativeWebSocket = window.WebSocket;
      const NativePeerConnection = window.RTCPeerConnection;
      let relay;
      let data;
      window.WebSocket = class extends NativeWebSocket {
        constructor(...args) {
          super(...args);
          if (new URL(this.url).pathname.endsWith('/relay/')) relay = this;
        }
      };
      window.RTCPeerConnection = class extends NativePeerConnection {
        createDataChannel(...args) {
          const channel = super.createDataChannel(...args);
          if (channel.label === 'raccess.resume.v1') data = channel;
          return channel;
        }
      };
      window.interruptResumeCarrier = (path) => {
        const channel = path === 'websocket' ? relay : data;
        if (channel?.readyState !== 1 && channel?.readyState !== 'open')
          throw new Error('actual resume carrier not open: ' + path);
        channel.close();
      };
    });
  }
  if (
    process.env.REMOTE_ACCESS_PRODUCT_RECOVER === 'true' &&
    process.env.REMOTE_ACCESS_PRODUCT_MODE === 'rtc'
  ) {
    // 仅测试夹具捕获真实SCTP通道；关闭原生通道，不能伪造SDK失败或后端取消。
    await context.addInitScript(() => {
      const NativePeerConnection = window.RTCPeerConnection;
      let channel;
      window.RTCPeerConnection = class extends NativePeerConnection {
        createDataChannel(...args) {
          channel = super.createDataChannel(...args);
          return channel;
        }
      };
      window.interruptRTCData = () => {
        if (channel?.readyState !== 'open') throw new Error('actual RTC channel not open');
        channel.close();
      };
    });
  }
  let relayToInterrupt;
  let signalToInterrupt;
  if (process.env.REMOTE_ACCESS_PRODUCT_CONTROL_RECOVER === 'true') {
    await context.routeWebSocket(
      `${origin.replace('https:', 'wss:')}/${productID}/api/v2/sessions/*/signal/`,
      (route) => {
        signalToInterrupt = { server: route.connectToServer(), client: route };
      },
    );
  }
  if (process.env.REMOTE_ACCESS_PRODUCT_RECOVER === 'true') {
    await context.routeWebSocket(
      `${origin.replace('https:', 'wss:')}/${productID}/api/v2/sessions/*/relay/`,
      (route) => {
        relayToInterrupt = { server: route.connectToServer(), client: route };
      },
    );
  }
  let faultCandidates = 0;
  if (process.env.REMOTE_ACCESS_PRODUCT_MODE === 'automatic') {
    const blackhole = new URL(`udp://${process.env.REMOTE_ACCESS_PRODUCT_ICE_BLACKHOLE}`);
    const rewriteCandidate = (line) => {
      const prefix = line.startsWith('a=') ? 'a=' : '';
      const parts = line.slice(prefix.length).split(/\s+/);
      if (parts.length < 8 || !parts[0].startsWith('candidate:'))
        throw new Error('invalid candidate in network fault fixture');
      parts[4] = blackhole.hostname;
      parts[5] = blackhole.port;
      faultCandidates++;
      return prefix + parts.join(' ');
    };
    const faultSignal = (message) => {
      const value = JSON.parse(typeof message === 'string' ? message : message.toString('utf8'));
      diagnostics.fault(value);
      if (value.payload?.negotiation_generation !== '2') return message;
      if (value.type === 'offer' || value.type === 'answer')
        value.payload.sdp = value.payload.sdp.replace(
          /^(?:a=)?candidate:[^\r\n]+/gm,
          rewriteCandidate,
        );
      else if (value.type === 'ice_candidate' && value.payload.candidate?.candidate)
        value.payload.candidate.candidate = rewriteCandidate(value.payload.candidate.candidate);
      else return message;
      return JSON.stringify(value);
    };
    await context.routeWebSocket(
      `${origin.replace('https:', 'wss:')}/${productID}/api/v2/sessions/*/signal/`,
      (route) => {
        const server = route.connectToServer();
        route.onMessage((message) => server.send(faultSignal(message)));
        server.onMessage((message) => route.send(faultSignal(message)));
      },
    );
  }
  const targetBlocks = await blockProductTargets(context, [nativeOrigin, backendOrigin]);
  let blockedGlobalHTTP = 0;
  let blockedGlobalWebSocket = 0;
  const globalOrigin = process.env.REMOTE_ACCESS_PRODUCT_GLOBAL_ORIGIN;
  if (globalOrigin && globalOrigin !== origin) {
    await context.route(`${globalOrigin}/**`, async (route) => {
      blockedGlobalHTTP++;
      await route.abort();
    });
    await context.routeWebSocket(`${globalOrigin.replace('https:', 'wss:')}/**`, (route) => {
      blockedGlobalWebSocket++;
      route.close({ code: 1008, reason: 'direct Global access forbidden' });
    });
  }
  const page = await context.newPage();
  await lifecycle.attach(page, context, origin);
  if (process.env.REMOTE_ACCESS_PRODUCT_RECOVER === 'true')
    await page.exposeFunction('interruptProductRelay', () => {
      if (process.env.REMOTE_ACCESS_PRODUCT_CONTROL_RECOVER === 'true') {
        if (!signalToInterrupt) throw new Error('actual signaling not established');
        signalToInterrupt.server.close({ code: 1011, reason: 'test control interruption' });
        signalToInterrupt.client.close({ code: 1011, reason: 'test control interruption' });
        return;
      }
      if (!relayToInterrupt) throw new Error('actual relay not established');
      relayToInterrupt.server.close({ code: 1011, reason: 'test data transport interruption' });
      relayToInterrupt.client.close({ code: 1011, reason: 'test data transport interruption' });
    });
  page.on('console', (message) => {
    diagnostics.console(message.type(), message.type() === 'info' ? message.text() : undefined);
  });
  page.on('pageerror', () => diagnostics.pageError());
  const network = await context.newCDPSession(page);
  await network.send('Network.enable');
  network.on('Network.webSocketCreated', ({ requestId, url }) => {
    diagnostics.created(requestId, url);
  });
  network.on('Network.webSocketHandshakeResponseReceived', ({ requestId, response }) => {
    diagnostics.handshake(requestId, response.status);
  });
  network.on('Network.webSocketClosed', ({ requestId }) => diagnostics.closed(requestId));
  phase = 'login';
  await page.goto(`${origin}/${productID}/account/login/`);
  await page.getByRole('button', { name: '使用身份提供方登录' }).click();
  await page.waitForURL(`**/${productID}/account/`);
  if (new URL(page.url()).origin !== origin) throw new Error('login returned to wrong origin');
  phase = 'product';
  await page.goto(`${origin}/${productID}/test/product/`);
  await page.evaluate(probeProductTargets, [nativeOrigin, backendOrigin]);
  if (targetBlocks().http !== 2 || targetBlocks().websocket !== 2)
    throw new Error('target network prohibition not exercised');
  if (globalOrigin && globalOrigin !== origin) {
    await page.evaluate(async ({ globalOrigin, productID }) => {
      try {
        await fetch(`${globalOrigin}/${productID}/api/v2/sessions/forbidden/`, { mode: 'no-cors' });
        throw new Error('direct Global HTTP unexpectedly succeeded');
      } catch (error) {
        if (error.message === 'direct Global HTTP unexpectedly succeeded') throw error;
      }
      await new Promise((resolve, reject) => {
        const ws = new WebSocket(
          `${globalOrigin.replace('https:', 'wss:')}/${productID}/api/v2/sessions/forbidden/signal/`,
        );
        const timer = setTimeout(() => reject(new Error('Global WS probe pending')), 3000);
        ws.onopen = () => reject(new Error('direct Global WS unexpectedly opened'));
        ws.onclose = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }, { globalOrigin, productID });
    if (blockedGlobalHTTP !== 1 || blockedGlobalWebSocket !== 1)
      throw new Error('Global network prohibition not exercised');
  }
  const evaluationTask = page.evaluate(
    async ({
      productID,
      mode,
      revokeKind,
      expectedDownload,
      renew,
      rolling,
      recover,
      controlRecover,
      resumeTURN,
      resumeFallback,
      failureMode,
    }) => {
      const sdk = window[`${productID}-transport-sdk`];
      const resumeStep = (step) => {
        if (mode === 'resume') console.info('resume-step:' + step);
      };
      const deadline = (promise, ms, label) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(label)), ms);
          Promise.resolve(promise).then(
            (value) => {
              clearTimeout(timer);
              resolve(value);
            },
            (error) => {
              clearTimeout(timer);
              reject(error);
            },
          );
        });
      const stats = async () => (await fetch(`/${productID}/test/product/status/`)).json();
      const waitStats = async (predicate, label, start = performance.now()) => {
        while (performance.now() - start < 5000) {
          const value = await deadline(stats(), 5000 - (performance.now() - start), label);
          const elapsed = performance.now() - start;
          if (predicate(value) && elapsed <= 5000) return { ...value, observedWaitMs: elapsed };
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        throw new Error(label);
      };
      const hex = async (bytes) =>
        [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
          .map((value) => value.toString(16).padStart(2, '0'))
          .join('');
      if ((await stats()).backend_requests !== 0) throw new Error('network probes reached backend');
      const session = await (await fetch(`/${productID}/api/v2/browser/session/`)).json();
      const csrf = session.data.csrf_token;
      const headers = {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrf,
        'X-Request-ID': crypto.randomUUID(),
      };
      const leaseWindow = async (action) => {
        const response = await fetch(`/${productID}/test/product/lease-window/`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ action }),
        });
        if (!response.ok || (await response.json()).ready !== true)
          throw new Error('isolated lease window fixture rejected');
      };
      if (renew) await leaseWindow('shorten');
      const created = await fetch(`/${productID}/api/v2/sessions/`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          device_id: 'device-a',
          capability: 'http',
          target_id: 'native-backend',
          requested_scopes: ['session.connect'],
        }),
      });
      if (created.status !== 201) throw new Error(`product create status ${created.status}`);
      const { data } = await created.json();
      await window.registerProductSession(data.session_id, csrf);
      if (renew) {
        const originalRemaining = Date.parse(data.lease_expires_at) - Date.now();
        if (originalRemaining < 25000 || originalRemaining > 35000)
          throw new Error('initial signed lease is outside the isolated test window');
        await leaseWindow('restore');
      }
      for (const value of [data.signal_url, data.relay_url]) {
        const address = new URL(value);
        if (
          address.protocol !== 'wss:' ||
          address.origin.replace('wss:', 'https:') !== location.origin
        )
          throw new Error('product returned non-entry signaling origin');
      }
      let signal, signalClosed, control;
      let leaseSession = data;
      const openProductSignal = async (session) => {
        const socket = await deadline(
          new Promise((resolve, reject) => {
            const ws = new WebSocket(
              session.signal_url,
              sdk.signalSubprotocols(session.negotiation_generation),
            );
            ws.onopen = () => resolve(ws);
            ws.onerror = () => reject(new Error('product signal failed'));
          }),
          5000,
          'product signal pending',
        );
        signal = socket;
        signalClosed = new Promise((resolve) =>
          socket.addEventListener('close', resolve, { once: true }),
        );
        return socket;
      };
      const remoteContext = {
        origin: location.origin,
        pathPrefix: `/${productID}/webclient/http/`,
        sessionID: data.session_id,
        generation: data.negotiation_generation,
        capability: data.capability,
        targetID: data.target_id,
      };
      let link;
      let sessionRevoked = false;
      let automatic;
      let resumePaths;
      let resumeMetrics;
      let beginFirstProbe;
      let rejectCandidate;
      let renewalProbe;
      if (mode === 'resume') {
        const firstProbe = new Promise((resolve) => {
          beginFirstProbe = resolve;
        });
        let initialProbe = true;
        resumeStep('negotiate');
        const authorized = await sdk.negotiateSession({
          origin: location.origin,
          productID,
          session: data,
          path: 'resume',
          csrfToken: csrf,
          requestID: crypto.randomUUID(),
        });
        signal = await openProductSignal(authorized);
        control = new sdk.SignalControl(signal, {
          connectionGeneration: authorized.connection_generation,
          sessionID: authorized.session_id,
          negotiationGeneration: authorized.negotiation_generation,
        });
        await control.requestRelay();
        resumeStep('initial-relay');
        leaseSession = authorized;
        link = await sdk.connectResumableSession({
          context: { ...remoteContext, generation: authorized.negotiation_generation },
          grant: authorized.grant,
          policy: { allowWSS: true, allowTURN: resumeTURN },
          async prepareCarrier(path, { signal }) {
            if (path === 'websocket')
              return {
                url: authorized.relay_url,
                deviceBind: { type: 'device.bind', token: authorized.grant },
              };
            if (rejectCandidate) throw rejectCandidate;
            const dropCandidates = initialProbe && resumeFallback !== '';
            const relayOnly = path === 'mixed' && resumeFallback === 'true';
            if (initialProbe) {
              initialProbe = false;
              await firstProbe;
              signal.throwIfAborted();
            }
            const ice = await control.requestCarrierICE(path, { signal });
            if (!ice || ice.ice_transport_policy !== (path === 'turn' ? 'relay' : 'all'))
              throw new Error('candidate unavailable: ' + path);
            const allowCandidate = (line) =>
              !dropCandidates && (!relayOnly || /\btyp relay\b/.test(line));
            const filterCandidates = ({ type, sdp }) => ({
              type,
              sdp: sdp.replace(/^a=candidate:[^\r\n]*\r?\n/gm, (line) =>
                allowCandidate(line) ? line : '',
              ),
            });
            return {
              configuration: {
                iceTransportPolicy: ice.ice_transport_policy,
                iceServers: ice.ice_servers.map(({ urls, username, credential }) => ({
                  urls,
                  username,
                  credential,
                })),
              },
              turnCredentialExpiresAt: path === 'turn' ? renewalProbe?.() : undefined,
              signaling: {
                onClose: (listener) => control.onClose(listener),
                onCandidate: (listener) =>
                  control.onCandidate((candidate) => {
                    if (allowCandidate(candidate?.candidate ?? '')) listener(candidate);
                  }),
                sendCandidate: (candidate) => {
                  if (allowCandidate(candidate?.candidate ?? '')) control.sendCandidate(candidate);
                },
                async exchangeOffer(offer) {
                  const answer = await control.exchangeOffer(filterCandidates(offer), { signal });
                  return filterCandidates(answer);
                },
              },
            };
          },
          onProbeError() {
            resumeStep('probe-failed');
          },
        });
        resumeStep('initial-bound');
        control.onClose(() => link.close());
      } else if (mode === 'automatic') {
        let authorized = data;
        link = await sdk.connectPreferredControl({
          context: remoteContext,
          policy: { allowTURN: false, allowWSS: true },
          timeoutMs: 5000,
          async prepare(path) {
            authorized = await sdk.negotiateSession({
              origin: location.origin,
              productID,
              session: authorized,
              path,
              csrfToken: csrf,
              requestID: crypto.randomUUID(),
            });
            const owned = authorized;
            return {
              session: authorized,
              connectionGeneration: authorized.connection_generation,
              grant: authorized.grant,
              context: { ...remoteContext, generation: authorized.negotiation_generation },
              configuration: { iceServers: [], iceTransportPolicy: 'all' },
              url: authorized.relay_url,
              deviceBind: { type: 'device.bind', token: authorized.grant },
              async dispose({ retrying = false } = {}) {
                if (!retrying && !sessionRevoked)
                  await sdk.releaseSession({
                    origin: location.origin,
                    productID,
                    session: owned,
                    csrfToken: csrf,
                    requestID: crypto.randomUUID(),
                  });
              },
            };
          },
          openSignal: (prepared) => openProductSignal(prepared.session),
        });
        automatic = {
          path: link.path,
          generation: authorized.negotiation_generation,
          attempts: link.attempts,
        };
        control = link.signalControl;
        leaseSession = link.session;
        if (!control || leaseSession?.negotiation_generation !== authorized.negotiation_generation)
          throw new Error('selected signaling ownership missing');
        if (
          automatic.path !== 'websocket' ||
          automatic.attempts.length !== 2 ||
          automatic.attempts[0].path !== 'stun' ||
          automatic.attempts[0].outcome !== 'unavailable' ||
          automatic.attempts[1].path !== 'websocket' ||
          automatic.attempts[1].outcome !== 'connected' ||
          BigInt(automatic.generation) < 3n
        )
          throw new Error(
            `authorized automatic path handoff not observed: ${JSON.stringify(automatic)}`,
          );
      } else {
        signal = await openProductSignal(data);
        control = new sdk.SignalControl(signal, {
          connectionGeneration: data.connection_generation,
          sessionID: data.session_id,
          negotiationGeneration: data.negotiation_generation,
        });
        if (mode === 'websocket') {
          await control.requestRelay({ timeoutMs: 10000 });
          link = await sdk.connectRelay({
            url: data.relay_url,
            deviceBind: { type: 'device.bind', token: data.grant },
            grant: data.grant,
            context: remoteContext,
            timeoutMs: 10000,
          });
        } else {
          link = await sdk.connectRTC({
            configuration: { iceServers: [], iceTransportPolicy: 'all' },
            signaling: {
              exchangeOffer: (offer) => control.exchangeOffer(offer),
              onCandidate: (listener) => control.onCandidate(listener),
              onClose: (listener) => control.onClose(listener),
            },
            grant: data.grant,
            context: remoteContext,
            timeoutMs: 15000,
          });
        }
      }
      const pair = await link.selectedPair();
      resumeStep('download');
      const downloaded = await link.http.request(`/${productID}/webclient/http/payload`, {
        headers: { Authorization: 'Bearer browser-test-only' },
      });
      const download = await downloaded.arrayBuffer();
      if (download.byteLength !== 2097152 || (await hex(download)) !== expectedDownload)
        throw new Error('product download integrity');
      const upload = Uint8Array.from({ length: 2097152 }, (_, index) => (index * 17 + 3) % 251);
      const uploaded = await link.http.request(`/${productID}/webclient/http/upload`, {
        method: 'POST',
        body: upload,
      });
      if ((await uploaded.text()) !== (await hex(upload)))
        throw new Error('product upload integrity');
      const streaming = await link.http.request(`/${productID}/webclient/http/body-stream`);
      const reader = streaming.body.getReader();
      const first = await deadline(reader.read(), 5000, 'streaming response body pending');
      if (first.done || first.value.byteLength === 0) throw new Error('streaming response absent');
      const bodyCancelAt = performance.now();
      await deadline(reader.cancel(), 5000, 'body.cancel pending');
      const bodyStatus = await waitStats(
        (value) => value.body_cancelled === 1,
        'body.cancel did not cancel backend',
        bodyCancelAt,
      );
      let socket = link.openSocket(
        `${location.origin.replace('https:', 'wss:')}/${productID}/webclient/http/ws`,
      );
      socket.binaryType = 'arraybuffer';
      await deadline(
        new Promise((resolve, reject) => {
          socket.addEventListener('open', resolve, { once: true });
          socket.addEventListener('error', () => reject(new Error('product business WS failed')), {
            once: true,
          });
        }),
        5000,
        'product business WS pending',
      );
      let businessClosed = new Promise((resolve) =>
        socket.addEventListener('close', resolve, { once: true }),
      );
      const echo = Uint8Array.from({ length: 540672 }, (_, index) => index % 251);
      const echoed = new Promise((resolve) =>
        socket.addEventListener('message', (event) => resolve(event.data), { once: true }),
      );
      socket.send(echo);
      const echoResult = await deadline(echoed, 5000, 'product WS echo pending');
      if (!(echoResult instanceof ArrayBuffer) || (await hex(echoResult)) !== (await hex(echo)))
        throw new Error('product WS integrity');
      if (mode === 'resume') {
        resumeStep('first-business-echo');
        resumeMetrics = [];
        const paths =
          resumeFallback === 'true'
            ? ['turn', 'websocket', 'stun', 'turn', 'stun', 'websocket']
            : resumeTURN
              ? ['stun', 'turn', 'websocket', 'turn', 'stun', 'websocket']
              : ['stun', 'websocket', 'stun'];
        for (const [index, path] of paths.entries()) {
          resumeStep('switch-' + path);
          const started = performance.now();
          const echoedDuringSwitch = new Promise((resolve) =>
            socket.addEventListener(
              'message',
              (event) => resolve({ result: event.data, deliveryMs: performance.now() - started }),
              { once: true },
            ),
          );
          const from = link.path;
          socket.send(echo);
          if (index === 0) {
            beginFirstProbe();
            if (resumeFallback) {
              await deadline(echoedDuringSwitch, 5000, 'WSS stalled during direct probe');
              if (link.path !== 'websocket') throw new Error('WSS detached before fallback');
              let echoedOnWSS = 1;
              while (
                await Promise.race([
                  link.background.then(() => false),
                  new Promise((resolve) => setTimeout(resolve, 250, true)),
                ])
              ) {
                const onWSS = link.path === 'websocket';
                const expect = echo.slice();
                new DataView(expect.buffer).setUint32(0, echoedOnWSS);
                const reply = new Promise((resolve) =>
                  socket.addEventListener('message', (event) => resolve(event.data), {
                    once: true,
                  }),
                );
                socket.send(expect);
                const bytes = await deadline(
                  reply,
                  5000,
                  'business stalled before TURN activation',
                );
                if ((await hex(bytes)) !== (await hex(expect)))
                  throw new Error('probe echo integrity');
                if (onWSS && link.path === 'websocket') echoedOnWSS++;
              }
              if (echoedOnWSS < 2) throw new Error('WSS did not carry traffic during fallback');
              resumeMetrics.push({ echoedOnWSS });
            }
            await link.background;
          } else {
            await link.switchTo(path);
          }
          const switchMs = performance.now() - started;
          const { result, deliveryMs } = await deadline(
            echoedDuringSwitch,
            5000,
            'switch lost business echo',
          );
          const { local, remote } = await link.selectedPair();
          if (
            link.path !== path ||
            socket.readyState !== WebSocket.OPEN ||
            (await hex(result)) !== (await hex(echo))
          )
            throw new Error('same business stream not preserved: ' + path);
          resumeMetrics.push({
            from,
            to: path,
            local,
            remote,
            switchMs,
            deliveryMs,
            bytes: echo.byteLength,
          });
        }
        resumePaths = link.attempts.map(({ path }) => path);
        resumeStep('candidate-preparation-failure');
        if (link.path !== 'websocket') await link.switchTo('websocket');
        const beforeFailure = link.attempts.length;
        const candidateFailure = new sdk.ConnectivityError('candidate ICE unavailable');
        rejectCandidate = candidateFailure;
        const duringFailure = new Promise((resolve) =>
          socket.addEventListener('message', (event) => resolve(event.data), { once: true }),
        );
        socket.send(echo);
        try {
          await link.switchTo(resumeTURN ? 'turn' : 'stun');
          throw new Error('failed candidate unexpectedly activated');
        } catch (error) {
          if (error !== candidateFailure) throw error;
        } finally {
          rejectCandidate = undefined;
        }
        const survivingEcho = await deadline(
          duringFailure,
          5000,
          'failed candidate interrupted business echo',
        );
        const failedAttempt = link.attempts.at(-1);
        if (
          link.path !== 'websocket' ||
          link.attempts.length !== beforeFailure + 1 ||
          failedAttempt.path !== (resumeTURN ? 'turn' : 'stun') ||
          failedAttempt.outcome !== 'failed' ||
          socket.readyState !== WebSocket.OPEN ||
          (await hex(survivingEcho)) !== (await hex(echo))
        )
          throw new Error('candidate failure changed the live business stream');
        if (resumeTURN) {
          resumeStep('active-turn-credential-refresh');
          const originalExpiry = Date.now() + 74000;
          let issued = 0;
          renewalProbe = () => (++issued <= 2 ? originalExpiry : originalExpiry + 600000);
          await link.switchTo('turn');
          const beforeRefresh = link.attempts.length;
          const until = performance.now() + 18000;
          while (link.attempts.length === beforeRefresh) {
            if (performance.now() >= until) throw new Error('active TURN did not refresh');
            const reply = new Promise((resolve) =>
              socket.addEventListener('message', (event) => resolve(event.data), { once: true }),
            );
            socket.send(echo);
            const bytes = await deadline(reply, 5000, 'business stalled during TURN refresh');
            if ((await hex(bytes)) !== (await hex(echo)) || link.path !== 'turn')
              throw new Error('TURN refresh lost business data');
            await new Promise((resolve) => setTimeout(resolve, 250));
          }
          renewalProbe = undefined;
          if (issued !== 3 || link.path !== 'turn' || socket.readyState !== WebSocket.OPEN)
            throw new Error('TURN refresh did not reject the unchanged deadline before switching');
        }
        for (const path of resumeTURN ? ['websocket', 'stun', 'turn'] : ['stun', 'websocket']) {
          if (link.path !== path) await link.switchTo(path);
          resumeStep('interrupt-' + path);
          const payloads = Array.from({ length: 8 }, (_, sequence) => {
            const payload = echo.slice();
            payload[0] = sequence;
            return payload;
          });
          const expected = await Promise.all(payloads.map(hex));
          const received = [];
          let maxGapMs = 0;
          let lastProgress;
          let started;
          const collect = (event) => {
            const now = performance.now();
            maxGapMs = Math.max(maxGapMs, now - lastProgress);
            lastProgress = now;
            received.push(hex(event.data));
          };
          socket.addEventListener('message', collect);
          try {
            started = lastProgress = performance.now();
            const before = link.attempts.length;
            socket.send(payloads[0]);
            window.interruptResumeCarrier(path);
            const until = started + 12000;
            for (const [index, payload] of payloads.entries()) {
              if (index > 0) socket.send(payload);
              while (received.length <= index || link.attempts.length === before) {
                if (performance.now() >= until)
                  throw new Error('interrupted carrier did not resume: ' + path);
                await new Promise((resolve) => setTimeout(resolve, 4));
              }
            }
            const actual = await Promise.all(received);
            if (
              actual.length !== expected.length ||
              actual.some((hash, index) => hash !== expected[index]) ||
              socket.readyState !== WebSocket.OPEN
            )
              throw new Error('interrupted stream lost, duplicated or reordered data: ' + path);
            const elapsedMs = lastProgress - started;
            const bytes = echo.byteLength * payloads.length;
            resumeMetrics.push({
              interrupted: path,
              to: link.path,
              maxGapMs,
              elapsedMs,
              bytes,
              echoMiBps: bytes / 1024 ** 2 / (elapsedMs / 1000),
            });
          } finally {
            socket.removeEventListener('message', collect);
          }
        }
      }
      let maintenanceTask;
      let recovery;
      if (recover) {
        const handoff = new AbortController();
        let oldUpdates = 0;
        let maintenanceFailure;
        maintenanceTask = sdk.maintainSessionLease({
          origin: location.origin,
          productID,
          session: leaseSession,
          csrfToken: csrf,
          control,
          handoffSignal: handoff.signal,
          onUpdate: (next) => {
            leaseSession = next;
            oldUpdates++;
          },
        });
        maintenanceTask.catch((error) => {
          maintenanceFailure = error;
        });
        await deadline(
          (async () => {
            while (oldUpdates === 0) {
              if (maintenanceFailure) throw maintenanceFailure;
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
          })(),
          15000,
          'old maintenance did not confirm renewal',
        );
        const oldLink = link,
          oldControl = control,
          oldAuthority = leaseSession,
          oldClosed = businessClosed;
        const write = Uint8Array.from({ length: 131072 }, (_, index) => index % 239);
        const failedWrite = oldLink.http
          .request(`/${productID}/webclient/http/write-once`, { method: 'POST', body: write })
          .then(
            () => false,
            () => true,
          );
        await waitStats(
          (value) => value.write_started === 1 && value.write_bytes === write.byteLength,
          'write did not reach actual backend',
        );
        const interruptedAt = performance.now();
        if (mode === 'rtc') window.interruptRTCData();
        else await window.interruptProductRelay();
        if (!(await deadline(failedWrite, 5000, 'old write did not fail after transport loss')))
          throw new Error('old pending write succeeded after interruption');
        await deadline(oldClosed, 5000, 'old business socket remained open');
        const writeCancellation = await waitStats(
          (value) => value.write_cancelled === 1,
          'old backend write not cancelled',
          interruptedAt,
        );
        let oldSession;
        if (controlRecover) {
          await deadline(signalClosed, 5000, 'old signaling remained open');
          const stopped = await deadline(
            maintenanceTask.then(
              () => false,
              () => true,
            ),
            1000,
            'old maintenance survived control interruption',
          );
          if (!stopped) throw new Error('control loss reported successful handoff');
          oldSession = oldAuthority;
        } else {
          handoff.abort();
          oldSession = await deadline(maintenanceTask, 10000, 'maintenance handoff pending');
        }
        if (!controlRecover && signal.readyState !== 1)
          throw new Error('data-only interruption unexpectedly destroyed signaling owner');
        const button = document.createElement('button');
        button.textContent = '重新连接';
        document.body.append(button);
        const confirmed = await new Promise((resolve) =>
          button.addEventListener('click', (event) => resolve(event.isTrusted), { once: true }),
        );
        if (!confirmed) throw new Error('recovery requires explicit user action');
        button.remove();
        let next;
        // RTC隧道结束会终止Native原协商实例；恢复须重新授权，不能复用终态实例。
        if (controlRecover || mode === 'rtc') {
          const response = await fetch(`/${productID}/api/v2/sessions/`, {
            method: 'POST',
            headers: { ...headers, 'X-Request-ID': crypto.randomUUID() },
            body: JSON.stringify({
              device_id: oldSession.device_id,
              capability: oldSession.capability,
              target_id: oldSession.target_id,
              requested_scopes: ['session.connect'],
            }),
          });
          if (response.status !== 201) throw new Error(`recovery create status ${response.status}`);
          next = (await response.json()).data;
          await window.registerProductSession(next.session_id, csrf);
          if (next.session_id === oldSession.session_id)
            throw new Error('fresh authorization reused old SID');
        } else
          next = await sdk.negotiateSession({
            origin: location.origin,
            productID,
            session: oldSession,
            path: 'websocket',
            csrfToken: csrf,
            requestID: crypto.randomUUID(),
          });
        const nextSignal = await openProductSignal(next);
        control = new sdk.SignalControl(nextSignal, {
          connectionGeneration: next.connection_generation,
          sessionID: next.session_id,
          negotiationGeneration: next.negotiation_generation,
        });
        await control.requestRelay({ timeoutMs: 10000 });
        link = await sdk.connectRelay({
          url: next.relay_url,
          deviceBind: { type: 'device.bind', token: next.grant },
          grant: next.grant,
          context: {
            ...remoteContext,
            sessionID: next.session_id,
            generation: next.negotiation_generation,
          },
          timeoutMs: 10000,
        });
        leaseSession = next;
        let newUpdates = 0;
        maintenanceFailure = undefined;
        maintenanceTask = sdk.maintainSessionLease({
          origin: location.origin,
          productID,
          session: leaseSession,
          csrfToken: csrf,
          control,
          onUpdate: (updated) => {
            leaseSession = updated;
            newUpdates++;
          },
        });
        maintenanceTask.catch((error) => {
          maintenanceFailure = error;
        });
        await oldLink.close();
        oldControl.close();
        await sdk.releaseSession({
          origin: location.origin,
          productID,
          session: oldSession,
          csrfToken: csrf,
          requestID: crypto.randomUUID(),
        });
        socket = link.openSocket(
          `${location.origin.replace('https:', 'wss:')}/${productID}/webclient/http/ws`,
        );
        socket.binaryType = 'arraybuffer';
        await deadline(
          new Promise((resolve, reject) => {
            socket.addEventListener('open', resolve, { once: true });
            socket.addEventListener(
              'error',
              () => reject(new Error('recovered business WS failed')),
              { once: true },
            );
          }),
          5000,
          'recovered business WS pending',
        );
        businessClosed = new Promise((resolve) =>
          socket.addEventListener('close', resolve, { once: true }),
        );
        const repeated = new Promise((resolve) =>
          socket.addEventListener('message', (event) => resolve(event.data), { once: true }),
        );
        socket.send(echo);
        const bytes = await deadline(repeated, 5000, 'recovered business echo pending');
        if (!(bytes instanceof ArrayBuffer) || (await hex(bytes)) !== (await hex(echo)))
          throw new Error('recovered business integrity');
        await deadline(
          (async () => {
            while (newUpdates === 0) {
              if (maintenanceFailure) throw maintenanceFailure;
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
          })(),
          15000,
          'replacement maintenance did not confirm renewal',
        );
        const observed = await stats();
        if (
          observed.write_started !== 1 ||
          observed.write_cancelled !== 1 ||
          observed.write_sha256 !== (await hex(write))
        )
          throw new Error('uncertain write was replayed or altered');
        recovery = {
          generation: next.negotiation_generation,
          oldFailed: true,
          explicit: true,
          sameSession: next.session_id === oldSession.session_id,
          controlLost: controlRecover,
          interruptedPath: mode === 'rtc' ? 'rtc-datachannel' : 'websocket',
          replacementPath: 'websocket',
          writeCount: observed.write_started,
          writeCancelled: observed.write_cancelled,
          writeCancelMs: writeCancellation.observedWaitMs,
          oldUpdates,
          newUpdates,
        };
      }
      let renewal;
      if (rolling) {
        const started = performance.now();
        let applied = leaseSession;
        let count = 0;
        let failure;
        maintenanceTask = sdk.maintainSessionLease({
          origin: location.origin,
          productID,
          session: leaseSession,
          csrfToken: csrf,
          control,
          onUpdate: (next) => {
            applied = next;
            count++;
          },
        });
        maintenanceTask.catch((error) => {
          failure = error;
        });
        while (performance.now() - started < 61000) {
          await new Promise((resolve) =>
            setTimeout(resolve, Math.min(1000, 61000 - (performance.now() - started))),
          );
          if (failure) throw new Error(`rolling renewal stopped early: ${failure.message}`);
        }
        if (count < 5) throw new Error('rolling renewal did not advance enough lease versions');
        const repeated = new Promise((resolve) =>
          socket.addEventListener('message', (event) => resolve(event.data), { once: true }),
        );
        socket.send(echo);
        const bytes = await deadline(repeated, 5000, 'rolling business WS echo pending');
        if (
          !(bytes instanceof ArrayBuffer) ||
          (await hex(bytes)) !== (await hex(echo)) ||
          signal.readyState !== 1
        )
          throw new Error('rolling lease lost original business flow');
        renewal = {
          version: applied.lease_version,
          baseVersion: leaseSession.lease_version,
          elapsedMs: performance.now() - started,
          sameFlow: true,
          count,
          managed: true,
          crossedOriginalLease: Date.now() > Date.parse(leaseSession.lease_expires_at),
        };
      } else if (renew) {
        const started = performance.now();
        const startedEpoch = Date.now();
        await new Promise((resolve) => setTimeout(resolve, 10000));
        const requestID = crypto.randomUUID();
        const options = {
          origin: location.origin,
          productID,
          session: leaseSession,
          csrfToken: csrf,
          requestID,
          control,
          timeoutMs: 15000,
        };
        let applied = await sdk.renewSession(options);
        let renewalCount = 1;
        const retried = await sdk.renewSession(options);
        if (
          applied.grant !== retried.grant ||
          applied.lease_expires_at !== retried.lease_expires_at
        )
          throw new Error('SDK renewal retry changed lease');
        const requiredDuration =
          mode === 'rtc'
            ? Math.max(31000, Date.parse(leaseSession.lease_expires_at) - startedEpoch + 200)
            : 31000;
        while (performance.now() - started < requiredDuration) {
          const remaining = requiredDuration - (performance.now() - started);
          const untilRenewal = Date.parse(applied.lease_expires_at) - Date.now() - 7000;
          await new Promise((resolve) =>
            setTimeout(resolve, Math.max(0, Math.min(remaining, untilRenewal))),
          );
          if (performance.now() - started >= requiredDuration) break;
          if (++renewalCount > 8) throw new Error('browser renewal count exceeded');
          const nextOptions = { ...options, session: applied, requestID: crypto.randomUUID() };
          applied = await sdk.renewSession(nextOptions);
          const retry = await sdk.renewSession(nextOptions);
          if (retry.grant !== applied.grant || retry.lease_expires_at !== applied.lease_expires_at)
            throw new Error('repeated SDK renewal changed lease');
        }
        const repeated = new Promise((resolve) =>
          socket.addEventListener('message', (event) => resolve(event.data), { once: true }),
        );
        socket.send(echo);
        const bytes = await deadline(repeated, 5000, 'renewed business WS echo pending').catch(
          async (error) => {
            const observedPair = await link.selectedPair().catch(() => null);
            throw new Error(
              `${error.message}; signal=${signal.readyState}; business=${socket.readyState}; appliedVersion=${control.lease?.lease_version}; oldRemainingMs=${Date.parse(data.lease_expires_at) - Date.now()}; renewedRemainingMs=${Date.parse(applied.lease_expires_at) - Date.now()}; pair=${JSON.stringify(observedPair)}`,
            );
          },
        );
        if (
          !(bytes instanceof ArrayBuffer) ||
          (await hex(bytes)) !== (await hex(echo)) ||
          signal.readyState !== 1
        )
          throw new Error('renewal replaced or closed original business flow');
        renewal = {
          version: applied.lease_version,
          baseVersion: leaseSession.lease_version,
          elapsedMs: performance.now() - started,
          sameFlow: true,
          count: renewalCount,
          crossedOriginalLease: Date.now() > Date.parse(leaseSession.lease_expires_at),
        };
      }
      const abort = new AbortController();
      const aborted = link.http
        .request(`/${productID}/webclient/http/slow`, { signal: abort.signal })
        .then(
          () => 'unexpected success',
          (error) => error.name,
        );
      await waitStats((value) => value.slow_started === 1, 'first slow request absent');
      const abortAt = performance.now();
      abort.abort();
      if ((await deadline(aborted, 5000, 'abort pending')) !== 'AbortError')
        throw new Error('abort semantics');
      const abortStatus = await waitStats(
        (value) => value.slow_cancelled === 1,
        'abort did not cancel backend',
        abortAt,
      );
      const recovered = await link.http.request(`/${productID}/webclient/http/payload`);
      if ((await hex(await recovered.arrayBuffer())) !== expectedDownload)
        throw new Error('flow abort closed session');
      const pending = link.http.request(`/${productID}/webclient/http/slow`).then(
        () => true,
        () => false,
      );
      await waitStats((value) => value.slow_started === 2, 'second slow request absent');
      if (failureMode === 'throw') throw new Error('forced product fixture failure');
      if (failureMode === 'stall') await new Promise(() => {});
      const revokeAt = performance.now();
      const revoked = await deadline(
        fetch(
          revokeKind === 'parent'
            ? `/${productID}/api/v2/browser/logout/`
            : `/${productID}/api/v2/sessions/${leaseSession.session_id}/`,
          {
            method: revokeKind === 'parent' ? 'POST' : 'DELETE',
            headers: { 'X-CSRF-Token': csrf, 'X-Request-ID': crypto.randomUUID() },
          },
        ),
        5000,
        'product revoke request pending',
      );
      if (revoked.status !== (revokeKind === 'parent' ? 200 : 204))
        throw new Error('product revoke status');
      sessionRevoked = true;
      await window.forgetProductSession(leaseSession.session_id, revokeKind === 'parent');
      const final = await waitStats(
        (value) => value.slow_cancelled === 2,
        'revoke did not cancel backend',
        revokeAt,
      );
      if (await deadline(pending, 5000, 'revoked request pending'))
        throw new Error('revoked request succeeded');
      await deadline(
        Promise.all([signalClosed, businessClosed]),
        Math.max(1, 5000 - (performance.now() - revokeAt)),
        'revoke left connections open',
      );
      if (
        !final.native_ready ||
        final.credential_leak ||
        final.backend_requests !== (recover ? 9 : 7)
      )
        throw new Error('Native isolation or credential leak');
      if (maintenanceTask)
        await deadline(
          maintenanceTask.catch(() => {}),
          1000,
          'lease maintenance did not stop after revoke',
        );
      await link.close();
      control?.close();
      return {
        passed: true,
        mode,
        automatic,
        resumePaths,
        resumeMetrics,
        renewal,
        recovery,
        pair,
        downloadBytes: download.byteLength,
        uploadBytes: upload.byteLength,
        webSocketBytes: echo.byteLength,
        aborted: true,
        bodyCancelled: true,
        bodyCancelCount: final.body_cancelled,
        slowCancelCount: final.slow_cancelled,
        backendRequests: final.backend_requests,
        signalClosed: true,
        businessClosed: true,
        revokeKind,
        cancellationMs: {
          body: bodyStatus.observedWaitMs,
          abort: abortStatus.observedWaitMs,
          revoke: performance.now() - revokeAt,
        },
        downloadSHA256: await hex(download),
        uploadSHA256: await hex(upload),
        revoked: true,
        nativeReady: final.native_ready,
      };
    },
    {
      productID,
      mode: process.env.REMOTE_ACCESS_PRODUCT_MODE,
      revokeKind: process.env.REMOTE_ACCESS_PRODUCT_REVOKE,
      expectedDownload: process.env.REMOTE_ACCESS_PRODUCT_DOWNLOAD_SHA256,
      renew: process.env.REMOTE_ACCESS_PRODUCT_RENEW === 'true',
      rolling: process.env.REMOTE_ACCESS_PRODUCT_ROLLING === 'true',
      recover: process.env.REMOTE_ACCESS_PRODUCT_RECOVER === 'true',
      controlRecover: process.env.REMOTE_ACCESS_PRODUCT_CONTROL_RECOVER === 'true',
      resumeTURN: process.env.REMOTE_ACCESS_PRODUCT_RESUME_TURN === 'true',
      resumeFallback: process.env.REMOTE_ACCESS_PRODUCT_RESUME_FALLBACK ?? '',
      failureMode: process.env.REMOTE_ACCESS_PRODUCT_FAILURE_MODE ?? '',
    },
  );
  const evaluationBudget =
    process.env.REMOTE_ACCESS_PRODUCT_FAILURE_MODE === 'stall'
      ? 10000
      : process.env.REMOTE_ACCESS_PRODUCT_MODE === 'resume'
        ? 60000
        : process.env.REMOTE_ACCESS_PRODUCT_ROLLING === 'true'
          ? 120000
          : 70000;
  const evaluation = lifecycle.wait(evaluationTask, evaluationBudget);
  if (process.env.REMOTE_ACCESS_PRODUCT_RECOVER === 'true')
    await Promise.race([
      page.getByRole('button', { name: '重新连接' }).click({ timeout: 20000 }),
      evaluation.then(() => {
        throw new Error('recovery finished before explicit user action');
      }),
    ]);
  const result = await evaluation;
  if (targetBlocks().http !== 2 || targetBlocks().websocket !== 2)
    throw new Error('business attempted forbidden target');
  if (
    globalOrigin &&
    globalOrigin !== origin &&
    (blockedGlobalHTTP !== 1 || blockedGlobalWebSocket !== 1)
  )
    throw new Error('business attempted direct Global entry');
  if (process.env.REMOTE_ACCESS_PRODUCT_MODE === 'automatic') {
    if (faultCandidates < 1) throw new Error('ICE fault did not intercept real candidates');
    result.automatic.candidatesRewritten = faultCandidates;
    result.automatic.fault = 'unreachable-loopback-candidates';
  }
  if (diagnostics.snapshot().pageErrors) throw new Error('product page error');
  output = {
    ...result,
    browserVersion: browser.version(),
    blockedHTTP: targetBlocks().http,
    blockedWebSocket: targetBlocks().websocket,
    blockedGlobalHTTP,
    blockedGlobalWebSocket,
  };
} catch {
  console.error(
    JSON.stringify({
      passed: false,
      phase,
      error: 'product_remote_validation_failed',
      ...diagnostics.snapshot(),
    }),
  );
  process.exitCode = 1;
} finally {
  const cleanup = await lifecycle.close();
  try {
    await browser?.close();
  } catch {
    process.exitCode = 1;
    console.error(
      JSON.stringify({ passed: false, phase: 'cleanup', error: 'product_browser_close_failed' }),
    );
  }
  if (process.exitCode === 1)
    console.error(JSON.stringify({ kind: 'product_fixture_cleanup', ...cleanup }));
  if (!cleanup.pageClosed || cleanup.pending) {
    console.error(
      JSON.stringify({
        passed: false,
        phase: 'cleanup',
        error: 'product_fixture_cleanup_pending',
        ...cleanup,
      }),
    );
    process.exitCode = 1;
  }
}
if (process.exitCode !== 1 && output) console.log(JSON.stringify(output));
