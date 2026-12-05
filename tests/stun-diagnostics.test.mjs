import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const html = await readFile(
  new URL('../../scripts/stun_diagnostics/index.html', import.meta.url),
  'utf8',
);
const source = html.match(/<script>([\s\S]*?)<\/script>/)[1];
function fixture(Peer) {
  const elements = new Map();
  const element = () => ({
    children: [],
    textContent: '',
    append(...values) {
      this.children.push(...values);
    },
    replaceChildren() {
      this.children = [];
    },
  });
  const document = {
    querySelector(id) {
      if (!elements.has(id)) elements.set(id, element());
      return elements.get(id);
    },
    createElement: element,
  };
  const context = vm.createContext({
    document,
    navigator: { userAgent: 'Chromium fixture' },
    performance,
    RTCPeerConnection: Peer,
    setTimeout,
    clearTimeout,
    isSecureContext: true,
    Blob,
    URL,
  });
  vm.runInContext(source, context);
  return { context, elements };
}
for (const stage of ['offer', 'description'])
  test(`whole probe deadline closes a peer stalled at ${stage}`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const peers = [];
    const { context } = fixture(
      class {
        constructor() {
          peers.push(this);
        }
        createDataChannel() {}
        createOffer() {
          return stage === 'offer' ? new Promise(() => {}) : Promise.resolve({});
        }
        setLocalDescription() {
          return new Promise(() => {});
        }
        close() {
          this.closed = true;
        }
      },
    );
    const result = vm.runInContext('probe(servers[0])', context);
    await new Promise(setImmediate);
    t.mock.timers.tick(12000);
    assert.equal((await result).error, 'TimeoutError');
    assert.equal(peers[0].closed, true);
    assert.equal(peers[0].onicecandidate, null);
  });
test('destinations are disclosed without starting any peer automatically', () => {
  let created = 0;
  const { elements } = fixture(
    class {
      constructor() {
        created++;
      }
    },
  );
  assert.equal(created, 0);
  assert.equal(elements.get('#destinations').children.length, 3);
  assert.match(html, /UDP/);
});
test('candidate and error storms retain bounded metadata and never raw addresses/errors', async () => {
  const { context } = fixture(
    class {
      createDataChannel() {}
      async createOffer() {
        return {};
      }
      async setLocalDescription() {
        for (let i = 0; i < 10000; i++) {
          this.onicecandidate({
            candidate: { type: 'srflx', protocol: 'udp', address: 'private-address-' + i, port: i },
          });
          this.onicecandidateerror({ errorCode: 701, errorText: 'private-secret-error' });
        }
        this.onicecandidate({ candidate: null });
      }
      close() {}
    },
  );
  const result = await vm.runInContext('probe(servers[3])', context);
  assert.equal(result.candidates.length, 64);
  assert.equal(result.errors.length, 64);
  assert.equal(result.candidateCount, 10000);
  assert.equal(result.errorCount, 10000);
  assert.equal(result.mapping.observation, 'inconclusive_capacity');
  assert.ok(!JSON.stringify(result).includes('private-'));
});
