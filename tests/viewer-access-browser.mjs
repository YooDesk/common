import { productID } from './product-id.mjs';
// 隔离HTTP夹具验证真实Web Locks/三标签CSRF轮换；不连接远端主机。
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

const source = await readFile(new URL('../packages/viewer/access.js', import.meta.url));
const deskUI = await readFile(new URL('../packages/desk/app.js', import.meta.url), 'utf8');
// 使用实际desk请求/续期函数，验证与原生viewer共享Cookie时的CSRF轮换。
const deskSource = `var productId='${productID}', api='/${productID}/webclient/desk/api/v2',
  access='/${productID}/webclient/access/v2', state={csrf:''}, connectionWanted=true,
  connectorAccess=false;
  function saveRefreshProof() {}
  function say(text) { throw Error(text); }
  function expireAccess() { connectionWanted=false; clearTimeout(accessRenewalTimer); }
  ${deskUI.slice(deskUI.indexOf('  function requestId()'), deskUI.indexOf('  function showLogin('))}
  ${deskUI.slice(deskUI.indexOf('  var accessRenewalTimer;'), deskUI.indexOf('  function afterLogin('))}
  export async function initAccess() {
    var info=await request('GET', access+'/session/'); state.csrf=info.csrf_token; state.accessInstance=info.accessInstance; scheduleAccessRenewal(info);
  }
  export { request as deskRequest };`;
let now = Date.now(),
  deadline = now + 3600000,
  csrf = 'initial',
  renewals = 0,
  writes = 0;
const server = createServer((req, res) => {
  if (req.url === '/access.js') {
    res.setHeader('Content-Type', 'text/javascript');
    res.end(source);
    return;
  }
  if (req.url === '/desk.js') {
    res.setHeader('Content-Type', 'text/javascript');
    res.end(deskSource);
    return;
  }
  if (req.url.startsWith(`/${productID}/`)) {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('X-Access-Instance', 'instance-A');
    if (now >= deadline) {
      res.writeHead(401).end(JSON.stringify({ error: { message: 'expired' } }));
      return;
    }
    if (req.method === 'POST') {
      if (req.headers['x-csrf-token'] !== csrf) {
        res.writeHead(400).end(
          JSON.stringify({
            error: {
              message: 'stale CSRF',
              code: 'invalid_request',
              retryable: true,
              details: { stage: 'csrf', field: 'x-csrf-token' },
            },
          }),
        );
        return;
      }
      if (req.url.endsWith('/session/renew/')) {
        csrf = `renewed-${++renewals}`;
        deadline = now + 3600000;
      } else writes++;
    }
    res.end(
      JSON.stringify({ data: { csrf_token: csrf, expires_at: new Date(deadline).toISOString() } }),
    );
    return;
  }
  res.setHeader('Content-Type', 'text/html');
  res.end(`<!doctype html><html data-product-id="${productID}" data-capability="vnc"><body>
    <div id="login"></div><div id="login-error"></div><div id="message"></div>
    <form id="login-form"></form><input id="credential"><button id="logout"></button>
    <script type="module">import * as api from '${req.url === '/desk' ? '/desk.js' : '/access.js'}'; window.api = api;
      await api.initAccess(async () => {}, async () => {}); window.ready = true;</script>`);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  // 此夹具推进逻辑时间验证续期排程；网络超时的取消行为由真实时钟回归另测。
  await context.addInitScript(() => {
    AbortSignal.timeout = () => new AbortController().signal;
  });
  const pages = await Promise.all([context.newPage(), context.newPage(), context.newPage()]);
  for (const [index, page] of pages.entries()) {
    await page.clock.install({ time: now });
    await page.goto(`http://127.0.0.1:${server.address().port}/${index === 2 ? 'desk' : ''}`);
    await page.waitForFunction(() => window.ready);
  }
  for (let i = 0; i < 24; i++) {
    now += 300000;
    const previous = renewals;
    // 分步推进，给真实网络响应机会完成；不能把15秒请求超时也瞬间跳过去。
    for (let tick = 0; tick < 30; tick++) {
      await pages[0].clock.runFor(10000);
      await delay(5);
    }
    for (let attempt = 0; renewals === previous && attempt < 100; attempt++) await delay(10);
    assert.ok(renewals > previous, 'viewer must renew while open for two hours');
    const beforeDesk = renewals;
    for (let tick = 0; tick < 30; tick++) {
      await pages[2].clock.runFor(10000);
      await delay(5);
    }
    for (let attempt = 0; renewals === beforeDesk && attempt < 100; attempt++) await delay(10);
    assert.ok(renewals > beforeDesk, 'desk must also renew');
    await pages[1].evaluate(() =>
      window.api.request(`/${document.documentElement.dataset.productId}/business/`, { method: 'POST', body: {} }),
    );
  }
  await Promise.all([
    pages[0].evaluate(() =>
      window.api.request(`/${document.documentElement.dataset.productId}/webclient/access/v2/session/renew/`, { method: 'POST' }),
    ),
    pages[1].evaluate(() => window.api.request(`/${document.documentElement.dataset.productId}/business/`, { method: 'POST', body: {} })),
    pages[2].evaluate(() => window.api.deskRequest('POST', `/${document.documentElement.dataset.productId}/business/`, {})),
  ]);
  assert.equal(writes, 26);
  console.log('PASS: two hours of renewal and concurrent native/desk writes in three browser tabs');
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
