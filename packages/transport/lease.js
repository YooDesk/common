import { waitOrAbort } from './drain-poller.js';
import { renewSession, LeaseRenewalTimeout } from './session.js';

const owners = new WeakSet();
const maxInterval = 5 * 60 * 1000;
const expiryMargin = 5000;

export function createLeaseGate() {
  let ready = Promise.resolve();
  let denied;
  return {
    bind(action) {
      const result = ready.then(() => {
        if (denied) throw denied;
        return action();
      });
      ready = result.then(() => {}, () => {});
      return result;
    },
    renew(action) {
      const renewal = ready.then(action);
      ready = renewal.catch(error => { denied = error; });
      return renewal;
    },
  };
}

// 请求开始时间是周期锚点，响应延迟不能把下一次尝试推过节点流许可窗口。
// wall/mono仅在维护开始时映射一次，后续本机壁钟回拨不延长旧租约。
export function renewalDelay({
  expiresAt,
  anchorWall,
  anchorMono,
  attemptMono,
  nowMono,
  intervalMs = maxInterval,
}) {
  const expiry = Date.parse(expiresAt);
  if (
    !Number.isFinite(expiry) ||
    ![anchorWall, anchorMono, attemptMono, nowMono].every(Number.isFinite) ||
    !Number.isFinite(intervalMs) ||
    intervalMs < 1000 ||
    intervalMs > maxInterval
  )
    throw new RangeError('invalid bounded lease schedule');
  const deadline = anchorMono + expiry - anchorWall - expiryMargin;
  return Math.max(0, Math.min(attemptMono + intervalMs, deadline) - nowMono);
}

// 在业务连接ready后启动；一个控制实例只允许一个维护任务。
// onUpdate同步交付新DTO；普通取消/失败拒绝并关闭原控制实例。
// handoffSignal等待在途续租确认后返回最新DTO并保留控制实例；不延长授权。
// 只有明确续租超时可在原授权内按同requestID重试一次，不重放业务。
// 鉴权/协议拒绝及超出原有效期继续失败关闭，调用者须观察维护任务终止。
export async function maintainSessionLease({
  origin,
  productID,
  session,
  csrfToken,
  control,
  signal,
  handoffSignal,
  onUpdate,
  leaseGate,
  intervalMs = maxInterval,
  timeoutMs = 10000,
  fetchImpl = globalThis.fetch,
}) {
  if (
    typeof control?.waitForLease !== 'function' ||
    typeof control.onClose !== 'function' ||
    typeof control.close !== 'function' ||
    typeof fetchImpl !== 'function' ||
    (onUpdate !== undefined && typeof onUpdate !== 'function') ||
    (typeof csrfToken !== 'string' && typeof csrfToken !== 'function') ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > 10000
  )
    throw new TypeError('explicit lease owner and bounded renewal required');
  const anchorWall = Date.now();
  const anchorMono = performance.now();
  let attemptMono = anchorMono;
  let current = Object.freeze({ ...session });
  const nextDelay = nowMono => renewalDelay({
    expiresAt: current.lease_expires_at,
    anchorWall,
    anchorMono,
    attemptMono,
    nowMono,
    intervalMs,
  });
  nextDelay(anchorMono);
  if (owners.has(control)) throw new Error('signaling lease already maintained');
  owners.add(control);
  const lifetime = new AbortController();
  const stop = () => lifetime.abort(signal.reason);
  let handedOff = false;
  let unsubscribe = () => {};
  try {
    const wake = handoffSignal ? AbortSignal.any([lifetime.signal, handoffSignal]) : lifetime.signal;
    if (signal?.aborted) stop();
    signal?.addEventListener('abort', stop, { once: true });
    unsubscribe = control.onClose((error) => lifetime.abort(error ?? new Error('signaling closed')));
    if (typeof unsubscribe !== 'function') throw new TypeError('lease close subscription required');
    while (!wake.aborted) {
      await waitOrAbort(nextDelay(performance.now()), wake);
      if (wake.aborted) break;
      attemptMono = performance.now();
      const renewal = {
        origin,
        productID,
        session: current,
        csrfToken: typeof csrfToken === 'function' ? csrfToken() : csrfToken,
        requestID: crypto.randomUUID(),
        control,
        signal: lifetime.signal,
        timeoutMs,
        fetchImpl,
      };
      const renew = async () => {
        lifetime.signal.throwIfAborted();
        try {
          current = await renewSession(renewal);
        } catch (error) {
          const remaining = anchorMono + Date.parse(current.lease_expires_at) - anchorWall - performance.now() - expiryMargin;
          if (!(error instanceof LeaseRenewalTimeout) || lifetime.signal.aborted || remaining < 1000)
            throw error;
          current = await renewSession({ ...renewal, timeoutMs: Math.min(timeoutMs, remaining) });
        }
        onUpdate?.(current);
      };
      if (leaseGate) await leaseGate.renew(renew);
      else await renew();
    }
    lifetime.signal.throwIfAborted();
    handedOff = true;
    return current;
  } finally {
    lifetime.abort(new Error('lease maintenance stopped'));
    signal?.removeEventListener('abort', stop);
    if (typeof unsubscribe === 'function') unsubscribe();
    owners.delete(control);
    if (!handedOff) control.close();
  }
}
