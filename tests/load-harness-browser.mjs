// Fixed fake credential, two loopback origins, real browser network assertions.
import { createServer } from 'node:http';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { scopeFixtureCredentials } from './load-harness.mjs';

const seen = [];
const foreign = createServer((request, response) => {
  seen.push({ path: request.url, authorization: request.headers.authorization });
  response.setHeader('Access-Control-Allow-Origin', '*');
  response.setHeader('Access-Control-Allow-Headers', 'authorization');
  response.end('foreign');
});
foreign.on('upgrade', (request, socket) => {
  seen.push({ path: request.url, authorization: request.headers.authorization });
  socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
});
foreign.listen(0, '127.0.0.1');
await once(foreign, 'listening');
const other = `http://127.0.0.1:${foreign.address().port}`;
const fixture = createServer((request, response) => {
  if (request.url === '/redirect') { response.writeHead(302, { Location: other + '/redirected' }); response.end(); return; }
  if (request.url === '/credential') { response.end(request.headers.authorization || ''); return; }
  response.end('<!doctype html><title>fixture</title>');
});
fixture.listen(0, '127.0.0.1');
await once(fixture, 'listening');
let browser;
try {
  const executablePath = process.env.REMOTE_ACCESS_QA_BROWSER || (process.platform === 'win32' ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : undefined);
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext();
  const origin = `http://127.0.0.1:${fixture.address().port}`;
  const page = await context.newPage();
  const dispose = await scopeFixtureCredentials(page, origin, 'fixed-fixture-token');
  await page.goto(origin);
  assert.equal(await page.evaluate(() => fetch('/credential').then((r) => r.text())), 'Bearer fixed-fixture-token');
  await page.evaluate((other) => fetch(other + '/direct').then((r) => r.text()), other);
  await page.evaluate(() => fetch('/redirect').then((r) => r.text()));
  await page.evaluate((other) => new Promise((resolve, reject) => {
    const socket = new WebSocket(other.replace('http:', 'ws:') + '/foreign-ws');
    const timer = setTimeout(() => { socket.close(); reject(new Error('fixture WebSocket did not fail')); }, 2000);
    socket.onerror = () => { clearTimeout(timer); resolve(); };
  }), other);
  assert.ok(seen.some((item) => item.path === '/direct'));
  assert.ok(seen.some((item) => item.path === '/redirected'));
  assert.ok(seen.some((item) => item.path === '/foreign-ws'));
  assert.ok(seen.every((item) => item.authorization === undefined));
  await dispose();
  console.log('Fixture credential stays within approved origin, including redirect');
} finally {
  await browser?.close();
  fixture.closeAllConnections(); foreign.closeAllConnections();
  await Promise.all([new Promise((resolve) => fixture.close(resolve)), new Promise((resolve) => foreign.close(resolve))]);
}
