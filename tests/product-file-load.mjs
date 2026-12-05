// 隔离容量验收：100个真实产品会话，增量SHA256，不输出Cookie或grant。
import { productID } from './product-id.mjs';
import { chromium } from 'playwright';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile } from 'node:fs/promises';
import { installFileLoadLifecycle } from './file-load-lifecycle.mjs';

let browser;
let phase = 'launch';
const handshakes = [];
const browserNetworkErrors = [];
const timeline = {};
try {
  const origin = process.env.REMOTE_ACCESS_PRODUCT_ORIGIN;
  const mode = process.env.REMOTE_ACCESS_PRODUCT_MODE;
  const authJob = process.argv[2] ? JSON.parse(await readFile(process.argv[2], 'utf8')) : null;
  const smoke = authJob !== null && (authJob.profile ?? 'smoke') === 'smoke';
  if (authJob?.profile && !['smoke', 'capacity'].includes(authJob.profile))
    throw new Error('unknown file pressure profile');
  if (!['websocket', 'rtc', 'stun', 'turn', 'resume'].includes(mode))
    throw new Error('unknown file pressure transport mode');
  const fixedPath = process.env.REMOTE_ACCESS_TEST_RESUME_FIXED_PATH || null;
  if (fixedPath && (mode !== 'resume' || !['websocket', 'stun', 'turn'].includes(fixedPath)))
    throw new Error('invalid fixed resume path');
  const dualEntry = authJob?.dualEntry ?? null;
  const seedOffset = authJob?.seedOffset ?? 0;
  if (
    (dualEntry === null && seedOffset !== 0) ||
    (dualEntry !== null &&
      (!smoke ||
        !['global', 'edge'].includes(dualEntry) ||
        seedOffset !== (dualEntry === 'edge' ? 50000 : 0)))
  )
    throw new Error('invalid paired-entry file job');
  const statusFile = new URL(
    `../../artifacts/file-load-${mode}${fixedPath ? `-fixed-${fixedPath}` : ''}${smoke ? '-smoke' : ''}${dualEntry ? `-${dualEntry}` : ''}-status.json`,
    import.meta.url,
  );
  const hostname = new URL(origin).hostname;
  if (
    !/^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(hostname) &&
    !['localhost', '[::1]'].includes(hostname)
  )
    throw new Error('file pressure tests require an isolated loopback entry');
  const bundle = await build({
    stdin: {
      contents: "import { sha256 } from '@noble/hashes/sha2.js'; globalThis.fileSHA256 = sha256;",
      resolveDir: fileURLToPath(new URL('../', import.meta.url)),
    },
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
  });
  browser = await chromium.launch({
    ...(process.env.REMOTE_ACCESS_QA_BROWSER
      ? { executablePath: process.env.REMOTE_ACCESS_QA_BROWSER }
      : { channel: 'chromium' }),
    headless: true,
    args: [`--ignore-certificate-errors-spki-list=${process.env.REMOTE_ACCESS_PRODUCT_SPKI}`],
  });
  const context = await browser.newContext();
  await context.addInitScript(installFileLoadLifecycle);
  let bypasses = 0;
  for (const target of [
    process.env.REMOTE_ACCESS_PRODUCT_FORBID_NATIVE,
    process.env.REMOTE_ACCESS_PRODUCT_FORBID_BACKEND,
    process.env.REMOTE_ACCESS_PRODUCT_GLOBAL_ORIGIN,
  ].filter((target) => target && target !== origin)) {
    await context.route(`${target}/**`, async (route) => {
      bypasses++;
      await route.abort();
    });
    await context.routeWebSocket(`${target.replace('https:', 'wss:')}/**`, (route) => {
      bypasses++;
      route.close({ code: 1008, reason: 'direct target forbidden' });
    });
  }
  const page = await context.newPage();
  if (dualEntry) {
    const network = await context.newCDPSession(page);
    await network.send('Network.enable');
    network.on('Network.webSocketHandshakeResponseReceived', ({ response }) => {
      if (handshakes.length < 8) handshakes.push(response.status);
    });
    page.on('console', (message) => {
      if (message.type() !== 'error' || browserNetworkErrors.length >= 8) return;
      const value = message.text();
      const code = value.match(/ERR_[A-Z0-9_]+/)?.[0];
      if (code) browserNetworkErrors.push(code);
      else if (value.includes('Content Security Policy')) browserNetworkErrors.push('csp');
    });
  }
  await page.exposeFunction('fileLoadPhase', (value) => {
    phase = value;
  });
  await page.exposeFunction('fileLoadDiagnosticTime', (stage, at) => {
    if (
      ['failure', 'release_start', 'first_release_done'].includes(stage) &&
      Number.isSafeInteger(at)
    )
      timeline[stage] ??= at;
  });
  await page.exposeFunction('fileLoadProgress', (value) =>
    writeFile(statusFile, JSON.stringify({ phase, ...value, at: new Date().toISOString() })),
  );
  if (authJob) {
    await context.addCookies([
      {
        name: `__Host-${productID}_account_session`,
        value: authJob.token,
        url: origin,
        httpOnly: true,
        secure: true,
        sameSite: 'Strict',
      },
      {
        name: `__Host-${productID}_account_csrf`,
        value: authJob.csrf,
        url: origin,
        secure: true,
        sameSite: 'Strict',
      },
    ]);
    // Use a real HTTPS document for paired runs. Chromium classifies a
    // fulfilled test page as public and blocks its local WebSocket access.
    const document = await page.goto(
      `${origin}/${productID}/${dualEntry ? 'account/' : 'test/product/'}`,
    );
    if (dualEntry && (!document?.ok() || page.url() !== `${origin}/${productID}/account/`))
      throw new Error(`unexpected ${dualEntry} account page: ${document?.status()}`);
    await page.evaluate(await readFile(new URL('../dist/sdk.js', import.meta.url), 'utf8'));
    await page.evaluate(bundle.outputFiles[0].text);
  } else {
    phase = 'login';
    await page.goto(`${origin}/${productID}/account/login/`);
    await page.getByRole('button', { name: '使用身份提供方登录' }).click();
    await page.waitForURL(`**/${productID}/account/`);
    await page.goto(`${origin}/${productID}/test/product/`);
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
  }
  // Allow a full TURN correctness run without the old throughput gate.
  const largeStageMs =
    mode === 'turn' && !smoke && process.env.REMOTE_ACCESS_TEST_TURN_CORRECTNESS === '1'
      ? 900000
      : 600000;
  const uploadOnly = mode === 'turn' && process.env.REMOTE_ACCESS_TEST_TURN_UPLOAD_ONLY === '1';
  const result = await page.evaluate(
    async ({
      productID,
      mode,
      smoke,
      authCSRF,
      dualEntry,
      seedOffset,
      largeStageMs,
      uploadOnly,
      fixedPath,
    }) => {
      const resume = mode === 'resume';
      const concurrency = resume ? 1 : smoke ? 2 : 100;
      const fileBytes = resume ? 500 * 1024 * 1024 : smoke ? 64 * 1024 : 64 * 1024 * 1024;
      const smallPerSession = resume || !smoke ? 100 : 4;
      const sdk = window[`${productID}-transport-sdk`];
      const sha256 = window.fileSHA256;
      const hex = (bytes) => [...bytes].map((n) => n.toString(16).padStart(2, '0')).join('');
      const sessionResponse = await fetch(`/${productID}/api/v2/browser/session/`, {
        signal: AbortSignal.timeout(15000),
      });
      if (!sessionResponse.ok) throw new Error(`browser-session: ${sessionResponse.status}`);
      const session = await sessionResponse.json();
      const csrf = authCSRF ?? session.data.csrf_token;
      const records = [];
      const work = globalThis.__fileLoadTools.scope(records);
      const earlySignalCloses = [];
      let maintenanceFailure;
      let firstMaintenance;
      let workPhase = 'prepare';
      let testFailed = false;
      let transferredBytes = 0;
      let uploadProducedBytes = 0;
      let uploadVerifiedBytes = 0;
      let active = 0;
      let peak = 0;
      let renewals = 0;
      const phases = [];
      let fixedCarrierAttempts;
      const started = performance.now();
      const progressTimer = setInterval(() => {
        void window
          .fileLoadProgress({
            sessions: records.length,
            active,
            renewals,
            transferredBytes,
            uploadProducedBytes,
            uploadVerifiedBytes,
            ...(fixedPath ? { fixedPath, completedPhases: phases } : {}),
            maintenance: maintenanceFailure?.message,
            firstMaintenance,
            firstSignalClose: earlySignalCloses[0],
          })
          .catch(() => {});
      }, 5000);
      const deadline = (promise, ms, label) => work.deadline(promise, ms, label);
      const prepareOwned = async (index) => {
        work.signal.throwIfAborted();
        workPhase = `session-${index}`;
        await window.fileLoadPhase(workPhase);
        const response = await fetch(`/${productID}/api/v2/sessions/`, {
          method: 'POST',
          signal: work.signal,
          headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': csrf,
            'X-Request-ID': crypto.randomUUID(),
          },
          body: JSON.stringify({
            device_id: 'device-a',
            capability: 'http',
            target_id: 'native-backend',
            requested_scopes: ['session.connect'],
          }),
        });
        if (response.status !== 201) throw new Error(`create-${index}: ${response.status}`);
        let { data } = await response.json();
        const record = { data, stop: new AbortController() };
        records.push(record); // Own the returned session before negotiation/signal/pair can fail.
        if (mode === 'turn' || mode === 'stun' || resume) {
          data = record.data = await sdk.negotiateSession({
            origin: location.origin,
            productID,
            signal: work.signal,
            session: data,
            path: mode,
            csrfToken: csrf,
            requestID: crypto.randomUUID(),
            fetchImpl: dualEntry
              ? async (input, options) => {
                  const response = await fetch(input, options);
                  if (response.ok) return response;
                  const mime = response.headers.get('content-type')?.split(';')[0];
                  let category = mime === 'application/json' ? 'json' : 'non_json';
                  if (category === 'json') {
                    try {
                      const code = (await response.json())?.error?.code;
                      if (typeof code === 'string' && /^[a-z0-9_]{1,64}$/.test(code))
                        category = code;
                    } catch {
                      category = 'invalid_json';
                    }
                  }
                  throw new Error(`session negotiation rejected (${response.status}, ${category})`);
                }
              : undefined,
          });
        }
        if (dualEntry || resume) {
          for (const value of [
            data.signal_url,
            ...(mode === 'websocket' || resume ? [data.relay_url] : []),
          ]) {
            const address = new URL(value);
            if (address.protocol !== 'wss:' || address.host !== location.host)
              throw new Error('browser connection escaped selected entry');
          }
        }
        const signal = await deadline(
          new Promise((resolve, reject) => {
            const ws = new WebSocket(
              data.signal_url,
              sdk.signalSubprotocols(data.negotiation_generation),
            );
            record.signal = ws;
            ws.onopen = () => resolve(ws);
            ws.onerror = () => reject(new Error(`signal-${index}`));
            ws.onclose = () => reject(new Error(`signal-${index}-closed`));
          }),
          5000,
          `signal-${index}-deadline`,
        );
        const control = new sdk.SignalControl(signal, {
          connectionGeneration: data.connection_generation,
          sessionID: data.session_id,
          negotiationGeneration: data.negotiation_generation,
        });
        record.control = control;
        const context = {
          origin: location.origin,
          pathPrefix: `/${productID}/webclient/http/`,
          sessionID: data.session_id,
          generation: data.negotiation_generation,
          capability: data.capability,
          targetID: data.target_id,
        };
        let link;
        if (resume) {
          await control.requestRelay({ timeoutMs: 10000 });
          link = await sdk.connectResumableSession({
            signal: work.signal,
            context,
            grant: data.grant,
            policy: { allowWSS: true, allowTURN: true },
            async prepareCarrier(path, { signal }) {
              if (path === 'websocket')
                return {
                  url: data.relay_url,
                  deviceBind: { type: 'device.bind', token: data.grant },
                };
              const ice = await control.requestCarrierICE(path, { signal, timeoutMs: 23000 });
              if (!ice) throw new Error(`candidate ICE unavailable: ${path}`);
              return {
                configuration: {
                  iceTransportPolicy: ice.ice_transport_policy,
                  iceServers: ice.ice_servers,
                },
                signaling: {
                  exchangeOffer: (offer) => control.exchangeOffer(offer, { signal }),
                  sendCandidate: (candidate) => control.sendCandidate(candidate),
                  onCandidate: (listener) => control.onCandidate(listener),
                  onClose: (listener) => control.onClose(listener),
                },
              };
            },
          });
          record.link = link;
          control.onClose(link.close);
          await link.background;
        } else if (mode === 'websocket') {
          await control.requestRelay({ timeoutMs: 10000 });
          link = await sdk.connectRelay({
            signal: work.signal,
            url: data.relay_url,
            deviceBind: { type: 'device.bind', token: data.grant },
            grant: data.grant,
            context,
            timeoutMs: 10000,
          });
        } else {
          const ice = mode === 'rtc' ? null : await control.waitForICE(data, { timeoutMs: 10000 });
          const servers = ice?.ice_servers ?? [];
          const expectedURL = mode === 'turn' ? /^turns?:/ : /^stuns?:/;
          if (ice && !servers.some(({ urls }) => urls.some((url) => expectedURL.test(url))))
            throw new Error(`missing assigned ${mode} server for ${index}`);
          if (mode === 'turn' && ice?.ice_transport_policy !== 'relay')
            throw new Error(`TURN relay policy missing for ${index}`);
          link = await sdk.connectRTC({
            signal: work.signal,
            configuration: {
              iceServers: servers.map(({ urls, username, credential }) => ({
                urls,
                username,
                credential,
              })),
              iceTransportPolicy: ice?.ice_transport_policy ?? 'all',
            },
            signaling: {
              exchangeOffer: (offer) => control.exchangeOffer(offer),
              onCandidate: (listener) => control.onCandidate(listener),
              onClose: (listener) => control.onClose(listener),
            },
            grant: data.grant,
            context,
            timeoutMs: 15000,
          });
        }
        record.link = link;
        const pair = await link.selectedPair();
        if (
          (mode === 'websocket' && pair.local !== 'websocket') ||
          (mode === 'rtc' && (pair.local !== 'host' || pair.remote !== 'host')) ||
          (mode === 'stun' &&
            (!['host', 'srflx', 'prflx'].includes(pair.local) ||
              !['host', 'srflx', 'prflx'].includes(pair.remote))) ||
          (mode === 'turn' && (pair.local !== 'relay' || pair.remote !== 'relay'))
        )
          throw new Error(`unexpected selected path for ${index}`);
        const stop = record.stop;
        signal.addEventListener('close', ({ code, wasClean }) => {
          if (!stop.signal.aborted && earlySignalCloses.length < 12)
            earlySignalCloses.push({ index, code, wasClean, at: Date.now() });
        });
        record.pair = pair;
        record.maintenance = sdk.maintainSessionLease({
          origin: location.origin,
          productID,
          session: data,
          csrfToken: csrf,
          control,
          handoffSignal: stop.signal,
          ...(resume ? { intervalMs: 20000 } : {}),
          onUpdate: (next) => {
            data = record.data = next;
            renewals++;
          },
        });
        record.maintenance.catch((error) => {
          if (!stop.signal.aborted && !maintenanceFailure) {
            maintenanceFailure = error;
            firstMaintenance = { index, phase: workPhase, at: Date.now() };
          }
        });
      };
      // Preserve the combined create/negotiate/signaling/carrier-probe budgets;
      // this outer cancellation bound must not shorten a valid resume setup.
      const prepare = (index) => deadline(prepareOwned(index), 150000, `session-${index}-deadline`);
      const withSwitches = async (work) => {
        if (!resume) {
          await work();
          return;
        }
        const { link } = records[0];
        if (fixedPath) {
          if (link.path !== fixedPath || link.attempts.length !== fixedCarrierAttempts)
            throw new Error(`file test did not start on the original ${fixedPath} carrier`);
          await work();
          const pair = await link.selectedPair();
          if (
            link.path !== fixedPath ||
            link.attempts.length !== fixedCarrierAttempts ||
            !pair ||
            (fixedPath === 'websocket' &&
              (pair.local !== 'websocket' || pair.remote !== 'websocket')) ||
            (fixedPath === 'turn' && (pair.local !== 'relay' || pair.remote !== 'relay')) ||
            (fixedPath === 'stun' &&
              [pair.local, pair.remote].some((type) => !['host', 'srflx', 'prflx'].includes(type)))
          )
            throw new Error(`file test did not stay on ${fixedPath}`);
          return { fixedPath, switchCount: 0, selectedPair: pair };
        }
        if (link.path !== 'websocket') await link.switchTo('websocket');
        const paths = ['stun', 'turn', 'websocket', 'turn', 'stun', 'websocket'];
        const transitions = [];
        const handovers = [];
        const progress = () =>
          workPhase === 'large-upload' ? uploadProducedBytes : transferredBytes;
        let done = false;
        let switchError;
        const switching = (async () => {
          while (!done) {
            for (const path of paths) {
              await new Promise((resolve) => setTimeout(resolve, 250));
              if (done) return;
              const from = link.path;
              const activeAtStart = active > 0;
              const startedAt = performance.now();
              const startedBytes = progress();
              await link.switchTo(path);
              if (done) return;
              const milliseconds = performance.now() - startedAt;
              const bytes = progress() - startedBytes;
              const pair = await link.selectedPair();
              if (path === 'turn' && (pair.local !== 'relay' || pair.remote !== 'relay'))
                throw new Error('TURN did not select a relay pair');
              if (activeAtStart || workPhase === 'small-file-batches') {
                const direction = `${from}->${path}`;
                transitions.push(direction);
                if (workPhase !== 'small-file-batches')
                  handovers.push({ direction, bytes, milliseconds });
              }
            }
          }
        })().catch((error) => {
          switchError = error;
        });
        try {
          await work();
        } finally {
          done = true;
          await switching;
        }
        if (switchError) throw switchError;
        if (new Set(transitions).size !== paths.length)
          throw new Error(`missing switch directions in ${workPhase}: ${transitions.join(',')}`);
        return {
          switchCount: transitions.length,
          directions: [...new Set(transitions)],
          ...(handovers.length
            ? {
                handoverProgress:
                  workPhase === 'large-upload' ? 'request-body-produced' : 'response-body-read',
                handovers,
              }
            : {}),
        };
      };
      const blockFor = (seed) =>
        Uint8Array.from({ length: 65536 }, (_, i) => (i * 17 + seed) % 251);
      const transferOwned = async (record, seed, size, upload) => {
        work.signal.throwIfAborted();
        seed += seedOffset;
        if (maintenanceFailure) throw maintenanceFailure;
        active++;
        peak = Math.max(peak, active);
        const block = blockFor(seed);
        const hash = sha256.create();
        const path = `/${productID}/webclient/http/file-load?size=${size}&seed=${seed}`;
        try {
          if (upload) {
            let remaining = size;
            const body = new ReadableStream({
              pull(controller) {
                work.signal.throwIfAborted();
                if (!remaining) return controller.close();
                const chunk = block.subarray(0, Math.min(remaining, block.length));
                hash.update(chunk);
                controller.enqueue(chunk);
                remaining -= chunk.length;
                uploadProducedBytes += chunk.length;
              },
            });
            const response = await record.link.http.request(path, {
              method: 'POST',
              signal: work.signal,
              body,
              duplex: 'half',
            });
            const expected = `${seed}:${size}:${hex(hash.digest())}`;
            const acknowledged = await globalThis.__fileLoadTools.text(response);
            if (response.status !== 200 || acknowledged !== expected)
              throw new Error(`upload integrity ${seed}`);
            uploadVerifiedBytes += size;
          } else {
            const response = await record.link.http.request(path, { signal: work.signal });
            if (response.status !== 200 || response.headers.get('x-test-file-id') !== String(seed))
              throw new Error(`download metadata ${seed}`);
            const reader = response.body.getReader();
            let bytes = 0;
            let done = false;
            try {
              while (true) {
                const item = await reader.read();
                if (item.done) {
                  done = true;
                  break;
                }
                const value = item.value;
                if (bytes + value.length > size) throw new Error('download size limit');
                hash.update(value);
                bytes += value.length;
                transferredBytes += value.length;
              }
            } finally {
              if (!done) await reader.cancel().catch(() => {});
              reader.releaseLock();
            }
            if (bytes !== size || hex(hash.digest()) !== response.headers.get('x-test-sha256'))
              throw new Error(`download integrity ${seed}`);
          }
        } finally {
          active--;
        }
      };
      const transfer = (...args) => work.track(transferOwned(...args));
      try {
        for (let i = 0; i < concurrency; i++) {
          if (maintenanceFailure) throw maintenanceFailure;
          await prepare(i);
          if (maintenanceFailure) throw maintenanceFailure;
        }
        if (fixedPath) {
          const { link } = records[0];
          if (link.path !== fixedPath) await link.switchTo(fixedPath);
          fixedCarrierAttempts = link.attempts.length;
        }
        for (const upload of uploadOnly ? [true] : [false, true]) {
          const name = upload ? 'large-upload' : 'large-download';
          workPhase = name;
          await window.fileLoadPhase(name);
          const start = performance.now();
          const switching = await deadline(
            withSwitches(() =>
              Promise.all(records.map((record, i) => transfer(record, i, fileBytes, upload))),
            ),
            largeStageMs,
            `${name}-deadline`,
          );
          phases.push({
            name,
            files: concurrency,
            bytes: concurrency * fileBytes,
            milliseconds: performance.now() - start,
            ...switching,
          });
        }
        workPhase = 'small-file-batches';
        await window.fileLoadPhase(workPhase);
        const start = performance.now();
        const switching = await deadline(
          withSwitches(() =>
            Promise.all(
              records.map(async (record, i) => {
                for (let file = 0; file < smallPerSession; file++) {
                  const size = [1, 4096, 16384, 65536][file % 4];
                  const seed = 1000 + i * 100 + file;
                  await transfer(record, seed, size, false);
                  await transfer(record, seed, size, true);
                  if (resume) await new Promise((resolve) => setTimeout(resolve, 80));
                }
              }),
            ),
          ),
          600000,
          'small-batch-deadline',
        );
        phases.push({
          name: 'small-file-batches',
          files: concurrency * smallPerSession * 2,
          milliseconds: performance.now() - start,
          ...switching,
        });
        if (maintenanceFailure) throw maintenanceFailure;
        return {
          passed: true,
          mode,
          profile: fixedPath ? 'fixed' : resume ? 'switching' : smoke ? 'smoke' : 'capacity',
          sessions: records.length,
          targetDevices: 1,
          peakTransfers: peak,
          largeFiles: concurrency * (uploadOnly ? 1 : 2),
          largeFileBytes: fileBytes,
          smallFiles: concurrency * smallPerSession * 2,
          renewals,
          phases,
          elapsedMs: performance.now() - started,
          uploadProducedBytes,
          uploadVerifiedBytes,
          selectedPairs: records.map((record) => record.pair),
        };
      } catch (error) {
        testFailed = true;
        await window.fileLoadDiagnosticTime('failure', Date.now());
        throw new Error(
          JSON.stringify({
            transfer: error.message,
            maintenance: maintenanceFailure?.message,
            firstMaintenance,
            sessions: records.length,
            renewals,
            transferredBytes,
            uploadProducedBytes,
            uploadVerifiedBytes,
            expiredLeases: records.filter(
              (record) => Date.parse(record.data.lease_expires_at) <= Date.now(),
            ).length,
            earlySignalCloses,
          }),
        );
      } finally {
        clearInterval(progressTimer);
        const closeFailures = await work.cancel();
        await work.drain(); // No session release overlaps live transfer/switch work.
        let cleanupFailure = closeFailures.length
          ? new Error('file transport cleanup failed')
          : undefined;
        if (records.length) await window.fileLoadDiagnosticTime('release_start', Date.now());
        let released = false;
        for (const record of records) {
          try {
            await sdk.releaseSession({
              origin: location.origin,
              productID,
              session: record.data,
              csrfToken: csrf,
              requestID: crypto.randomUUID(),
            });
            if (!released) {
              released = true;
              await window.fileLoadDiagnosticTime('first_release_done', Date.now());
            }
          } catch (error) {
            cleanupFailure ??= error;
          }
        }
        if (cleanupFailure && !testFailed) throw cleanupFailure;
      }
    },
    {
      productID,
      mode,
      smoke,
      authCSRF: authJob?.csrf ?? null,
      dualEntry,
      seedOffset,
      largeStageMs,
      uploadOnly,
      fixedPath,
    },
  );
  if (bypasses) throw new Error('file transfer attempted a direct target bypass');
  console.log(JSON.stringify({ ...result, browserVersion: browser.version(), bypasses }));
} catch (error) {
  console.error(
    JSON.stringify({
      passed: false,
      phase,
      error: error.message,
      handshakes,
      browserNetworkErrors,
      timeline,
    }),
  );
  process.exitCode = 1;
} finally {
  await browser?.close();
}
