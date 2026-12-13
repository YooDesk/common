// 只续租原会话；调用者保留原session和requestID，响应丢失时可精确重试。
export class LeaseRenewalTimeout extends Error {
  constructor() {
    super('session renewal timed out');
    this.name = 'LeaseRenewalTimeout';
  }
}

const fixedScope = [
  'session_id',
  'device_id',
  'capability',
  'target_id',
  'connection_generation',
  'policy_revision',
  'signal_url',
  'relay_url',
  'device_origin',
  'frontend_mode',
];

const generation = (value) => typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value);
const leaseVersion = (value) => typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value);

function checkedSession(value, original, requestID, renewal) {
  const next = value.data;
  if (
    value.v !== 2 ||
    value.request_id !== requestID ||
    !next ||
    fixedScope.some((key) => typeof original[key] !== 'string' || next[key] !== original[key]) ||
    !leaseVersion(next.lease_version) ||
    typeof next.grant !== 'string' ||
    !next.grant ||
    !Number.isFinite(Date.parse(next.lease_expires_at)) ||
    Date.parse(next.lease_expires_at) <= Date.now() ||
    (renewal
      ? typeof original.negotiation_generation !== 'string' ||
        next.negotiation_generation !== original.negotiation_generation ||
        BigInt(next.lease_version) !== BigInt(original.lease_version) + 1n ||
        Date.parse(next.lease_expires_at) <= Date.parse(original.lease_expires_at)
      : !generation(next.negotiation_generation) ||
        BigInt(next.negotiation_generation) <= BigInt(original.negotiation_generation) ||
        BigInt(next.lease_version) <= BigInt(original.lease_version))
  )
    throw new TypeError(
      renewal
        ? 'renewal response changed original session scope'
        : 'negotiation response changed original session scope or generation',
    );
  return next;
}

export async function postSession(action, options, negotiation) {
  const release = action === 'release';
  const renewal = action === 'renew';
  const {
    origin,
    productID,
    session,
    csrfToken,
    requestID,
    signal,
    timeoutMs = release ? 5000 : 15000,
    fetchImpl = globalThis.fetch,
  } = options;
  const control = renewal ? options.control : undefined;
  const base = new URL(origin);
  const original = { ...session };
  if (
    base.protocol !== 'https:' ||
    base.href !== base.origin + '/' ||
    (globalThis.location && base.origin !== globalThis.location.origin) ||
    (release && typeof productID !== 'string') ||
    !/^[a-z][a-z0-9-]{0,31}$/.test(productID) ||
    typeof original.session_id !== 'string' ||
    !/^[A-Za-z0-9_-]{16,128}$/.test(original.session_id) ||
    (!renewal && !generation(original.negotiation_generation)) ||
    (!release && !leaseVersion(original.lease_version)) ||
    (renewal &&
      (!Number.isFinite(Date.parse(original.lease_expires_at)) ||
        typeof control?.waitForLease !== 'function')) ||
    (!renewal &&
      !release &&
      (action !== 'negotiate' ||
        !['stun', 'turn', 'websocket', 'resume'].includes(negotiation?.path))) ||
    typeof csrfToken !== 'string' ||
    !/^[A-Za-z0-9_-]{16,128}$/.test(csrfToken) ||
    typeof requestID !== 'string' ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(requestID) ||
    typeof fetchImpl !== 'function' ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > (release ? 5000 : 60000)
  )
    throw new TypeError(
      release
        ? 'explicit original generation cleanup required'
        : `explicit original session and ${renewal ? 'renewal' : 'negotiation'} identity required`,
    );
  const body = renewal
    ? { expected_lease_version: original.lease_version }
    : { expected_negotiation_generation: original.negotiation_generation };
  if (action === 'negotiate') body.path = negotiation.path;
  const abort = new AbortController();
  const stop = () => abort.abort(signal.reason);
  if (signal?.aborted) stop();
  signal?.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(
    () =>
      abort.abort(
        renewal
          ? new LeaseRenewalTimeout()
          : new Error(`session ${release ? 'release' : 'negotiation'} timed out`),
      ),
    timeoutMs,
  );
  try {
    if (abort.signal.aborted) throw abort.signal.reason;
    const response = await fetchImpl(
      `${base.origin}/${productID}/api/v2/sessions/${original.session_id}/${action}/`,
      {
        method: 'POST',
        credentials: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
          'X-Request-ID': requestID,
          ...(negotiation?.feature ? { 'X-Raccess-Transport-Features': negotiation.feature } : {}),
        },
        body: JSON.stringify(body),
        signal: abort.signal,
      },
    );
    if (release) {
      if (response.status !== 204)
        throw new Error(`session generation release rejected (${response.status})`);
      return;
    }
    if (!response.ok) {
      if (renewal) throw new Error(`session renewal rejected (${response.status})`);
      return await negotiation.reject(response);
    }
    const next = checkedSession(await response.json(), original, requestID, renewal);
    if (renewal) await control.waitForLease(next, { signal: abort.signal, timeoutMs });
    return Object.freeze({ ...next });
  } catch (error) {
    if (renewal && abort.signal.reason instanceof LeaseRenewalTimeout) throw abort.signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

export function renewSession(options) {
  return postSession('renew', options);
}
