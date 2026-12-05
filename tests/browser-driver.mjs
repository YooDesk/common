// 真正的 Chromium SDK→Connector 驱动；仅输出验证结果，不输出测试身份/SDP。
import { productID } from './product-id.mjs';
import { chromium } from 'playwright';
import { scopeFixtureCredentials, installLoadHistogram, pageErrorCounter, phaseReporter } from './load-harness.mjs';
let browser;
let disposeCredentials;
const phases = phaseReporter((line) => console.error(line));
let errorCount = () => 0;
try {
  browser = await chromium.launch({
    ...(process.env.REMOTE_ACCESS_QA_BROWSER ? { executablePath: process.env.REMOTE_ACCESS_QA_BROWSER } : { channel: 'chromium' }),
    headless: true,
    args: [`--ignore-certificate-errors-spki-list=${process.env.REMOTE_ACCESS_TEST_SPKI}`],
  });
  const context = await browser.newContext();
  await context.addInitScript(installLoadHistogram, productID);
  const page = await context.newPage();
  disposeCredentials = await scopeFixtureCredentials(page, process.env.REMOTE_ACCESS_TEST_PAGE_URL, process.env.REMOTE_ACCESS_TEST_TOKEN);
  await page.exposeFunction('testPhase', (value) => phases.report(value));
  errorCount = pageErrorCounter(page);
  await page.goto(process.env.REMOTE_ACCESS_TEST_PAGE_URL);
  const result = await page.evaluate(async (productID) => {
    const sdk = globalThis[`${productID}-transport-sdk`];
    const options = await (await fetch(`/${productID}/test/bootstrap/`)).json();
    const signalProtocols = (token) => {
      if (typeof token !== 'string' || !/^[A-Za-z0-9._~-]{1,4096}$/.test(token)) throw new Error('fixture signaling credential required');
      // Native browser WebSockets cannot set an Authorization header. Offer
      // the existing fixture bind credential only on this same-origin channel.
      return ['raccess.signal.v2', 'fixture.auth.' + token];
    };
    if (options.signed && options.grant.split('.').length !== 3)
      throw new Error('signed session grant required');
    const ws =
      options.automatic || (options.transport === 'websocket' && !options.controlV2)
        ? null
        : new WebSocket(
            location.origin.replace('https:', 'wss:') + `/${productID}/test/signal/`,
            signalProtocols(options.deviceAccessToken),
          );
    let resolveReady;
    let rejectReady;
    let resolveAnswer;
    let rejectAnswer;
    let resolveStats;
    const ready = new Promise((yes, no) => {
      resolveReady = yes;
      rejectReady = no;
    });
    const candidates = new Set();
    let link;
    let signalControl;
    try {
      if (options.automatic) {
        const rewriteCandidate = (candidate) => {
          const fields = candidate.split(' ');
          if (fields.length < 8)
            throw new Error('fault injection received malformed ICE candidate');
          fields[4] = options.blackhole.ip;
          fields[5] = String(options.blackhole.port);
          return fields.join(' ');
        };
        const blackhole = (text) => {
          const message = JSON.parse(text);
          if (message.payload.sdp)
            message.payload.sdp = message.payload.sdp
              .split('\r\n')
              .map((line) =>
                line.startsWith('a=candidate:') ? 'a=' + rewriteCandidate(line.slice(2)) : line,
              )
              .join('\r\n');
          if (message.type === 'ice_candidate' && message.payload.candidate?.candidate)
            message.payload.candidate.candidate = rewriteCandidate(
              message.payload.candidate.candidate,
            );
          return JSON.stringify(message);
        };
        link = await sdk.connectPreferredControl({
          context: options.context,
          policy: { allowTURN: true, allowWSS: true },
          timeoutMs: 7000,
          async prepare(path) {
            const response = await fetch(`/${productID}/test/prepare/?path=` + path);
            if (!response.ok) throw new Error('transport preparation denied');
            return response.json();
          },
          async openSignal(approved) {
            const native = new WebSocket(
              location.origin.replace('https:', 'wss:') +
                `/${productID}/test/signal/?generation=` +
                approved.context.generation,
              signalProtocols(approved.deviceBind?.token),
            );
            await new Promise((resolve, reject) => {
              native.addEventListener('open', resolve, { once: true });
              native.addEventListener(
                'error',
                () => reject(new Error('automatic signaling failed')),
                { once: true },
              );
            });
            if (!approved.injectBlackhole) return native;
            // 测试专用：双向候选地址指向真实丢包 UDP 端点，使用原生 PC 等待真实 ICE 超时。
            const proxy = new EventTarget();
            for (const property of ['protocol', 'readyState', 'bufferedAmount'])
              Object.defineProperty(proxy, property, { get: () => native[property] });
            proxy.send = (text) => native.send(blackhole(text));
            proxy.close = (...args) => native.close(...args);
            native.addEventListener('message', (event) =>
              proxy.dispatchEvent(new MessageEvent('message', { data: blackhole(event.data) })),
            );
            for (const type of ['close', 'error'])
              native.addEventListener(type, () => proxy.dispatchEvent(new Event(type)));
            return proxy;
          },
        });
        await window.testPhase('automatic-' + link.path);
      } else if (ws) {
        if (options.controlV2) {
          await new Promise((resolve, reject) => {
            ws.addEventListener('open', resolve, { once: true });
            ws.addEventListener('error', () => reject(new Error('v2 signal connection failed')), {
              once: true,
            });
          });
          signalControl = new sdk.SignalControl(ws, {
            connectionGeneration: options.connectionGeneration,
            sessionID: options.context.sessionID,
            negotiationGeneration: options.context.generation,
          });
        } else {
          ws.addEventListener(
            'open',
            () =>
              ws.send(JSON.stringify({ type: 'device.bind', token: options.deviceAccessToken })),
            { once: true },
          );
          ws.addEventListener('error', () => {
            rejectReady(new Error('signal connection failed'));
            rejectAnswer?.(new Error('signal connection failed'));
          });
          ws.addEventListener('message', (event) => {
            const message = JSON.parse(event.data);
            if (message.type === 'ready') resolveReady();
            else if (message.type === 'answer') resolveAnswer({ type: 'answer', sdp: message.sdp });
            else if (message.type === 'candidate') {
              for (const receive of candidates) receive(message.candidate);
            } else if (message.type === 'stats') resolveStats(message);
            else throw new Error('unsupported fixture signal');
          });
          await ready;
        }
        await window.testPhase('signal-ready');
        if (options.controlV2 && options.transport === 'websocket') {
          await signalControl.requestRelay();
          link = await sdk.connectRelay({
            url: `/${productID}/sessions/test-session/relay/`,
            context: options.context,
            grant: options.grant,
            deviceBind: { type: 'device.bind', token: options.deviceAccessToken },
            timeoutMs: 20000,
          });
        } else {
          link = await sdk.connectRTC({
            configuration: options.configuration,
            context: options.context,
            grant: options.grant,
            timeoutMs: 20000,
            signaling: signalControl ?? {
              onClose(receive) {
                const closed = () => receive(new Error('fixture signaling closed'));
                ws.addEventListener('close', closed);
                ws.addEventListener('error', closed);
                return () => {
                  ws.removeEventListener('close', closed);
                  ws.removeEventListener('error', closed);
                };
              },
              onCandidate(receive) {
                candidates.add(receive);
                return () => candidates.delete(receive);
              },
              exchangeOffer(offer) {
                return new Promise((yes, no) => {
                  resolveAnswer = yes;
                  rejectAnswer = no;
                  ws.send(JSON.stringify({ type: 'offer', sdp: offer.sdp }));
                });
              },
            },
          });
        }
      } else {
        link = await sdk.connectRelay({
          url: `/${productID}/sessions/test-session/relay/`,
          context: options.context,
          grant: options.grant,
          deviceBind: { type: 'device.bind', token: options.deviceAccessToken },
          timeoutMs: 20000,
        });
      }
    } catch (error) {
      ws?.close();
      if (options.expectBindFailure) {
        if (error.message !== 'session binding denied') throw error;
        return { denied: true };
      }
      throw error;
    }
    if (options.expectBindFailure) {
      link.close();
      ws?.close();
      throw new Error('invalid grant was accepted');
    }
    const removeShim = sdk.installShim(link);
    try {
      await window.testPhase('bound');
      const hash = async (bytes) =>
        [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');
      if (options.viewerRate) {
        const size = options.viewerRate;
        const payload = new Uint8Array(size).fill(97);
        const expectedHash = await hash(payload);
        const measured = async (operation) => {
          const started = performance.now();
          await operation();
          const elapsed = performance.now() - started;
          if (elapsed > 8000) throw new Error('limited transfer made insufficient progress');
          return elapsed;
        };
        const uploadMS = await measured(async () => {
          const response = await fetch(`/${productID}/webclient/http/upload`, {
            method: 'POST',
            body: payload,
            signal: AbortSignal.timeout(8000),
          });
          if (!response.ok || (await response.text()) !== expectedHash)
            throw new Error('limited upload integrity');
        });
        const downloadMS = await measured(async () => {
          await Promise.all(
            [0, 1].map(async () => {
              const response = await fetch(`/${productID}/webclient/http/download?size=${size}`, {
                signal: AbortSignal.timeout(8000),
              });
              if (!response.ok || (await hash(await response.arrayBuffer())) !== expectedHash)
                throw new Error('limited download integrity');
            }),
          );
        });
        const socket = new WebSocket(
          location.origin.replace('https:', 'wss:') + `/${productID}/webclient/http/ws`,
          ['test.echo.v1'],
        );
        socket.binaryType = 'arraybuffer';
        try {
          await new Promise((resolve, reject) => {
            socket.onopen = resolve;
            socket.onerror = () => reject(new Error('limited WebSocket open failed'));
          });
          const webSocketMS = await measured(async () => {
            const result = await new Promise((resolve, reject) => {
              const timeout = setTimeout(
                () => reject(new Error('limited WebSocket timed out')),
                8000,
              );
              socket.onmessage = ({ data }) => {
                clearTimeout(timeout);
                resolve(data);
              };
              socket.send(payload);
            });
            if ((await hash(result)) !== expectedHash)
              throw new Error('limited WebSocket integrity');
          });
          return {
            signed: options.signed,
            rate: { uploadMS, downloadMS, webSocketMS },
            selectedPair: await link.selectedPair(),
          };
        } finally {
          socket.close();
        }
      }
      let boundaryReport;
      const boundaryStatus = async () => (await fetch(`/${productID}/test/boundary-status/`)).json();
      const waitBoundary = async (predicate) => {
        const deadline = performance.now() + 5000;
        while (performance.now() < deadline) {
          const status = await boundaryStatus();
          if (predicate(status)) return status;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        throw new Error('backend resources did not close after cancellation');
      };
      if (options.expiry) {
        const held = await fetch(`/${productID}/webclient/http/hold`);
        const pendingRead = held.body
          .getReader()
          .read()
          .then(
            ({ done }) => done,
            () => true,
          );
        const socket = new WebSocket(
          location.origin.replace('https:', 'wss:') + `/${productID}/webclient/http/ws`,
          ['test.echo.v1'],
        );
        const closed = new Promise((resolve) =>
          socket.addEventListener('close', resolve, { once: true }),
        );
        await new Promise((resolve, reject) => {
          socket.addEventListener('open', resolve, { once: true });
          socket.addEventListener(
            'error',
            () => reject(new Error('expiry socket failed before open')),
            { once: true },
          );
        });
        const remaining = options.leaseExpiresAt * 1000 - Date.now();
        if (remaining < 1000) throw new Error('expiry test did not establish before deadline');
        await new Promise((resolve) => setTimeout(resolve, remaining - 500));
        if (socket.readyState !== WebSocket.OPEN || (await boundaryStatus()).holdActive !== 1)
          throw new Error('resources closed before authoritative expiry');
        const expiryDeadline = new Promise((_, reject) =>
          setTimeout(() => reject(new Error('resources survived expired lease')), 8000),
        );
        const [httpClosed] = await Promise.race([
          Promise.all([pendingRead, closed]),
          expiryDeadline,
        ]);
        if (!httpClosed) throw new Error('expired HTTP response did not close');
        const released = await waitBoundary((s) => s.active === 0 && s.holdActive === 0);
        let denied = false;
        try {
          const response = await fetch(`/${productID}/webclient/http/download?size=4096`, {
            signal: AbortSignal.timeout(2000),
          });
          await response.arrayBuffer();
        } catch {
          denied = true;
        }
        if (!denied || (await boundaryStatus()).calls !== released.calls)
          throw new Error('expired session reached backend');
        return {
          signed: true,
          expiry: {
            httpClosed: true,
            websocketClosed: true,
            newRequestsDenied: true,
            backendActive: 0,
          },
        };
      }
      if (options.boundaries) {
        const abort = new AbortController();
        const held = await fetch(`/${productID}/webclient/http/hold`, { signal: abort.signal });
        await waitBoundary((s) => s.holdActive === 1);
        abort.abort();
        let aborted = false;
        try {
          await held.body.getReader().read();
        } catch (error) {
          if (error.name !== 'AbortError') throw error;
          aborted = true;
        }
        if (!aborted) throw new Error('aborted response remained readable');
        await waitBoundary((s) => s.holdCanceled === 1 && s.holdActive === 0);
        const canceled = await fetch(`/${productID}/webclient/http/hold`);
        await canceled.body.cancel();
        await waitBoundary((s) => s.holdCanceled === 2 && s.holdActive === 0);
        const slow = await fetch(`/${productID}/webclient/http/slow`);
        const reader = slow.body.getReader();
        await new Promise((resolve) => setTimeout(resolve, 300));
        const stalled = await boundaryStatus();
        if (
          stalled.slowActive !== 1 ||
          stalled.slowBytes <= 0 ||
          stalled.slowBytes >= 4 * 1024 * 1024
        )
          throw new Error('unread response did not apply bounded backpressure');
        const independent = await fetch(`/${productID}/webclient/http/download?size=4096`, {
          signal: AbortSignal.timeout(3000),
        });
        if ((await independent.arrayBuffer()).byteLength !== 4096)
          throw new Error('slow stream blocked independent request');
        let consumed = 0;
        while (consumed < 128 * 1024) {
          const { value, done } = await reader.read();
          if (done || value.some((byte) => byte !== 97))
            throw new Error('resumed response integrity failed');
          consumed += value.byteLength;
        }
        await reader.cancel();
        await waitBoundary((s) => s.slowActive === 0 && s.slowFinished === 1);
        boundaryReport = {
          abort: true,
          bodyCancel: true,
          slowRead: true,
          independentRequest: true,
          unreadBackendBytes: stalled.slowBytes,
        };
        await window.testPhase('cancellation-slow-read-passed');
      }
      if (options.rateProbe) {
        const payload = new Uint8Array(8192).fill(97);
        const rateProbe = [];
        let started = performance.now();
        const upload = await fetch(`/${productID}/webclient/http/upload`, { method: 'POST', body: payload });
        if (upload.status !== 200 || await upload.text() !== await hash(payload)) throw new Error('rate upload integrity');
        rateProbe.push(performance.now() - started);
        started = performance.now();
        const download = await fetch(`/${productID}/webclient/http/download?size=8192`);
        if (download.status !== 200 || await hash(await download.arrayBuffer()) !== await hash(payload)) throw new Error('rate download integrity');
        rateProbe.push(performance.now() - started);
        const socket = new WebSocket(location.origin.replace('https:', 'wss:') + `/${productID}/webclient/http/ws`, ['test.echo.v1']);
        socket.binaryType = 'arraybuffer';
        await new Promise((yes, no) => { socket.onopen = yes; socket.onerror = no; });
        started = performance.now();
        const echoed = new Promise((yes, no) => { socket.onmessage = event => yes(event.data); socket.onerror = no; });
        socket.send(payload);
        if (await hash(await echoed) !== await hash(payload)) throw new Error('rate WebSocket integrity');
        rateProbe.push(performance.now() - started);
        socket.close();
        return { rateProbe, selectedPair: await link.selectedPair() };
      }
      const transfers = [];
      for (const size of [4096, 16 * 1024 * 1024]) {
        const payload = new Uint8Array(size).fill(97);
        const uploaded = await fetch(`/${productID}/webclient/http/upload`, {
          method: 'POST',
          body: payload,
        });
        if (uploaded.status !== 200 || (await uploaded.text()) !== (await hash(payload)))
          throw new Error(`upload integrity: ${size}`);
        await window.testPhase(`uploaded-${size}`);
        const downloaded = await fetch(`/${productID}/webclient/http/download?size=${size}`);
        const bytes = await downloaded.arrayBuffer();
        if (
          downloaded.status !== 200 ||
          bytes.byteLength !== size ||
          (await hash(bytes)) !== (await hash(payload))
        )
          throw new Error(`download integrity: ${size}`);
        transfers.push({ size, upload: true, download: true });
        await window.testPhase(`downloaded-${size}`);
      }
      const selectedPair = await link.selectedPair();
      const socket = new WebSocket(
        location.origin.replace('https:', 'wss:') + `/${productID}/webclient/http/ws`,
        ['test.echo.v1'],
      );
      socket.binaryType = 'arraybuffer';
      await new Promise((yes, no) => {
        socket.onopen = yes;
        socket.onerror = () => no(new Error('SDK WebSocket failed'));
      });
      await window.testPhase('websocket-open');
      if (socket.protocol !== 'test.echo.v1') throw new Error('WebSocket subprotocol mismatch');
      if (options.holdLeaseSeconds) {
        await window.testPhase('holding-original-lease');
        for (let elapsed = 0; elapsed < options.holdLeaseSeconds;) {
          const wait = Math.min(20, options.holdLeaseSeconds - elapsed);
          await new Promise((resolve) => setTimeout(resolve, wait * 1000));
          elapsed += wait;
          const status = await (await fetch(`/${productID}/test/lease-status/`)).json();
          if (status.rejected !== 0 || socket.readyState !== WebSocket.OPEN)
            throw new Error('signed lease failed while holding WebSocket');
          await window.testPhase(`lease-acks-${status.accepted}`);
        }
        if (socket.readyState !== WebSocket.OPEN)
          throw new Error('WebSocket expired at original grant deadline');
        const lease = await (await fetch(`/${productID}/test/lease-status/`)).json();
        if (lease.accepted < Math.floor(options.holdLeaseSeconds / 20) || lease.rejected !== 0)
          throw new Error('signed renewals were not acknowledged');
        if (
          options.controlV2 &&
          (!signalControl.lease || BigInt(signalControl.lease.lease_version) < 7n)
        )
          throw new Error('browser did not receive applied lease updates');
        const probe = await fetch(`/${productID}/webclient/http/download?size=1`);
        if (probe.status !== 200 || (await probe.arrayBuffer()).byteLength !== 1)
          throw new Error('HTTP failed after original grant expired');
        await window.testPhase('original-lease-survived');
      }
      let messages = 0;
      for (const size of [0, 5, 65536, 2 * 1024 * 1024]) {
        const payload = new Uint8Array(size).fill(119);
        const echo = new Promise((yes, no) => {
          socket.onmessage = (event) => yes(event.data);
          socket.onerror = () => no(new Error('WebSocket echo failed'));
          socket.onclose = (event) => no(new Error(`WebSocket closed during echo: ${event.code}`));
        });
        socket.send(payload);
        const response = await echo;
        if (
          !(response instanceof ArrayBuffer) ||
          response.byteLength !== size ||
          (await hash(response)) !== (await hash(payload))
        )
          throw new Error(`WebSocket integrity: ${size}`);
        messages++;
      }
      const closed = new Promise((resolve) => {
        socket.onclose = resolve;
      });
      socket.close(1000, 'done');
      const closeEvent = await closed;
      if (closeEvent.code !== 1000 || !closeEvent.wasClean)
        throw new Error('WebSocket close handshake failed');
      const transfer = async (worker, size) => {
        const payload = new Uint8Array(size).fill(97);
        if (worker % 2 === 0) {
          const response = await fetch(`/${productID}/webclient/http/upload`, {
            method: 'POST',
            body: payload,
          });
          const uploadedHash = await response.text();
          const hashMatches = uploadedHash === (await hash(payload));
          if (response.status !== 200 || !hashMatches)
            throw new Error(
              `concurrent upload integrity: status=${response.status} responseBytes=${uploadedHash.length} hashMatches=${hashMatches}`,
            );
        } else {
          const response = await fetch(`/${productID}/webclient/http/download?size=${size}`);
          const body = await response.arrayBuffer();
          if (
            response.status !== 200 ||
            body.byteLength !== size ||
            (await hash(body)) !== (await hash(payload))
          )
            throw new Error('concurrent download integrity');
        }
      };
      await Promise.all(
        Array.from({ length: 128 }, async (_, worker) => {
          for (let round = 0; round < 3; round++) await transfer(worker, 65536);
        }),
      );
      await window.testPhase('http-128-workers');
      await Promise.all(
        Array.from({ length: 64 }, async () => {
          const ws = new WebSocket(
            location.origin.replace('https:', 'wss:') + `/${productID}/webclient/http/ws`,
          );
          ws.binaryType = 'arraybuffer';
          await new Promise((yes, no) => {
            ws.onopen = yes;
            ws.onerror = () => no(new Error('concurrent WebSocket open'));
            ws.onclose = (e) => no(new Error(`concurrent WebSocket closed: ${e.code}`));
          });
          const payload = new Uint8Array(65536).fill(119);
          for (let round = 0; round < 4; round++) {
            const echoed = new Promise((yes, no) => {
              ws.onmessage = (e) => yes(e.data);
              ws.onerror = () => no(new Error('concurrent WebSocket error'));
              ws.onclose = (e) => no(new Error(`concurrent WebSocket closed: ${e.code}`));
            });
            ws.send(payload);
            const data = await echoed;
            if (
              !(data instanceof ArrayBuffer) ||
              data.byteLength !== payload.length ||
              (await hash(data)) !== (await hash(payload))
            )
              throw new Error('concurrent WebSocket integrity');
          }
          const closed = new Promise((resolve) => {
            ws.onclose = resolve;
          });
          ws.close(1000, 'done');
          if ((await closed).code !== 1000) throw new Error('concurrent WebSocket close');
        }),
      );
      await window.testPhase('websocket-64-workers');
      const start = performance.now();
      const deadline = start + options.stressSeconds * 1000;
      let successful = 0;
      const latencies = globalThis[`${productID}-load-histogram`]();
      await Promise.all(
        Array.from({ length: 128 }, async (_, worker) => {
          while (performance.now() < deadline) {
            const begin = performance.now();
            await transfer(worker, 1024 * 1024);
            latencies.record(performance.now() - begin);
            successful++;
          }
        }),
      );
      const seconds = (performance.now() - start) / 1000;
      const stress = {
        workers: 128,
        successful,
        failed: 0,
        seconds,
        MiBPerSecond: successful / seconds,
        p50ms: latencies.percentile(0.5),
        p95ms: latencies.percentile(0.95),
        latencyHistogram: latencies.summary(),
      };
      await window.testPhase('stress-complete');
      if (options.boundaries) {
        await waitBoundary((s) => s.active === 0);
        boundaryReport.backendActiveAfterLoad = 0;
      }
      const stats = new Promise((resolve) => {
        resolveStats = resolve;
      });
      if (ws && !options.controlV2) ws.send(JSON.stringify({ type: 'stats' }));
      const rustPair = ws && !options.controlV2 ? await stats : null;
      return {
        transfers,
        workload: { sharedLinks: 1, httpWorkers: 128, httpRounds: 3, httpOperations: 384, websocketWorkers: 64, basis: 'JavaScript workers; not wire I/O or concurrent sessions' },
        stress,
        websocket: { messages, closeCode: closeEvent.code },
        selectedPair,
        path: link.path,
        attempts: link.attempts,
        negotiationGeneration: link.http.context.generation,
        rustPair,
        leaseVersion: link.leaseVersion,
        signed: options.signed,
        holdLeaseSeconds: options.holdLeaseSeconds,
        boundaries: boundaryReport,
      };
    } finally {
      removeShim();
      link.close();
      signalControl?.close();
      ws?.close();
    }
  }, productID);
  if (errorCount()) throw new Error('fixture page errors');
  console.log(JSON.stringify({ ...result, browserVersion: browser.version(), diagnostics: { ...phases.snapshot(), pageErrors: errorCount() } }));
} catch {
  process.exitCode = 1;
  console.log(JSON.stringify({ passed: false, ...phases.snapshot(), pageErrors: errorCount() }));
} finally {
  await disposeCredentials?.();
  await browser?.close();
}
