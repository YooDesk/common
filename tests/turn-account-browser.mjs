// 普通Chromium经正式TURN授权/信令/SDK访问Rust业务；仅输出候选类型和完整性指标。
import { productID } from './product-id.mjs';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { turnRendererJob, installTurnCleanup } from './turn-fixture-lifecycle.mjs';

let browser;
let phase = 'launch';
const phases = [];
const renewalStatuses = [];
const renewalEvents = [];
const handshakes = [];
const browserErrors = [];
const started = Date.now();
try {
  const job = JSON.parse(await readFile(process.argv[2], 'utf8'));
  browser = await chromium.launch({
    ...(process.env.REMOTE_ACCESS_QA_BROWSER
      ? { executablePath: process.env.REMOTE_ACCESS_QA_BROWSER }
      : { channel: 'chromium' }),
    headless: true,
    args: [`--ignore-certificate-errors-spki-list=${job.spki}`],
  });
  const context = await browser.newContext();
  await context.addInitScript(installTurnCleanup);
  await context.addInitScript(() => {
    const NativePeer = window.RTCPeerConnection;
    window.turnCandidateErrors = [];
    window.turnLocalTypes = [];
    // 只统计帧类型/字节数，不记录流 ID、URL、凭据或 payload。
    window.turnFlow = [];
    window.RTCPeerConnection = class extends NativePeer {
      createDataChannel(...args) {
        const channel = super.createDataChannel(...args);
        const streams = new Map();
        const record = (id) => {
          if (!streams.has(id) && streams.size < 256) {
            const entry = { sent: 0, received: 0, creditIn: 0, creditOut: 0 };
            streams.set(id, entry);
            window.turnFlow.push(entry);
          }
          return streams.get(id);
        };
        const parser = (outbound) => {
          const header = new Uint8Array(12);
          let used = 0,
            remaining = 0,
            stream;
          return (data) => {
            if (!(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) return;
            const bytes =
              data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
            let offset = 0;
            while (offset < bytes.length) {
              if (remaining) {
                const count = Math.min(remaining, bytes.length - offset);
                if (stream) stream[outbound ? 'sent' : 'received'] += count;
                remaining -= count;
                offset += count;
                continue;
              }
              const count = Math.min(12 - used, bytes.length - offset);
              header.set(bytes.subarray(offset, offset + count), used);
              used += count;
              offset += count;
              if (used < 12) continue;
              used = 0;
              const view = new DataView(header.buffer);
              stream = record(view.getUint32(4));
              const length = view.getUint32(8);
              if (header[1] === 0) remaining = length;
              else if (header[1] === 1 && stream)
                stream[outbound ? 'creditOut' : 'creditIn'] += length;
            }
          };
        };
        const sent = parser(true),
          received = parser(false);
        const send = channel.send.bind(channel);
        channel.send = (data) => {
          send(data);
          sent(data);
        };
        channel.addEventListener('message', (event) => received(event.data));
        return channel;
      }
      constructor(...args) {
        super(...args);
        window.turnPeer = this;
        this.addEventListener('icecandidateerror', (event) =>
          window.turnCandidateErrors.push(event.errorCode),
        );
        this.addEventListener('icecandidate', (event) => {
          if (event.candidate) window.turnLocalTypes.push(event.candidate.type);
        });
      }
    };
  });
  await context.addCookies([
    {
      name: `__Host-${productID}_account_session`,
      value: job.token,
      url: job.origin,
      httpOnly: true,
      secure: true,
      sameSite: 'Strict',
    },
    {
      name: `__Host-${productID}_account_csrf`,
      value: job.csrf,
      url: job.origin,
      secure: true,
      sameSite: 'Strict',
    },
  ]);
  let blocked = 0;
  await context.route(`${job.backend}/**`, async (route) => {
    blocked++;
    await route.abort();
  });
  const page = await context.newPage();
  page.on('console', (message) => {
    if (message.type() !== 'error' || browserErrors.length >= 16) return;
    const category = message
      .text()
      .match(/net::ERR_[A-Z_]+|Unexpected response code: \d+|Content Security Policy/g);
    if (category) browserErrors.push(...category);
  });
  page.on('response', (response) => {
    if (new URL(response.url()).pathname.endsWith('/renew/')) {
      renewalStatuses.push(response.status());
      if (renewalEvents.length < 64)
        renewalEvents.push({
          status: response.status(),
          at: Date.now(),
          milliseconds: Date.now() - started,
        });
    }
  });
  await page.exposeFunction('turnPhase', (value) => {
    phase = value;
    phases.push({ phase: value, milliseconds: Date.now() - started });
  });
  phase = 'page';
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  cdp.on('Network.webSocketHandshakeResponseReceived', ({ response }) => {
    if (handshakes.length < 16) handshakes.push(response.status);
  });
  if (job.product_process) {
    // Keep the real HTTPS response's local address space; a synthetic
    // Playwright document is classified as public by Chromium.
    await page.goto(`${job.origin}/${productID}/test/turn/`);
    await page.evaluate(await readFile(new URL('../dist/sdk.js', import.meta.url), 'utf8'));
  } else {
    await page.goto(`${job.origin}/${productID}/test/turn/`);
  }
  phase = 'turn-business';
  const result = await page.evaluate(
    async ({ productID, initial, csrf, backend, download_sha256, turn_ip, business_first }) => {
      const sdk = window[`${productID}-transport-sdk`];
      let session, active, signal, control, link, socket, stopMaintenance, maintenance;
      let succeeded = false;
      try {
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
        const hex = async (data) =>
          [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))]
            .map((v) => v.toString(16).padStart(2, '0'))
            .join('');
        try {
          await fetch(`${backend}/forbidden`, { mode: 'no-cors' });
          throw new Error('direct backend succeeded');
        } catch (error) {
          if (error.message === 'direct backend succeeded') throw error;
        }
        await window.turnPhase('negotiate');
        session = await sdk.negotiateSession({
          origin: location.origin,
          productID,
          session: initial,
          path: 'turn',
          csrfToken: csrf,
          requestID: crypto.randomUUID(),
        });
        active = session;
        await window.turnPhase('signal');
        signal = await deadline(
          new Promise((resolve, reject) => {
            const ws = new WebSocket(
              session.signal_url,
              sdk.signalSubprotocols(session.negotiation_generation),
            );
            signal = ws;
            ws.onopen = () => resolve(ws);
            ws.onerror = () => reject(new Error('signal failed'));
          }),
          5000,
          'signal pending',
        );
        control = new sdk.SignalControl(signal, {
          connectionGeneration: session.connection_generation,
          sessionID: session.session_id,
          negotiationGeneration: session.negotiation_generation,
        });
        await window.turnPhase('ice-config');
        const ice = await control.waitForICE(session, { timeoutMs: 10000 });
        if (ice.ice_transport_policy !== 'relay' || ice.allow_wss !== false)
          throw new Error('TURN policy changed');
        await window.turnPhase('rtc');
        link = await sdk.connectRTC({
          configuration: {
            iceTransportPolicy: ice.ice_transport_policy,
            iceServers: ice.ice_servers.map(({ urls, username, credential }) => ({
              urls,
              username,
              credential,
            })),
          },
          signaling: {
            exchangeOffer: async (offer) => {
              await window.turnPhase('offer-exchange');
              const answer = await control.exchangeOffer(offer);
              await window.turnPhase('rtc-connect');
              return answer;
            },
            onCandidate: (listener) => control.onCandidate(listener),
            onClose: (listener) => control.onClose(listener),
          },
          grant: session.grant,
          context: {
            origin: location.origin,
            pathPrefix: `/${productID}/webclient/http/`,
            sessionID: session.session_id,
            generation: session.negotiation_generation,
            capability: session.capability,
            targetID: session.target_id,
          },
          timeoutMs: 15000,
        });
        const pair = await link.selectedPair();
        if (pair.local !== 'relay' || pair.remote !== 'relay')
          throw new Error('selected pair is not relay/relay');
        const stats = await window.turnPeer.getStats();
        let selected;
        for (const value of stats.values())
          if (value.type === 'transport' && value.selectedCandidatePairId)
            selected = stats.get(value.selectedCandidatePairId);
        if (!selected)
          for (const value of stats.values())
            if (value.type === 'candidate-pair' && value.nominated && value.state === 'succeeded') {
              selected = value;
              break;
            }
        const localCandidate = stats.get(selected?.localCandidateId);
        const remoteCandidate = stats.get(selected?.remoteCandidateId);
        if (
          (localCandidate?.address ?? localCandidate?.ip) !== turn_ip ||
          (remoteCandidate?.address ?? remoteCandidate?.ip) !== turn_ip
        )
          throw new Error('selected relay address differs from configured real TURN interface');
        active = session;
        stopMaintenance = new AbortController();
        maintenance = sdk.maintainSessionLease({
          origin: location.origin,
          productID,
          session,
          csrfToken: csrf,
          control,
          signal: stopMaintenance.signal,
          intervalMs: 5000,
          onUpdate(value) {
            active = value;
          },
        });
        maintenance.catch((error) => {
          window.turnMaintenanceError = {
            at: Date.now(),
            name: error?.name,
            kinds: error?.message?.match(
              /rejected \([0-9]+\)|timed out|closed|stale|expired|denied/gi,
            ),
          };
        });
        await window.turnPhase('stream-open-backpressure');
        const sendFrame = link.mux._send;
        const originalStreams = link.mux.streams.size;
        let refusedSyn = false;
        let openingFailed = false;
        link.mux._send = (frame) => {
          if (!refusedSyn && frame[1] === 0 && frame[3] & 1) {
            refusedSyn = true;
            return false;
          }
          return sendFrame(frame);
        };
        try {
          link.mux.openStream();
        } catch (error) {
          openingFailed = /backpressure/.test(error.message);
        } finally {
          link.mux._send = sendFrame;
        }
        if (
          !refusedSyn ||
          !openingFailed ||
          link.mux.closed ||
          link.mux.streams.size !== originalStreams
        )
          throw new Error('stream opening backpressure isolation failed');
        // 后续完整业务证明跳过未写出的stream ID后，实际Rust对端仍可正常接收新流。
        await window.turnPhase('small-http');
        const small = await link.http.request(`/${productID}/webclient/http/small`);
        if ((await small.text()) !== 'native backend') throw new Error('small HTTP integrity');
        await window.turnPhase('download');
        const response = await link.http.request(`/${productID}/webclient/http/payload`, {
          headers: { Authorization: 'Bearer isolated-browser-only' },
        });
        const chunks = [];
        const reader = response.body.getReader();
        window.turnDownloaded = 0;
        window.turnDownloadProgress = [];
        const downloadStarted = performance.now();
        let progressBoundary = 65536;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          window.turnDownloaded += value.byteLength;
          if (window.turnDownloaded >= progressBoundary) {
            window.turnDownloadProgress.push({
              bytes: window.turnDownloaded,
              milliseconds: Math.round(performance.now() - downloadStarted),
            });
            progressBoundary += 65536;
          }
          if (window.turnDownloaded > 2097152) throw new Error('oversized download');
          chunks.push(value);
        }
        const download = new Uint8Array(window.turnDownloaded);
        let offset = 0;
        for (const chunk of chunks) {
          download.set(chunk, offset);
          offset += chunk.byteLength;
        }
        if (download.byteLength !== 2097152 || (await hex(download)) !== download_sha256)
          throw new Error('download integrity');
        const upload = Uint8Array.from({ length: 2097152 }, (_, i) => (i * 17 + 3) % 251);
        const interactions = [];
        const interact = async () => {
          const started = performance.now();
          const body = await deadline(
            link.http.request(`/${productID}/webclient/http/small`).then((response) => response.text()),
            8000,
            'interactive request pending',
          );
          if (body !== 'native backend') throw new Error('interactive response integrity');
          interactions.push(Math.round(performance.now() - started));
        };
        await window.turnPhase('upload');
        const uploading = link.http.request(`/${productID}/webclient/http/upload`, {
          method: 'POST',
          body: upload,
        });
        if (business_first) {
          await deadline(
            (async () => {
              while (!window.turnFlow.some((flow) => flow.sent >= 131072))
                await new Promise((resolve) => setTimeout(resolve, 25));
            })(),
            8000,
            'upload progress pending',
          );
          await interact();
        }
        const uploaded = await uploading;
        if ((await uploaded.text()) !== (await hex(upload))) throw new Error('upload integrity');
        await window.turnPhase('business-ws');
        await window.turnPhase('business-ws-open');
        socket = link.openSocket(
          `${location.origin.replace('https:', 'wss:')}/${productID}/webclient/http/ws`,
        );
        window.turnEchoSocket = socket;
        socket.binaryType = 'arraybuffer';
        await deadline(
          new Promise((resolve, reject) => {
            socket.addEventListener('open', resolve, { once: true });
            socket.addEventListener('error', () => reject(new Error('business WS failed')), {
              once: true,
            });
          }),
          5000,
          'WS pending',
        );
        const echo = Uint8Array.from({ length: 540672 }, (_, i) => i % 251);
        const echoed = new Promise((resolve) =>
          socket.addEventListener('message', (event) => resolve(event.data), { once: true }),
        );
        window.turnEchoReceived = 0;
        window.turnEchoProgress = [];
        let echoStarted = 0;
        const receiveEcho = socket._stream.onData;
        socket._stream.onData = (bytes) => {
          window.turnEchoReceived += bytes.length;
          const progress = window.turnEchoProgress;
          if (
            progress.length < 16 &&
            (progress.length === 0 ||
              Math.floor(window.turnEchoReceived / 65536) >
                Math.floor(progress.at(-1).bytes / 65536))
          )
            progress.push({
              bytes: window.turnEchoReceived,
              milliseconds: Math.round(performance.now() - echoStarted),
            });
          receiveEcho(bytes);
        };
        await window.turnPhase('business-ws-echo');
        echoStarted = performance.now();
        window.turnEchoSentAt = Date.now();
        socket.send(echo);
        // 业务优先弱网场景允许大消息耗时，但并发交互仍须独立响应。
        const largeReply = deadline(echoed, business_first ? 30000 : 5000, 'WS echo pending');
        if (business_first) await interact();
        const data = await largeReply.catch((error) => {
          // 在截止当刻固定数值，避免getStats或浏览器关闭期间的迟到数据污染证据。
          window.turnEchoAtDeadline = {
            at: Date.now(),
            received: window.turnEchoReceived,
            buffered: socket.bufferedAmount,
            state: socket.readyState,
            maintenanceError: window.turnMaintenanceError,
            milliseconds: Math.round(performance.now() - echoStarted),
          };
          throw error;
        });
        if (!(data instanceof ArrayBuffer) || (await hex(data)) !== (await hex(echo)))
          throw new Error('WS integrity');
        await window.turnPhase('close');
        succeeded = true;
        return {
          local: pair.local,
          remote: pair.remote,
          download: download.byteLength,
          upload: upload.byteLength,
          echo: data.byteLength,
          businessFirst: Boolean(business_first),
          interactions,
        };
      } finally {
        const cleanup = await globalThis.__cleanupTurnFixture({
          sdk,
          session: active ?? session ?? initial,
          csrf,
          signal,
          control,
          link,
          socket,
          stopMaintenance,
          maintenance,
        });
        window.turnCleanupStatus = cleanup;
        if (succeeded && cleanup.failed.length) throw new Error('TURN fixture cleanup incomplete');
      }
    },
    { ...turnRendererJob(job), productID },
  );
  if (blocked !== 1) throw new Error('backend network prohibition was not exercised');
  console.log(JSON.stringify(result));
} catch (error) {
  const words =
    error?.message
      ?.match(/timeout|pending|closed|relay|scope|expired|signaling|ICE|channel|stream/gi)
      ?.slice(0, 4)
      .join('-') ?? error?.name;
  console.error(`TURN browser failed at ${phase}: ${words}`);
  console.error(
    JSON.stringify({ phases, renewalStatuses, renewalEvents, handshakes, browserErrors }),
  );
  for (const context of browser?.contexts() ?? [])
    for (const page of context.pages()) {
      const metrics = await page
        .evaluate(async () => {
          const peer = window.turnPeer;
          const pairs = [];
          if (peer)
            for (const stat of (await peer.getStats()).values())
              if (stat.type === 'candidate-pair')
                pairs.push({
                  state: stat.state,
                  sent: stat.requestsSent,
                  received: stat.responsesReceived,
                });
          return {
            localTypes: window.turnLocalTypes,
            errors: window.turnCandidateErrors,
            pairs,
            downloaded: window.turnDownloaded,
            downloadProgress: window.turnDownloadProgress,
            echoBuffered: window.turnEchoSocket?.bufferedAmount,
            echoReceived: window.turnEchoReceived,
            echoSentAt: window.turnEchoSentAt,
            echoAtDeadline: window.turnEchoAtDeadline,
            echoProgress: window.turnEchoProgress,
            echoState: window.turnEchoSocket?.readyState,
            maintenanceError: window.turnMaintenanceError,
            flow: window.turnFlow,
            cleanup: window.turnCleanupStatus,
          };
        })
        .catch(() => ({}));
      console.error(JSON.stringify(metrics));
    }
  process.exitCode = 1;
} finally {
  await browser?.close();
}
