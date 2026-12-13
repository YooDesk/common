import {watchDeadline} from './wait-queue.js';
import {CARRIER_LANES_PROTOCOL, encodeLaneBinding, decodeLaneBinding, checkLaneBinding, checkLaneChannel} from './carrier-lanes.js';

// Subscribe before negotiation: bound can arrive before the business channel opens.
export function bindLaneChannel(channel, {role, generation}, {signal, timeoutMs = 5000, beforeBind} = {}) {
  const binding = {protocol:CARRIER_LANES_PROTOCOL, kind:'bind', role, generation};
  const text = encodeLaneBinding(binding);
  checkLaneChannel(binding, channel);
  return new Promise((resolve, reject) => {
    let finished = false, started = false, sent = false;
    const finish = error => {
      if (finished) return;
      finished = true;
      stopDeadline();
      for (const [name, listener] of events) channel.removeEventListener(name, listener);
      if (error !== undefined) reject(error); else resolve();
    };
    const send = () => {
      if (finished) return;
      sent = true;
      try { channel.send(text); } catch (error) { finish(error); }
    };
    const open = () => {
      if (finished || started) return;
      started = true;
      if (beforeBind) Promise.resolve().then(beforeBind).then(send, finish);
      else send();
    };
    const message = event => {
      try {
        if (!sent) throw new Error('carrier bound before bind');
        checkLaneBinding(decodeLaneBinding(event.data), {kind:'bound', role, generation});
        finish();
      } catch (error) { finish(error); }
    };
    const closed = () => finish(new Error('carrier bootstrap closed'));
    const events = [['open',open],['message',message],['close',closed],['error',closed]];
    const stopDeadline = watchDeadline(signal, timeoutMs, 'carrier binding deadline exceeded', 'carrier bootstrap aborted', finish);
    for (const [name, listener] of events) channel.addEventListener(name, listener);
    if (signal?.aborted) finish(signal.reason ?? new Error('carrier bootstrap aborted'));
    else if (channel.readyState === 'open') open();
    else if (channel.readyState !== 'connecting') closed();
  });
}
