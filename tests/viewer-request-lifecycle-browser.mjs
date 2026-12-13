import { productID } from './product-id.mjs';
// 真实时钟/HTTP/Chromium回归：慢业务、前置读取取消及pagehide关闭，不连接远端主机。
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

const native = await readFile(new URL('../packages/viewer/access.js', import.meta.url));
const ui = await readFile(new URL('../packages/desk/app.js', import.meta.url), 'utf8');
const desk = `var productId='${productID}', api='/${productID}/webclient/desk/api/v2',
  access='/${productID}/webclient/access/v2', state={csrf:'',sessionId:'fixture'}, connectionWanted=true,
  connectionGeneration=0, reconnectTimer, connectionController=new AbortController(), viewerRecoveryCredential='fixture',
  transportRecoveryController=new AbortController(), transportRecoveryTimer, transportRecoveryPending=true, transportRecoveryNavigating=true;
  const recoverySignal=transportRecoveryController.signal;
  ${ui.slice(ui.indexOf('  function stopViewerTransportRecovery()'), ui.indexOf('  function ensureGeneration('))}
  ${ui.slice(ui.indexOf('  function cancelConnectionAttempts()'), ui.indexOf('  function stopConnection()'))}
  var chat={clear(){} }; function teardown(){state.sessionId=null;}
  function expireAccess(){connectionWanted=false;}
  ${ui.slice(ui.indexOf('  function requestId()'), ui.indexOf('  function showLogin('))}
  ${ui.slice(ui.indexOf('  function closeOnPageHide()'), ui.indexOf("  window.addEventListener('pagehide', closeOnPageHide);"))}
  window.addEventListener('pagehide', () => {
    closeOnPageHide();
    if (connectionWanted || viewerRecoveryCredential || transportRecoveryPending || transportRecoveryNavigating ||
        !recoverySignal.aborted || !connectionController.signal.aborted || state.sessionId !== null) throw Error('incomplete pagehide cleanup');
  });
  export async function initAccess(){var info=await request('GET',access+'/session/');state.csrf=info.csrf_token;state.accessInstance=info.accessInstance;}
  export function invoke(url,options){return request(options.method,url,options.body,options.signal);}`;
let slow,
  stall = false,
  preflights = 0,
  deletes = 0,
  writes = 0,
  csrf = 'initial';
let instance = 'instance-A',
  changeAfterRead = false,
  changeOnRejectedWrite = false;
const server = createServer((req, res) => {
  if (req.url === '/access.js' || req.url === '/desk.js') {
    res.setHeader('Content-Type', 'text/javascript');
    res.end(req.url === '/access.js' ? native : desk);
    return;
  }
  const json = (status, value) => {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('X-Access-Instance', instance);
    res.writeHead(status).end(JSON.stringify(value));
  };
  if (req.url.endsWith('/session/')) {
    preflights++;
    if (stall) return;
    json(200, {
      data: { csrf_token: csrf, expires_at: new Date(Date.now() + 3600000).toISOString() },
    });
    if (changeAfterRead) {
      changeAfterRead = false;
      instance += '-new';
      csrf = 'new-login';
    }
    return;
  }
  if (req.method === 'DELETE') {
    deletes++;
    res.writeHead(204).end();
    return;
  }
  if (req.method === 'POST') {
    if (req.headers['x-access-instance'] && req.headers['x-access-instance'] !== instance) {
      json(403, {
        error: { code: 'forbidden', message: 'access session instance changed', retryable: false },
      });
      return;
    }
    if (changeOnRejectedWrite) {
      changeOnRejectedWrite = false;
      instance += '-new';
      csrf = 'new-login';
      json(400, {
        error: {
          code: 'invalid_request',
          message: 'invalid csrf token',
          retryable: true,
          details: { stage: 'csrf', field: 'x-csrf-token' },
        },
      });
      return;
    }
    if (req.headers['x-csrf-token'] !== csrf) {
      json(400, {
        error: {
          code: 'invalid_request',
          message: 'invalid csrf token',
          retryable: true,
          details: { stage: 'csrf', field: 'x-csrf-token' },
        },
      });
      return;
    }
    if (req.url === '/slow') {
      slow = res;
      return;
    }
    if (req.url.endsWith('/renew/')) csrf = `renewed-${writes}`;
    writes++;
    json(200, {
      data: { csrf_token: csrf, expires_at: new Date(Date.now() + 3600000).toISOString() },
    });
    return;
  }
  res.setHeader('Content-Type', 'text/html');
  res.end(`<html data-product-id="${productID}" data-capability="vnc"><body>
    <div id="login"></div><div id="login-error"></div><div id="message"></div><form id="login-form"></form><input id="credential"><button id="logout"></button>
    <script type="module">import * as api from '${req.url === '/desk' ? '/desk.js' : '/access.js'}';
    window.invoke=api.invoke || api.request; await api.initAccess(async()=>{},async()=>{});window.ready=true;</script>`);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });
