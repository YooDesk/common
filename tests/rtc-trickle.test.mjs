import { productID as defaultProductID } from './product-id.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectRTC } from '../packages/transport/rtc.js';

test('RTC sends the offer and trickles a candidate before gathering or the answer completes', async (t) => {
  const original = globalThis.RTCPeerConnection;
  let pc;
  class Peer extends EventTarget {
    iceGatheringState = 'gathering';
    connectionState = 'new';
    constructor() {
      super();
      pc = this;
    }
    createDataChannel() {
      return Object.assign(new EventTarget(), { close() {} });
    }
    async createOffer() {
      return { type: 'offer', sdp: 'initial SDP' };
    }
    async setLocalDescription() {
      const event = new Event('icecandidate');
      event.candidate = { toJSON: () => ({ candidate: 'candidate:early' }) };
      this.dispatchEvent(event);
    }
    close() {
      this.connectionState = 'closed';
    }
  }
  globalThis.RTCPeerConnection = Peer;
  t.after(() => {
    globalThis.RTCPeerConnection = original;
  });
  const events = [];
  const stop = new AbortController();
  const stopped = new Error('test finished');
  let offered;
  const sent = new Promise((resolve) => {
    offered = resolve;
  });
  const pending = connectRTC({
    context: {
      origin: 'https://device.example',
      pathPrefix: `/${defaultProductID}/webclient/`,
      sessionID: 'id',
      generation: '1',
      capability: 'ssh',
      targetID: 'ssh',
    },
    configuration: {},
    signal: stop.signal,
    signaling: {
      onClose: () => () => {},
      onCandidate: () => () => {},
      exchangeOffer(offer) {
        events.push(offer.sdp);
        offered();
        return new Promise(() => {});
      },
      sendCandidate(value) {
        events.push(value.candidate);
      },
    },
  });
  await sent;
  assert.deepEqual(events, ['initial SDP', 'candidate:early']);
  assert.equal(pc.iceGatheringState, 'gathering');
  stop.abort(stopped);
  await assert.rejects(pending, (error) => error === stopped);
  assert.equal(pc.connectionState, 'closed');
});
