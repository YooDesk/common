// Run the actual driver against a disposable HTTPS fixture that fails before RTC.
import { productID } from './product-id.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:https';
import { createHash, createPrivateKey, X509Certificate } from 'node:crypto';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const certificate = new X509Certificate(
  await readFile(
    new URL('../../../connector/tests/fixtures/expired-wrong-name.der', import.meta.url),
  ),
);
const key = createPrivateKey({
  key: await readFile(
    new URL('../../../connector/tests/fixtures/expired-wrong-name-key.der', import.meta.url),
  ),
  format: 'der',
  type: 'pkcs8',
}).export({ format: 'pem', type: 'pkcs8' });
const pin = createHash('sha256')
  .update(certificate.publicKey.export({ format: 'der', type: 'spki' }))
  .digest('base64');
const root = await mkdtemp(join(tmpdir(), 'gateway-turn-failure-'));
let releases = 0;
let cookieSeen = false;
const cookie = 'fixed-cookie-only-fixture';
const server = createServer({ cert: certificate.toString(), key }, async (request, response) => {
  if (request.url === '/fixture-release') {
    releases++;
    cookieSeen = request.headers.cookie?.includes(cookie) ?? false;
    response.end('accepted');
    return;
  }
  response.setHeader('Content-Type', 'text/html');
  response.end(`<!doctype html><script>window[${JSON.stringify(`${productID}-transport-sdk`)}]={
    negotiateSession:async()=>{throw new Error('fixed early fixture failure')},
    releaseSession:async()=>{const r=await fetch('/fixture-release',{method:'POST'});if(!r.ok)throw new Error('release failure')}
  };</script>`);
});
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `https://127.0.0.1:${server.address().port}`;
  const job = {
    origin,
    token: cookie,
    csrf: 'fixed-fixture-csrf',
    initial: { session_id: 'fixed-session', negotiation_generation: '1', lease_version: '1' },
    spki: pin,
    backend: 'https://127.0.0.1:1',
    download_sha256: '0'.repeat(64),
    turn_ip: '127.0.0.1',
  };
  const path = join(root, 'job.json');
  await writeFile(path, JSON.stringify(job), { mode: 0o600 });
  const browser =
    process.env.REMOTE_ACCESS_QA_BROWSER ||
    (process.platform === 'win32'
      ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
      : undefined);
  let failed = false;
  try {
    await promisify(execFile)(process.execPath, ['tests/turn-account-browser.mjs', path], {
      cwd: resolve('.'),
      env: { ...process.env, ...(browser ? { REMOTE_ACCESS_QA_BROWSER: browser } : {}) },
      timeout: 30000,
    });
  } catch (error) {
    failed = true;
    assert.equal(error.code, 1);
    assert.equal((error.stdout + error.stderr).includes(cookie), false);
    assert.ok(error.stderr.includes('"releaseRequestSucceeded":true'));
  }
  assert.equal(failed, true);
  assert.equal(releases, 1);
  assert.equal(cookieSeen, true);
  console.log(
    'Actual TURN driver failure released known session with HttpOnly cookie; no cookie value logged',
  );
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}
