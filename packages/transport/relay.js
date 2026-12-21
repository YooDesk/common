import { watchDeadline } from './wait-queue.js';
import { YamuxConnection, CARRIER_LIMITS } from './yamux.js';
import { bindMux } from './channel.js';
import { RemoteHTTP, validateContext } from './http.js';
import { RemoteSocket } from './socket.js';
import { relaySubprotocols } from './protocols.js';
import { DrainPoller, jitterDelay } from './drain-poller.js';

// 原生 WebSocket 没有 bufferedamountlow 事件。仅在缓冲超过水位时采样
// bufferedAmount，确认真实排空后恢复 yamux；不重发帧、不更换业务请求路径。
export async function connectRelay({
  url,
  deviceBind,
  context,
  grant,
  getGrant,
  acceptCarrier,
  resuming = false,
  timeoutMs = 15000,
  signal,
}) {
  validateContext(context);
  const base = new URL(context.origin);
  base.protocol = 'wss:';
  const address = new URL(url, base);
  if (
    address.protocol !== 'wss:' ||
    address.origin.replace('wss:', 'https:') !== new URL(context.origin).origin ||
    address.username ||
    address.password ||
    address.search
  )
    throw new TypeError('trusted relay WSS origin required');
  signal?.throwIfAborted();
  let ws;
  let attemptTimer;
  let attempts = 0;
  let mux;
  const selectedPair = async () => ({ local: 'websocket', remote: 'websocket' });
  let drainPoller;
  let completed = false;
  return new Promise((resolve, reject) => {
    const finish = () => {
      completed = true;
      stopDeadline();
    };
    const fail = (error) => {
      if (completed) return;
      finish();
      clearTimeout(attemptTimer);
      drainPoller?.reset();
      mux?._close();
      ws?.close();
      reject(error);
    };
    const stopDeadline = watchDeadline(signal, timeoutMs, 'relay binding deadline exceeded', undefined, fail);
    const dial = () => {
      let current;
      try {
        current = new WebSocket(address.href, relaySubprotocols(context.generation));
      } catch (error) {
        fail(error);
        return;
      }
      ws = current;
      current.binaryType = 'arraybuffer';
      attempts++;
      // A stalled TCP handshake has sent no authentication or business data.
      // Retire only CONNECTING attempts; the original total deadline still applies.
      if (attempts < (resuming ? 9 : 3))
        attemptTimer = setTimeout(() => {
          if (completed || ws !== current || current.readyState !== WebSocket.CONNECTING) return;
          ws = undefined;
          current.close();
          dial();
        }, jitterDelay(resuming ? Math.min(2000, 250 * 2 ** (attempts - 1)) : 5000));
      current.addEventListener('error', () => {
        if (ws === current) fail(new Error('relay connection failed'));
      });
      current.addEventListener('close', () => {
        if (ws !== current) return;
        clearTimeout(attemptTimer);
        mux?._close();
        if (!completed) fail(new Error('relay connection closed'));
      });
      current.addEventListener('open', () => {
        if (completed || ws !== current) return current.close();
        clearTimeout(attemptTimer);
        void bind(current).catch(fail);
      }, { once: true });
    };
    async function bind(socket) {
      if (getGrant) {
        grant = await getGrant();
        if (completed || ws !== socket || socket.readyState !== WebSocket.OPEN) return;
        deviceBind = { ...deviceBind, token: grant };
      }
      socket.send(JSON.stringify(deviceBind));
      if (acceptCarrier) {
        await Promise.resolve();
        if (completed) return;
        await acceptCarrier(socket, selectedPair);
        if (completed) return;
        finish();
        resolve({ selectedPair, close: () => socket.close(1000, 'done') });
        return;
      }
      const sample = () => {
        if (socket.readyState !== WebSocket.OPEN) return;
        if (socket.bufferedAmount > 32768) { drainPoller.wait(); return; }
        drainPoller.reset();
        mux.resumeWrites();
      };
      drainPoller = new DrainPoller(sample);
      mux = new YamuxConnection(
        (frame) => {
          if (socket.readyState !== WebSocket.OPEN) return false;
          socket.send(frame);
          return true;
        },
        {
          ...CARRIER_LIMITS,
          canSendFrame(size, tag) {
            if (socket.readyState !== WebSocket.OPEN) return false;
            const limit = 65536 + (size === 12 || tag !== 0 ? 16384 : 0);
            if (socket.bufferedAmount + size <= limit) return true;
            drainPoller.wait();
            return false;
          },
        },
      );
      mux.onClose = () => {
        drainPoller.reset();
        socket.close();
      };
      socket.addEventListener('message', (event) => {
        if (!(event.data instanceof ArrayBuffer)) {
          fail(new TypeError('binary relay required'));
          return;
        }
        mux.feed(new Uint8Array(event.data));
      });
      const leaseVersion = await bindMux(mux, grant);
      if (completed) return mux._close();
      const http = new RemoteHTTP(mux, context);
      finish();
      resolve({
        mux, http, leaseVersion, selectedPair,
        openSocket(url, protocols) {
          return new RemoteSocket(this.http, url, protocols);
        },
        close() {
          drainPoller.reset();
          mux._close();
          socket.close(1000, 'done');
        },
      });
    }
    dial();
  });
}
