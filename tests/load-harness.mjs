export async function scopeFixtureCredentials(page, pageURL, token) {
  const origin = new URL(pageURL).origin;
  if (!/^https?:\/\//.test(origin) || typeof token !== 'string' || !token || /[\r\n\0]/.test(token))
    throw new Error('explicit fixture origin/token required');
  const session = await page.context().newCDPSession(page);
  const paused = async (event) => {
    const headers = Object.entries(event.request.headers)
      .filter(([name]) => name.toLowerCase() !== 'authorization')
      .map(([name, value]) => ({ name, value: String(value) }));
    if (new URL(event.request.url).origin === origin)
      headers.push({ name: 'Authorization', value: 'Bearer ' + token });
    try {
      await session.send('Fetch.continueRequest', { requestId: event.requestId, headers });
    } catch {
      await session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
    }
  };
  session.on('Fetch.requestPaused', paused);
  // Intercept every redirect hop. Route.continue header overrides otherwise
  // persist across redirects, even when the destination origin changes.
  await session.send('Fetch.enable', { patterns: [
    { urlPattern: 'http://*', requestStage: 'Request' },
    { urlPattern: 'https://*', requestStage: 'Request' },
  ] });
  return async () => {
    session.off('Fetch.requestPaused', paused);
    await session.send('Fetch.disable').catch(() => {});
    await session.detach().catch(() => {});
  };
}

// Serialized into the test renderer as one self-contained, credential-free function.
export function installLoadHistogram(productID) {
  globalThis[`${productID}-load-histogram`] = () => {
    const bins = new Float64Array(256);
    let count = 0, maximum = 0;
    return {
      record(milliseconds) {
        if (!Number.isFinite(milliseconds) || milliseconds < 0 || !Number.isSafeInteger(count + 1))
          throw new Error('invalid harness latency');
        const index = milliseconds === 0 ? 0 : Math.min(255, 1 + Math.ceil(Math.log(Math.max(1, milliseconds)) / Math.log(1.05)));
        bins[index]++;
        count++;
        maximum = Math.max(maximum, milliseconds);
      },
      percentile(fraction) {
        if (!(fraction >= 0 && fraction <= 1)) throw new Error('invalid percentile');
        if (!count) return undefined;
        const rank = Math.max(1, Math.ceil(count * fraction));
        let total = 0;
        for (let i = 0; i < bins.length; i++) {
          total += bins[i];
          if (total >= rank) return i === 255 ? maximum : i === 0 ? 0 : 1.05 ** (i - 1);
        }
      },
      summary() { return { samples: count, bins: bins.length, bucketRatio: 1.05, overflowSamples: bins[255], basis: 'upper bucket bound; overflow uses observed maximum' }; },
    };
  };
}

export function pageErrorCounter(page) {
  let count = 0;
  page.on('pageerror', () => { count = Math.min(Number.MAX_SAFE_INTEGER, count + 1); });
  return () => count;
}

export function phaseReporter(write) {
  let phase = 'launch', events = 0;
  return {
    report(value) {
      if (typeof value !== 'string' || !/^(automatic-(stun|turn|websocket|resume)|signal-ready|bound|cancellation-slow-read-passed|(?:uploaded|downloaded|lease-acks)-[0-9]{1,12}|websocket-open|holding-original-lease|original-lease-survived|http-128-workers|websocket-64-workers|stress-complete)$/.test(value))
        throw new Error('invalid fixture phase');
      phase = value;
      events = Math.min(Number.MAX_SAFE_INTEGER, events + 1);
      if (events <= 64) write(`BROWSER phase=${value}`);
    },
    snapshot() { return { phase, phaseEvents: events, loggedPhaseEvents: Math.min(events, 64) }; },
  };
}
