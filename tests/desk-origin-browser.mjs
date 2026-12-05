import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:https';
import {createHash, X509Certificate} from 'node:crypto';
import {once} from 'node:events';
import {chromium} from 'playwright';

const require = createRequire(import.meta.url);
const {installDeskOriginGuard} = require('../../scripts/desk_accept_origin.cjs');
const {installDeskMetrics} = require('../../scripts/desk_accept_metrics.cjs');
const {installDeskByteValidator} = require('../../scripts/desk_byte_validator.cjs');
const FIXTURE_KEY = 'public-desk-acceptance-fixture-key';
const credentials = {
  cert: await readFile(new URL('../../gateway/third_party/yamux/testdata/cert.pem', import.meta.url)),
  key: await readFile(new URL('../../gateway/third_party/yamux/testdata/key.pem', import.meta.url)),
};
let browser;
before(async () => {
  const spki = new X509Certificate(credentials.cert).publicKey.export({type: 'spki', format: 'der'});
  browser = await chromium.launch({channel: process.env.DESK_TEST_BROWSER_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chromium'), headless: true, args: [`--ignore-certificate-errors-spki-list=${createHash('sha256').update(spki).digest('base64')}`]});
});
after(async () => { await browser?.close(); });

async function fixtureServer(testCase, handler) {
  const server = createServer(credentials, handler);
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('secureConnection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  testCase.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  return {server, origin: `https://127.0.0.1:${server.address().port}`};
}

async function guardedPage(testCase, target) {
  const context = await browser.newContext({serviceWorkers: 'block'});
  testCase.after(() => context.close());
  const guard = await installDeskOriginGuard(context, target);
  return {page: await guard.newPage(), guard};
}

function html(response, content) {
  response.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
  response.end(content);
}

test('same-origin redirect, input events and local form submission remain usable', async testCase => {
  const local = await fixtureServer(testCase, (request, response) => {
    if (request.url === '/redirect') {
      response.writeHead(302, {location: '/desk'});
      response.end();
      return;
    }
    html(response, `<form action="/login" onsubmit="event.preventDefault();window.submitted=true"><input id="credential"><button>Connect</button></form>`);
  });
  const {page, guard} = await guardedPage(testCase, local.origin);
  await page.goto(local.origin+'/redirect');
  let reads = 0;
  await guard.enterCredential(page, () => { reads++; return FIXTURE_KEY; });
  await page.waitForFunction(() => window.submitted === true);
  assert.equal(await page.inputValue('#credential'), FIXTURE_KEY);
  assert.equal(reads, 1);
  assert.equal(guard.blockedRequests(), 0);
});

test('the origin guard streams a 500 MiB upload without intercepting its body', async testCase => {
  const size = 500 * 1024 * 1024;
  let received = 0;
  const digest = createHash('sha256');
  const local = await fixtureServer(testCase, (request, response) => {
    if (request.url !== '/upload') {
      html(response, '<input id="credential"><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">');
      return;
    }
    request.on('data', bytes => { received += bytes.length; digest.update(bytes); });
    request.on('end', () => response.end(String(received)));
  });
  const {page, guard} = await guardedPage(testCase, local.origin);
  const validatorURL = await installDeskByteValidator(page.context(), page, local.origin + '/');
  await page.goto(local.origin);
  const result = await page.evaluate(async validatorURL => {
    const worker = new Worker(validatorURL);
    try {
      await new Promise((resolve, reject) => {
        worker.onmessage = resolve;
        worker.onerror = event => reject(Error(event.message));
        worker.postMessage({id: 1, pattern: Uint8Array.of(7)});
      });
    } finally { worker.terminate(); }
    const part = new Uint8Array(1024 * 1024).fill(7);
    const body = new Blob(Array(500).fill(part));
    return (await fetch('/upload', {method: 'POST', body})).text();
  }, validatorURL);
  assert.equal(Number(result), size);
  assert.equal(received, size);
  const expected = createHash('sha256');
  const part = Buffer.alloc(1024 * 1024, 7);
  for (let i = 0; i < 500; i++) expected.update(part);
  assert.equal(digest.digest('hex'), expected.digest('hex'));
  assert.equal(guard.violated(), false);
});

test('the same-origin download worker validates chunk offsets and rejects corrupt bytes under CSP', async testCase => {
  const source = await readFile(new URL('../../scripts/desk_byte_validator.js', import.meta.url), 'utf8');
  const local = await fixtureServer(testCase, (request, response) => {
    if (request.url === '/validator.js') {
      response.writeHead(200, {'content-type': 'text/javascript'});
      response.end(source);
    } else {
      response.setHeader('content-security-policy', "default-src 'self'; script-src 'self'");
      html(response, '<input id="credential">');
    }
  });
  const {page, guard} = await guardedPage(testCase, local.origin);
  await page.goto(local.origin);
  const result = await page.evaluate(async () => {
    const worker = new Worker('/validator.js');
    try {
      const check = data => new Promise((resolve, reject) => {
        worker.onmessage = event => resolve(event.data);
        worker.onerror = event => reject(Error(event.message));
        worker.postMessage(data);
      });
      await check({id: 1, pattern: Uint8Array.of(7, 9, 11)});
      const good = await check({id: 2, offset: 2, chunks: [Uint8Array.of(11, 7), Uint8Array.of(9)]});
      const bad = await check({id: 3, offset: 5, chunks: [Uint8Array.of(11, 0)]});
      return {good, bad};
    } finally { worker.terminate(); }
  });
  assert.deepEqual(result.good, {id: 2});
  assert.equal(result.bad.error, 'binary download mismatch at 6');
  assert.equal(guard.violated(), false);
});

test('foreign redirect is blocked before contact and before credential loading', async testCase => {
  let received = 0;
  const foreign = await fixtureServer(testCase, (_, response) => { received++; html(response, '<input id="credential">'); });
  const local = await fixtureServer(testCase, (_, response) => {
    response.writeHead(302, {location: foreign.origin+'/collect'});
    response.end();
  });
  const {page, guard} = await guardedPage(testCase, local.origin);
  await assert.rejects(page.goto(local.origin));
  let reads = 0;
  await assert.rejects(guard.enterCredential(page, () => { reads++; return FIXTURE_KEY; }));
  assert.equal(received, 0);
  assert.equal(reads, 0);
  assert.ok(guard.blockedRequests() > 0);
});

test('foreign form, base URL and submit override are rejected before loading credentials', async testCase => {
  let received = 0;
  const foreign = await fixtureServer(testCase, (_, response) => { received++; response.end('unexpected'); });
  const pages = [
    `<form action="${foreign.origin}/collect"><input id="credential"><button>Connect</button></form>`,
    `<base href="${foreign.origin}/"><form action="collect"><input id="credential"><button>Connect</button></form>`,
    `<form action="/local"><input id="credential"><button formaction="${foreign.origin}/collect">Connect</button></form>`,
  ];
  const local = await fixtureServer(testCase, (request, response) => html(response, pages[Number(request.url.slice(1))] || pages[0]));
  for (let index = 0; index < pages.length; index++) {
    const {page, guard} = await guardedPage(testCase, local.origin);
    await page.goto(local.origin+'/'+index);
    let reads = 0;
    await assert.rejects(guard.enterCredential(page, () => { reads++; return FIXTURE_KEY; }), /form origin/);
    assert.equal(reads, 0);
    assert.equal(await page.inputValue('#credential'), '');
  }
  assert.equal(received, 0);
});

test('foreign frames and opaque documents cannot receive credentials', async testCase => {
  let received = 0;
  const foreign = await fixtureServer(testCase, (_, response) => { received++; html(response, '<input id="credential">'); });
  const local = await fixtureServer(testCase, (_, response) => html(response, `<iframe src="${foreign.origin}/frame"></iframe><input id="credential">`));
  const {page, guard} = await guardedPage(testCase, local.origin);
  await page.goto(local.origin);
  let reads = 0;
  await assert.rejects(guard.enterCredential(page, () => { reads++; return FIXTURE_KEY; }));
  assert.equal(reads, 0);
  assert.equal(received, 0);
  const clean = await guardedPage(testCase, local.origin);
  await clean.page.goto('data:text/html,<input id="credential">');
  await assert.rejects(clean.guard.enterCredential(clean.page, () => { reads++; return FIXTURE_KEY; }));
  assert.equal(reads, 0);
});

test('a same-origin POST cannot redirect credential data to another origin', async testCase => {
  let received = 0;
  const foreign = await fixtureServer(testCase, (_, response) => { received++; response.end('unexpected'); });
  const local = await fixtureServer(testCase, (request, response) => {
    if (request.url === '/forward') {
      response.writeHead(307, {location: foreign.origin+'/collect'});
      response.end();
      return;
    }
    html(response, `<form action="/local" onsubmit="event.preventDefault();fetch('/forward',{method:'POST',body:document.getElementById('credential').value}).catch(()=>window.redirectBlocked=true)"><input id="credential"><button>Connect</button></form>`);
  });
  const {page, guard} = await guardedPage(testCase, local.origin);
  await page.goto(local.origin);
  await guard.enterCredential(page, () => FIXTURE_KEY);
  await page.waitForFunction(() => window.redirectBlocked === true);
  assert.equal(received, 0);
  assert.ok(guard.blockedRequests() > 0);
});

test('cross-origin WebSockets are blocked while approved WebSockets still deliver data', async testCase => {
  let foreignUpgrades = 0;
  const foreign = await fixtureServer(testCase, (_, response) => response.end('unexpected'));
  foreign.server.on('upgrade', (_, socket) => { foreignUpgrades++; socket.destroy(); });
  const local = await fixtureServer(testCase, (_, response) => html(response, '<input id="credential">'));
  local.server.on('upgrade', (request, socket) => {
    const accept = createHash('sha1').update(request.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
    socket.write(Buffer.from([0x81, 7, ...Buffer.from('fixture')]));
    socket.on('data', data => {
      if ((data[0] & 0x0f) === 8) {
        socket.end(Buffer.from([0x88, 0]));
      }
    });
  });
  const {page, guard} = await guardedPage(testCase, local.origin);
  await page.goto(local.origin);
  const allowed = await page.evaluate(address => new Promise((resolve, reject) => {
    const socket = new WebSocket(address);
    socket.onmessage = event => { resolve(event.data); socket.close(); };
    socket.onerror = () => reject(Error('approved socket failed'));
  }), local.origin.replace('https:', 'wss:')+'/socket');
  assert.equal(allowed, 'fixture');
  await page.evaluate(address => new Promise(resolve => {
    const socket = new WebSocket(address);
    socket.onclose = () => resolve();
    socket.onerror = () => resolve();
  }), foreign.origin.replace('https:', 'wss:')+'/collect');
  assert.equal(foreignUpgrades, 0);
  assert.equal(guard.blockedRequests(), 1);
});

test('real closed browser peers leave only capped scalar instrumentation samples', async testCase => {
  const local = await fixtureServer(testCase, (_, response) => html(response, '<input id="credential">'));
  const {page} = await guardedPage(testCase, local.origin);
  await page.addInitScript(installDeskMetrics);
  await page.goto(local.origin);
  const retained = await page.evaluate(() => {
    for (let index = 0; index < 100; index++) new RTCPeerConnection().close();
    return {retention: globalThis.qaDeskMetrics.retention(), samples: globalThis.qaDeskMetrics.peerSamplesAfter(0), created: globalThis.qaPeerSequence};
  });
  assert.equal(retained.created, 100);
  assert.equal(retained.retention.activePeers, 0);
  assert.equal(retained.retention.recentPeerSamples, 16);
  assert.equal(retained.samples.length, 16);
});
