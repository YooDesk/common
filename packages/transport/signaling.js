import { WaitQueue, watchDeadline } from './wait-queue.js';
import {
  encodeControl,
  decodeControl,
  checkControlDirection,
  checkControlBinding,
  StaleControlError,
} from './control.js';

const validDeadline = (timeoutMs) => Number.isFinite(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60000;
const boundedWait = (waiters, timeoutMs) => validDeadline(timeoutMs) && waiters.size < 8;
const iceFields = [
  'revision', 'policy_revision', 'expires_at', 'ice_transport_policy', 'allow_wss', 'ice_servers',
  'urls', 'username', 'credential', 'credential_expires_at',
];

// socket 必须由已认证的接入流程建立；SDK 不拼接账号凭据到 URL。
export class SignalControl {
  #socket;
  #binding;
  #pending = new Map();
  #listeners = new Set();
  #candidates = [];
  #candidateCount = 0;
  #closed;
  #receive;
  #disconnect;
  #lease;
  #closeListeners = new Set();
  #leaseWaiters = new WaitQueue();
  #ice;
  #iceIdentity;
  #iceWaiters = new WaitQueue();
  #carrierLanes;
  #laneFeatures;
  #laneWaiters = new WaitQueue();

  constructor(socket, { connectionGeneration, sessionID, negotiationGeneration, carrierLanes = false }) {
    if (socket?.protocol !== (carrierLanes ? 'raccess.signal.carrier-lanes.v1' : 'raccess.signal.v2') || socket.readyState !== 1)
      throw new TypeError('open v2 signaling WebSocket required');
    if (
      !/^[1-9][0-9]{0,19}$/.test(connectionGeneration) ||
      !/^[1-9][0-9]{0,19}$/.test(negotiationGeneration) ||
      typeof sessionID !== 'string' ||
      !sessionID ||
      [...sessionID].length > 128
    )
      throw new TypeError('explicit signaling identity and generations required');
    this.#socket = socket;
    this.#carrierLanes = carrierLanes;
    this.#binding = { connectionGeneration, sessionID, negotiationGeneration };
    this.#receive = (event) => {
      try {
        this.#message(event.data);
      } catch (error) {
        // 浏览器 close() 仅允许 1000 或 3000..4999；协议/策略错误使用应用关闭码。
        this.#stop(error, error instanceof StaleControlError ? 4008 : 4002);
      }
    };
    this.#disconnect = () => this.#stop(new Error('signaling connection closed'), 1000);
    socket.addEventListener('message', this.#receive);
    socket.addEventListener('close', this.#disconnect);
    socket.addEventListener('error', this.#disconnect);
  }

  #stop(error, code) {
    if (this.#closed) return;
    this.#closed = error;
    this.#socket.removeEventListener('message', this.#receive);
    this.#socket.removeEventListener('close', this.#disconnect);
    this.#socket.removeEventListener('error', this.#disconnect);
    for (const pending of [...this.#pending.values()]) pending.finish(error);
    this.#leaseWaiters.reject(error);
    this.#iceWaiters.reject(error);
    this.#laneWaiters.reject(error);
    this.#listeners.clear();
    this.#candidates.length = 0;
    this.#ice = undefined;
    this.#iceIdentity = undefined;
    this.#socket.close(code, 'signaling terminated');
    const listeners = [...this.#closeListeners];
    this.#closeListeners.clear();
    for (const listener of listeners) listener(error);
  }

  #message(text) {
    const message = decodeControl(text);
    if (!(this.#carrierLanes && message.type === 'session_accept')) checkControlDirection(message, 'gateway');
    const negotiated = ['answer', 'ice_candidate', 'relay_ready', 'ice_config_update'].includes(
      message.type,
    );
    checkControlBinding(message, {
      ...this.#binding,
      negotiationGeneration: negotiated ? this.#binding.negotiationGeneration : undefined,
    });
    if (this.#carrierLanes && message.type === 'session_accept') {
      if (this.#laneFeatures || !message.payload.features.includes('carrier-lanes.v1'))
        throw new TypeError('carrier capability confirmation invalid');
      this.#laneFeatures = Object.freeze([...message.payload.features]);
      this.#laneWaiters.notify(this.#laneFeatures);
      return;
    }
    if (message.type === 'ice_config_update') {
      const ice = message.payload.ice_config;
      if (Date.parse(ice.expires_at) <= Date.now())
        throw new StaleControlError('expired ICE snapshot');
      const identity = JSON.stringify(ice, iceFields);
      if (this.#ice && this.#iceIdentity !== identity)
        throw new StaleControlError('conflicting ICE snapshot for original negotiation');
      this.#iceIdentity = identity;
      this.#ice = Object.freeze({
        ...ice,
        ice_servers: Object.freeze(
          ice.ice_servers.map((server) =>
            Object.freeze({
              ...server,
              urls: Object.freeze([...server.urls]),
            }),
          ),
        ),
      });
      this.#iceWaiters.notify();
      return;
    }
    if (message.type === 'ice_candidate') {
      if (++this.#candidateCount > 64) throw new RangeError('candidate limit exceeded');
      if (!this.#listeners.size) this.#candidates.push(message.payload.candidate);
      else for (const listener of this.#listeners) listener(message.payload.candidate);
      return;
    }
    if (message.type === 'lease_update') {
      const next = message.payload;
      const expiry = Date.parse(next.lease_expires_at);
      if (!Number.isFinite(expiry) || expiry <= Date.now())
        throw new TypeError('expired lease update');
      if (this.#lease) {
        const old = this.#lease;
        if (
          next.lease_version === old.lease_version &&
          next.grant === old.grant &&
          next.lease_expires_at === old.lease_expires_at
        )
          return;
        if (BigInt(next.lease_version) <= BigInt(old.lease_version) || expiry <= Date.parse(old.lease_expires_at))
          throw new StaleControlError('stale lease update');
      }
      this.#lease = Object.freeze({ ...next });
      this.#leaseWaiters.notify();
      return;
    }
    if (message.type === 'error' || message.type === 'session_close')
      throw new Error('remote signaling terminated');
    if (!['answer', 'relay_ready'].includes(message.type))
      throw new TypeError('unsupported browser signaling message');
    const pending = this.#pending.get(message.request_id);
    if (!pending) return; // 已取消或超时的响应不恢复请求。
    if (pending.expected !== message.type) throw new TypeError('unexpected signaling response');
    pending.finish(undefined, message.payload);
  }

  #request(type, payload, expected, { signal, timeoutMs = 15000 } = {}) {
    if (this.#closed) return Promise.reject(this.#closed);
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('signaling aborted'));
    if (!validDeadline(timeoutMs))
      return Promise.reject(new RangeError('invalid signaling deadline'));
    if (this.#pending.size >= 32) return Promise.reject(new RangeError('signaling request limit'));
    const requestID = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const finish = (error, value) => {
        if (!this.#pending.delete(requestID)) return;
        stop();
        if (error !== undefined) reject(error);
        else resolve(value);
      };
      const stop = watchDeadline(signal, timeoutMs, 'signaling request timed out', 'signaling aborted', finish);
      this.#pending.set(requestID, { expected, finish });
      try {
        this.#send(type, requestID, payload);
      } catch (error) {
        finish(error);
      }
    });
  }

  async exchangeOffer(description, options) {
    if (description?.type !== 'offer') throw new TypeError('offer required');
    const answer = await this.#request(
      'offer',
      {
        sdp: description.sdp,
        negotiation_generation: this.#binding.negotiationGeneration,
      },
      'answer',
      options,
    );
    return { type: 'answer', sdp: answer.sdp };
  }

  sendCandidate(candidate) {
    if (this.#closed) throw this.#closed;
    this.#send('ice_candidate', crypto.randomUUID(), {
      candidate,
      negotiation_generation: this.#binding.negotiationGeneration,
    });
  }

  #send(type, requestID, payload) {
    const text = encodeControl({
      v: 2,
      type,
      request_id: requestID,
      connection_generation: this.#binding.connectionGeneration,
      session_id: this.#binding.sessionID,
      payload,
    });
    if (this.#socket.bufferedAmount + new TextEncoder().encode(text).length > 128 * 1024)
      throw new RangeError('signaling output limit');
    this.#socket.send(text);
  }

  async requestRelay(options) {
    return this.#relayRequest({}, options);
  }

  #relayRequest(payload, options) {
    return this.#request('relay_request', {
      negotiation_generation: this.#binding.negotiationGeneration,
      ...payload,
    }, 'relay_ready', options);
  }

  async requestCarrierICE(path, options) {
    if (!['stun', 'turn', 'mixed'].includes(path)) throw new TypeError('invalid candidate path');
    this.#candidates.length = 0;
    this.#candidateCount = 0;
    const reply = await this.#relayRequest({ candidate_path: path }, options);
    if (reply.candidate_path !== path || typeof reply.available !== 'boolean')
      throw new TypeError('invalid candidate response');
    if (!reply.available) return null;
    if (!reply.ice_config || Date.parse(reply.ice_config.expires_at) <= Date.now())
      throw new StaleControlError('expired or missing candidate ICE snapshot');
    return reply.ice_config;
  }

  rtcSignaling(exchangeOffer = (offer, options) => this.exchangeOffer(offer, options)) {
    return {
      onClose: (listener) => this.onClose(listener),
      onCandidate: (listener) => this.onCandidate(listener),
      sendCandidate: (candidate) => this.sendCandidate(candidate),
      exchangeOffer,
    };
  }

  onCandidate(listener) {
    if (this.#closed) throw this.#closed;
    if (typeof listener !== 'function' || this.#listeners.size >= 8)
      throw new TypeError('bounded candidate listener required');
    this.#listeners.add(listener);
    for (const candidate of this.#candidates.splice(0)) listener(candidate);
    return () => this.#listeners.delete(listener);
  }

  onClose(listener) {
    if (typeof listener !== 'function' || this.#closeListeners.size >= 8)
      throw new TypeError('bounded signaling close listener required');
    if (this.#closed) {
      listener(this.#closed);
      return () => {};
    }
    this.#closeListeners.add(listener);
    return () => this.#closeListeners.delete(listener);
  }

  close() {
    this.#stop(new Error('signaling closed by caller'), 1000);
  }

  get lease() {
    return this.#lease;
  }

  waitForLaneFeatures({signal, timeoutMs = 10000} = {}) {
    if (this.#closed) return Promise.reject(this.#closed);
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (!this.#carrierLanes || !boundedWait(this.#laneWaiters, timeoutMs))
      return Promise.reject(new TypeError('bounded carrier capability wait required'));
    if (this.#laneFeatures) return Promise.resolve(this.#laneFeatures);
    return this.#laneWaiters.wait(signal, {
      timeoutMs, timeoutMessage: 'carrier capability deadline exceeded', abortMessage: 'carrier capability wait aborted',
    });
  }

  // 只返回当前已认证信令代次的浏览器快照；等待不复用上一代凭据。
  waitForICE(session, { signal, timeoutMs = 10000 } = {}) {
    if (this.#closed) return Promise.reject(this.#closed);
    if (signal?.aborted) return Promise.reject(signal.reason);
    const leaseExpiry = Date.parse(session?.lease_expires_at);
    if (
      session?.session_id !== this.#binding.sessionID ||
      session?.connection_generation !== this.#binding.connectionGeneration ||
      session?.negotiation_generation !== this.#binding.negotiationGeneration ||
      typeof session?.policy_revision !== 'string' ||
      !session.policy_revision ||
      !Number.isFinite(leaseExpiry) ||
      leaseExpiry <= Date.now() ||
      !boundedWait(this.#iceWaiters, timeoutMs)
    )
      return Promise.reject(new TypeError('bounded original session ICE wait required'));
    const policyRevision = session.policy_revision;
    return this.#iceWaiters.wait(signal, {
      timeoutMs, timeoutMessage: 'authorized ICE snapshot timed out',
      snapshot: () => {
        const ice = this.#ice;
        if (!ice) return;
        const now = Date.now();
        if (
          ice.policy_revision !== policyRevision ||
          Date.parse(ice.expires_at) <= now ||
          Date.parse(ice.expires_at) > leaseExpiry ||
          ice.ice_servers.some(
            (server) =>
              server.username &&
              (!Number.isFinite(Date.parse(server.credential_expires_at)) ||
                Date.parse(server.credential_expires_at) <= now),
          )
        ) throw new StaleControlError('ICE snapshot differs from original session authority');
        return ice;
      },
    });
  }

  waitForLease(lease, { signal, timeoutMs = 10000 } = {}) {
    if (this.#closed) return Promise.reject(this.#closed);
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (
      !lease ||
      typeof lease.grant !== 'string' ||
      !lease.grant ||
      typeof lease.lease_version !== 'string' ||
      !/^[1-9][0-9]{0,18}$/.test(lease.lease_version) ||
      !Number.isFinite(Date.parse(lease.lease_expires_at)) ||
      !boundedWait(this.#leaseWaiters, timeoutMs)
    )
      return Promise.reject(new TypeError('bounded applied lease wait required'));
    const { grant, lease_version: version, lease_expires_at: expiry } = lease;
    return this.#leaseWaiters.wait(signal, {
      timeoutMs, timeoutMessage: 'applied lease timed out',
      snapshot: () => {
        const current = this.#lease;
        if (!current || BigInt(current.lease_version) < BigInt(version)) return;
        if (current.grant !== grant || current.lease_version !== version ||
            Date.parse(current.lease_expires_at) !== Date.parse(expiry))
          throw new StaleControlError('applied lease differs from renewal response');
        return current;
      },
    });
  }
}
