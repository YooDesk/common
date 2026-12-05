import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { chromium } from 'playwright';
import { blockProductTargets, probeProductTargets } from './product-network-guard.mjs';

const servers = [];
let browser, reachedHTTP = 0, reachedWebSocket = 0;
try {
  for (let i = 0; i < 2; i++) {
    const server = createServer((_request, response) => { reachedHTTP++; response.end('forbidden'); });
    server.on('upgrade', (_request, socket) => { reachedWebSocket++; socket.destroy(); });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  }
  const executablePath = process.env.REMOTE_ACCESS_QA_BROWSER || (process.platform === 'win32' ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : undefined);
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext();
  const origins = servers.map((server) => `http://127.0.0.1:${server.address().port}`);
  const counts = await blockProductTargets(context, origins);
  const page = await context.newPage();
  await page.evaluate(probeProductTargets, origins);
  assert.deepEqual(counts(), { http: 2, websocket: 2 });
  assert.equal(reachedHTTP, 0);
  assert.equal(reachedWebSocket, 0);
  // A later backend WS attempt is observable and invalidates the exact baseline.
  await page.evaluate(probeProductTargets, [origins[1]]);
  assert.deepEqual(counts(), { http: 3, websocket: 3 });
  assert.equal(reachedWebSocket, 0);
  console.log('Both product targets: real HTTP/WS probes blocked; extra backend attempt detected');
} finally {
  await browser?.close();
  await Promise.all(servers.map((server) => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  }));
}
