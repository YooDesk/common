import {FrameAssembler, MAX_MESSAGES} from './media-receiver.js';
import {decodeFragmentV2, validateDescriptionV2} from './media-wire-v2.js';
// Allow the reliable transport's 200/400/800ms recovery sequence before
// replacing a required reference chain. Disposable frames retain their TTL.
export const REQUIRED_RECOVERY_MS = 1600;

export class MediaReceiverV2 extends FrameAssembler {
  constructor({onDrop, onRequiredProgress, ...options}) {
    super(options);
    if (typeof onDrop !== 'function') throw new TypeError('media receiver binding');
    if (onRequiredProgress !== undefined && typeof onRequiredProgress !== 'function') throw new TypeError('media progress callback');
    Object.assign(this, {onDrop, onRequiredProgress});
    this.resetDependencies();
    this.draining = false;
    this.progressing = false;
  }

  decodeFragment = decodeFragmentV2;
  validateDescription = validateDescriptionV2;
  dependency(packet) { return packet.required; }

  resetDependencies() {
    this.required = 0n;
    this.decodedEpoch = 0;
  }

  reportProgress(epoch) {
    if (!this.onRequiredProgress) return;
    this.progressing = true;
    try { this.onRequiredProgress(epoch); }
    finally { this.progressing = false; }
  }

  fence(beforeEpoch) {
    if (!Number.isInteger(beforeEpoch) || beforeEpoch <= this.epoch || beforeEpoch < this.minimumEpoch || beforeEpoch > 0xffffffff)
      throw new TypeError('media reset fence epoch');
    this.minimumEpoch = beforeEpoch;
    this.clear(); this.paused = true; this.notified = true;
    this.pendingGap = false; this.missingSince = null;
  }

  decoded(epoch) {
    if (epoch !== this.epoch || !this.required || this.paused || this.closed) return false;
    this.decodedEpoch = epoch;
    return true;
  }

  accept(packet, critical, metadataOnly = false) {
    if (this.closed) return;
    if (this.draining || this.receipting || this.progressing) throw new TypeError('v2 receiver reentry');
    super.accept(packet, critical, metadataOnly);
  }

  // Requires an authenticated, source-order-validated v2 flow.
  dropThrough(end) {
    const count = end - this.next;
    if (count < 0n || count > BigInt(MAX_MESSAGES)) { this.gap('skip-budget'); return false; }
    for (const [id, frame] of this.frames) {
      if (id >= this.next && id < end && (frame.flags !== 0 || frame.required !== this.required))
        throw new TypeError('v2 dependency contradiction');
    }
    while (this.next < end) {
      const messages = [];
      while (this.next < end && messages.length < 16) {
        const id = this.next++, frame = this.frames.get(id);
        if (frame) { this.frames.delete(id); this.memory.release(frame.charged); }
        messages.push(id.toString());
      }
      this.receipting = true;
      try { this.onDrop({type: 'media_drop', v: 2, media_epoch: this.epoch, messages}); }
      finally { this.receipting = false; }
      if (this.closed || this.paused) return false;
    }
    return true;
  }

  nextFrame() {
    let frame = super.nextFrame();
    if (!frame && this.required) {
      let earliest;
      for (const [id, candidate] of this.frames) {
        if (id < this.next || !candidate.complete || candidate.required !== this.required) continue;
        if (earliest === undefined || id < earliest) { earliest = id; frame = candidate; }
      }
      if (frame && !this.dropThrough(earliest)) return null;
    }
    if (!frame || (frame.flags !== 3 && frame.required !== this.required)) return null;
    if (frame.flags & 1) this.required = this.next;
    return frame;
  }

  drain(time) {
    if (this.draining || this.progressing) return;
    this.draining = true;
    try { super.drain(time); }
    finally { this.draining = false; }
  }

  tick() {
    if (!this.draining && !this.receipting && !this.progressing) super.tick();
  }

  recoveryMs = REQUIRED_RECOVERY_MS;
  checkStall(frame, time, elapsed, wait) {
    if (frame?.flags === 0 && frame.required === this.required && elapsed >= wait) {
      try { if (this.dropThrough(this.next + 1n)) this.drain(time); }
      catch (error) { this.close(); throw error; }
      return;
    }
    // Required frames use reliable SCTP: actual decode readiness does not prove
    // that a later retransmission can finish inside the disposable-frame TTL.
    // Preserve transport recovery headroom for every required dependency.
    if (elapsed >= Math.max(wait, this.recoveryMs)) this.gap('stalled');
  }
}
