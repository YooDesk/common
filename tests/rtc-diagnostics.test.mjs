import { productID as defaultProductID } from './product-id.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { connectRTC } from '../packages/transport/rtc.js';

const context = { sessionID: 'test', capability: 'desk', targetID: 'test', generation: '1',
  origin: 'https://example.com', pathPrefix: `/${defaultProductID}/webclient/test/` };

test('closing a carrier during binding rejects even when its owner never settles', async (testContext) => {
  const original = globalThis.RTCPeerConnection;
  const channel = Object.assign(new EventTarget(), { close() {} });
  globalThis.RTCPeerConnection = class extends EventTarget {
    createDataChannel() { return channel; }
    createOffer() { return new Promise(() => {}); }
    close() {}
  };
  testContext.after(() => { globalThis.RTCPeerConnection = original; });
  const pending = connectRTC({ configuration: {}, context, enableMedia: false,
    signaling: { onClose: () => () => {}, onCandidate: () => () => {} },
    acceptCarrier() {
      channel.dispatchEvent(new Event('close'));
      return new Promise(() => {});
    },
  });
  channel.dispatchEvent(new Event('open'));
  await assert.rejects(pending, /closed during binding/);
});

test('distinguishes stalled signaling from unanswered ICE checks without retaining addresses', async () => {
  const original = globalThis.RTCPeerConnection;
  class Peer extends EventTarget {
    connectionState = 'new';
    createDataChannel() { return Object.assign(new EventTarget(), { close() {} }); }
    async createOffer() { return { type: 'offer', sdp: 'must-not-appear' }; }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    async addIceCandidate() {}
    async getStats() {
      return new Map([
        ['local', { candidateType: 'srflx', address: 'must-not-appear' }],
        ['remote', { candidateType: 'srflx', address: 'must-not-appear' }],
        ['pair', { type: 'candidate-pair', localCandidateId: 'local', remoteCandidateId: 'remote',
          state: 'in-progress', requestsSent: 7, responsesReceived: 0, requestsReceived: 0 }],
      ]);
    }
    close() { this.connectionState = 'closed'; }
  }
  globalThis.RTCPeerConnection = Peer;
  try {
    for (const stalled of [true, false]) {
      const reports = [];
      await assert.rejects(connectRTC({ configuration: {}, context, timeoutMs: 40,
        onDiagnostic: report => reports.push(report),
        signaling: { onClose: () => () => {}, onCandidate: () => () => {}, sendCandidate() {},
          exchangeOffer: () => stalled ? new Promise(() => {}) : Promise.resolve({ type: 'answer', sdp: 'must-not-appear' }) },
      }), /deadline/);
      await new Promise(resolve => setImmediate(resolve));
      const last = reports.at(-1);
      assert.equal(last.phase, stalled ? 'answer-wait' : 'checking');
      assert.equal(last.pairs[0].requests, 7);
      assert.equal(last.pairs[0].responses, 0);
      assert.equal(JSON.stringify(reports).includes('must-not-appear'), false);
    }
  } finally { globalThis.RTCPeerConnection = original; }
});