async function until(predicate) {
  for (let i = 0; !predicate() && i < 100; i++) await delay(10);
  assert.ok(predicate(), 'expected HTTP request was not received');
}
try {
  const context = await browser.newContext();
  const a = await context.newPage(),
    b = await context.newPage();
  const errors = [];
  for (const [page, path] of [
    [a, '/native'],
    [b, '/desk'],
  ]) {
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(origin + path);
    await page.waitForFunction(() => window.ready);
  }
  await a.evaluate(() => {
    window.pending = window.invoke('/slow', { method: 'POST', body: {} });
  });
  await until(() => !!slow);
  // 慢业务未完成时，另一标签的写入和续期都必须独立完成。
  await b.evaluate(async () => {
    await window.invoke('/fast', { method: 'POST', body: {} });
    await window.invoke(`/${document.documentElement.dataset.productId}/webclient/access/v2/session/renew/`, { method: 'POST' });
  });
  assert.equal(writes, 2);
  slow.setHeader('Content-Type', 'application/json');
  slow.end('{"data":{}}');
  await a.evaluate(() => window.pending);

  // 两套客户端的前置session读取都必须继承调用方取消，不得发出业务请求。
  for (const page of [a, b]) {
    stall = true;
    const before = preflights;
    await page.evaluate(() => {
      window.controller = new AbortController();
      window.cancelled = window
        .invoke('/must-not-run', { method: 'POST', body: {}, signal: window.controller.signal })
        .then(
          () => 'success',
          (e) => e.name,
        );
    });
    await until(() => preflights > before);
    await page.evaluate(() => window.controller.abort());
    assert.equal(await page.evaluate(() => window.cancelled), 'AbortError');
    stall = false;
  }
  assert.equal(writes, 2);
  // 确认取消未留下跨标签锁；随后仍能正常写入。
  await a.evaluate(() => window.invoke('/fast', { method: 'POST', body: {} }));
  await b.goto(origin + '/away');
  await until(() => deletes === 1);
  // 读取后Cookie切换、以及CSRF拒绝后的新登录，两种顺序都不能继承旧操作。
  for (const path of ['/native', '/desk']) {
    for (const duringRetry of [false, true]) {
      const page = await context.newPage();
      await page.goto(origin + path);
      await page.waitForFunction(() => window.ready);
      const before = writes;
      if (duringRetry) changeOnRejectedWrite = true;
      else changeAfterRead = true;
      const result = await page.evaluate(() =>
        window.invoke('/old-intent', { method: 'POST', body: {} }).then(
          () => ({ ok: true }),
          (e) => ({ name: e.name, status: e.status }),
        ),
      );
      if (duringRetry) assert.equal(result.name, 'AbortError');
      else assert.equal(result.status, 403);
      assert.equal(writes, before, 'old operation must never execute in new login');
      await page.close();
    }
  }
  assert.deepEqual(errors, []);
  console.log('PASS: slow writes, abort, pagehide, and native/desk login-instance races');
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
