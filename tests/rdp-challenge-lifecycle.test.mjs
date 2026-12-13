import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../packages/viewer/rdp.js', import.meta.url), 'utf8');
const access = await readFile(new URL('../packages/viewer/access.js', import.meta.url), 'utf8');
const challengeAPI = access.slice(access.indexOf('export function sessionURL'), access.indexOf('export function createSession')).replaceAll('export ', '');
const start = source.indexOf('const certificateKey');
const end = source.indexOf("$('rdp-certificate-accept').onclick", start);

test('a stale RDP certificate response cannot trust or close a replacement dialog', async () => {
  const first = {
    gen: 1,
    session: { business_session_id: 'old' },
    info: {
      id: 'old',
      payload: { host: 'old.example', port: 3389, sha256: 'digest' },
    },
  };
  const second = {
    gen: 2,
    session: { business_session_id: 'new' },
    info: {
      id: 'new',
      payload: { host: 'new.example', port: 3389, sha256: 'digest' },
    },
  };
  let resolve;
  let submissions = 0;
  let closed = 0;
  const context = vm.createContext({
    base: '/rdp/',
    certificate: first,
    generation: 1,
    acceptedCertificate: null,
    request: () => {
      submissions += 1;
      return new Promise((done) => {
        resolve = done;
      });
    },
    $: () => ({
      close: () => {
        closed += 1;
      },
    }),
  });
  vm.runInContext(challengeAPI + source.slice(start, end), context);
  const old = context.certificateAnswer('accept_once');
  await context.certificateAnswer('accept_once');
  assert.equal(submissions, 1);
  context.generation = 2;
  context.certificate = second;
  resolve();
  await old;
  assert.equal(context.acceptedCertificate, null);
  assert.equal(context.certificate, second);
  assert.equal(closed, 0);
  const current = context.certificateAnswer('accept_once');
  resolve();
  await current;
  assert.equal(context.acceptedCertificate, JSON.stringify(['new.example', 3389, 'digest']));
  assert.equal(closed, 1);
});
