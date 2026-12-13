import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../packages/viewer/ssh.js', import.meta.url), 'utf8');
const access = await readFile(new URL('../packages/viewer/access.js', import.meta.url), 'utf8');
const challengeAPI = access.slice(access.indexOf('export function sessionURL'), access.indexOf('export function createSession')).replaceAll('export ', '');
const start = source.indexOf('async function credentialAnswer');
const end = source.indexOf('const cancelChallenge', start);

test('a delayed credential upload cannot answer or alter a replacement challenge', async () => {
  const elements = new Map();
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, { value: '', disabled: false });
    return elements.get(id);
  };
  get('auth-method').value = 'password';
  get('ssh-password').value = 'test-only';
  const tab = { generation: 1, session: { business_session_id: 'session' } };
  const first = { tab, generation: 1, info: { id: 'first', kind: 'credentials' } };
  const second = { ...first, info: { id: 'second', kind: 'credentials' } };
  const requests = [];
  let release;
  const context = vm.createContext({
    $: get,
    base: '/ssh/',
    challenge: first,
    request: (url) => {
      requests.push(url);
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  });
  vm.runInContext(challengeAPI + source.slice(start, end), context);
  const old = get('challenge-form').onsubmit({ preventDefault() {} });
  context.challenge = second;
  get('challenge-submit').disabled = true;
  release({ credential_ref: 'test-ref' });
  await old;
  assert.deepEqual(requests, ['/ssh/credentials/']);
  assert.equal(context.challenge, second);
  assert.equal(get('challenge-submit').disabled, true);
});
