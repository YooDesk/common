import {WaitQueue} from './wait-queue.js';
import {decodeControlV2, encodeControlV2, decodeWsFrameV2} from './media-wire-v2.js';
import {MediaPeerBase} from './media-peer.js';
import {MediaReceiverV2} from './media-receiver-v2.js';
import {mediaProfile} from './media-profile.js';

const wire = {
  version: 2, capability: 'raccess.media-cap.v2',
  channel: /^raccess\.media-(critical|normal)\.v2(?:\.expiry2000)?:([1-9][0-9]{0,9})$/,
  decode: decodeControlV2, encode: encodeControlV2,
  announcement: control => ({...control, message: BigInt(control.message), required: BigInt(control.required)}),
};

export class MediaPeerV2 extends MediaPeerBase {
  constructor(pc, {profile = 'dependency2', ...options} = {}) {
    const selected = mediaProfile(profile);
    if (selected.version !== 2) throw new TypeError('v2 media profile required');
    super(pc, {...options, profile}, selected, wire);
    this.readyWaiters = new WaitQueue();
  }

  rejectWaiters(error) {
    this.readyWaiters.reject(error);
  }

  // Keep live flows and signaling intact. A fresh physical peer starts with a
  // fresh capability; do not repeatedly reopen video on a failed carrier.
  disable() {
    if (this.closed || this.suspended) return;
    this.suspended = true;
    this.rejectWaiters(new Error('media peer suspended'));
  }

  whenAvailable({signal} = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.closed) return Promise.reject(new Error('media peer closed'));
    if (this.suspended) return Promise.reject(new Error('media peer suspended'));
    if (this.available) return Promise.resolve();
    if (this.readyWaiters.size >= 8) return Promise.reject(new RangeError('media ready waiter limit'));
    return this.readyWaiters.wait(signal, {abortMessage: 'media ready aborted'});
  }

  notifyReady() {
    if (this.available) this.readyWaiters.notify();
  }

  attach(ready, listener) {
    if (typeof listener?.onDrop !== 'function') throw new TypeError('v2 receipt listener required');
    return super.attach(ready, listener);
  }

  binding(entry) {
    return {...super.binding(entry), decoded: epoch => entry.receiver.decoded(epoch),
      fence: epoch => entry.receiver.fence(epoch)};
  }

  createReceiver(ready, listener) {
    return new MediaReceiverV2({flow: ready.flow, memory: this.memory, now: this.now, waitMs: this.waitMs,
      onRequiredProgress: (epoch) => listener.onRequiredProgress?.(epoch),
      onDrop: (receipt) => {
        // Must enqueue on the same authenticated reliable stream synchronously.
        const result = listener.onDrop(receipt);
        if (result && typeof result.then === 'function') throw new TypeError('v2 asynchronous receipt callback');
      },
      onGap: (gap) => listener.onGap(gap), onMessage: (frame) => {
        const decoded = decodeWsFrameV2(frame.bytes);
        if (decoded.epoch !== frame.epoch || decoded.flags !== frame.flags ||
            decoded.message !== frame.message || decoded.required !== frame.required) throw new TypeError('media envelope scope');
        listener.onMessage({...frame, bytes: decoded.data});
      }});
  }
}
