import { productID } from './product-id.mjs';
// Actual driver + actual SDK: create succeeds, negotiation fails, known SID must release.
import assert from 'node:assert/strict';
import { createServer } from 'node:https';
import { createHash, createPrivateKey, X509Certificate } from 'node:crypto';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
const root = await mkdtemp(join(tmpdir(), 'gateway-file-failure-'));
const sid = 'fixture-file-session-00000001';
const csrf = 'fixture-csrf-00000000000001';
const token = 'fixture-private-file-cookie';
let created = 0,
  negotiated = 0,
  released = 0,
  cookieSeen = false;
const server = createServer({ cert: certificate.toString(), key }, async (request, response) => {
  response.setHeader('Content-Type', 'application/json');
  if (request.url === `/${productID}/api/v2/browser/session/`) {
    response.end(JSON.stringify({ data: { csrf_token: csrf } }));
    return;
  }
  if (request.url === `/${productID}/api/v2/sessions/`) {
    created++;
    response.writeHead(201);
    response.end(
      JSON.stringify({
        data: {
          session_id: sid,
          negotiation_generation: '1',
          lease_version: '1',
          lease_expires_at: new Date(Date.now() + 60000).toISOString(),
        },
      }),
    );
    return;
  }
  if (request.url === `/${productID}/api/v2/sessions/${sid}/negotiate/`) {
    negotiated++;
    response.writeHead(503);
    response.end(JSON.stringify({ v: 2, error: { code: 'remote_negotiation_interrupted' } }));
    return;
  }
  if (request.url === `/${productID}/api/v2/sessions/${sid}/release/`) {
    released++;
    cookieSeen = request.headers.cookie?.includes(token) ?? false;
    let body = '';
    for await (const part of request) body += part;
    assert.equal(JSON.parse(body).expected_negotiation_generation, '1');
    response.writeHead(204);
    response.end();
    return;
  }
  response.setHeader('Content-Type', 'text/html');
  response.end('<!doctype html><title>isolated file fixture</title>');
});
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `https://127.0.0.1:${server.address().port}`;
  const jobPath = join(root, 'job.json');
  await writeFile(jobPath, JSON.stringify({ token, csrf, profile: 'smoke' }), { mode: 0o600 });
  const browser =
    process.env.REMOTE_ACCESS_QA_BROWSER ||
    (process.platform === 'win32'
      ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
      : undefined);
  let failed = false;
  try {
    await promisify(execFile)(process.execPath, ['tests/product-file-load.mjs', jobPath], {
      env: {
        ...process.env,
        REMOTE_ACCESS_PRODUCT_ORIGIN: origin,
        REMOTE_ACCESS_PRODUCT_MODE: 'turn',
        REMOTE_ACCESS_PRODUCT_SPKI: pin,
        ...(browser ? { REMOTE_ACCESS_QA_BROWSER: browser } : {}),
      },
      timeout: 30000,
    });
  } catch (error) {
    failed = true;
    assert.equal(error.code, 1);
    assert.equal((error.stdout + error.stderr).includes(token), false);
  }
  assert.equal(failed, true);
  assert.deepEqual([created, negotiated, released, cookieSeen], [1, 1, 1, true]);
  console.log('Actual file driver/SDK releases returned SID after negotiation failure');
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}
