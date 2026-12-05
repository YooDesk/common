export async function blockProductTargets(context, targets) {
  let http = 0, websocket = 0;
  const origins = targets.map((value) => {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== value)
      throw new Error('invalid forbidden product origin');
    return url.origin;
  });
  if (new Set(origins).size !== origins.length) throw new Error('distinct forbidden origins required');
  for (const origin of origins) {
    await context.route(`${origin}/**`, async (route) => {
      http = Math.min(Number.MAX_SAFE_INTEGER, http + 1);
      await route.abort();
    });
    await context.routeWebSocket(`${origin.replace(/^http/, 'ws')}/**`, (route) => {
      websocket = Math.min(Number.MAX_SAFE_INTEGER, websocket + 1);
      route.close({ code: 1008, reason: 'direct target access forbidden' });
    });
  }
  return () => ({ http, websocket });
}

// Serialized by Playwright; exercise each target's HTTP and WS prohibitions.
export async function probeProductTargets(targets) {
  for (const origin of targets) {
    let blocked = false;
    try { await fetch(`${origin}/forbidden`, { mode: 'no-cors' }); }
    catch { blocked = true; }
    if (!blocked) throw new Error('direct target HTTP unexpectedly succeeded');
    await new Promise((resolve, reject) => {
      const socket = new WebSocket(`${origin.replace(/^http/, 'ws')}/forbidden`);
      const finish = (error) => {
        clearTimeout(timer);
        socket.onopen = socket.onclose = socket.onerror = null;
        socket.close();
        if (error) reject(error); else resolve();
      };
      const timer = setTimeout(() => finish(new Error('direct target WS probe pending')), 3000);
      socket.onopen = () => finish(new Error('direct target WS unexpectedly opened'));
      socket.onclose = () => finish();
    });
  }
}
