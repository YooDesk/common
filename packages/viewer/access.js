let isolatedRenewal = Promise.resolve();
// 邀请凭据只从片段读取到内存并立即清除，不进入 HTTP URL、历史记录或持久存储。
const invitationFragment = new URLSearchParams(location.hash.slice(1));
let invitationCredential = invitationFragment.get('invite') || '';
if (invitationFragment.has('invite')) history.replaceState(history.state, '', location.pathname + location.search);
// 所有 viewer 共用本机访问会话；凭据只在当前登录请求内存在。
export const $ = (id) => document.getElementById(id);
export const product = document.documentElement.dataset.productId;
export const capability = document.documentElement.dataset.capability;
export const base = `/${product}/webclient/${capability}/api/v2/`;
export const viewerQuery = new URLSearchParams(window[`${product}-viewer`]?.query ?? location.search);
export const connectorAccess = viewerQuery.get('gateway') === '1' ||
  /^\/[a-z][a-z0-9-]*\/webclient\/[1-9][0-9]{8}\/(?:rdp|ssh|vnc)\/$/.test(location.pathname);
// 必须先安装传输，再执行访问密码/邀请认证；LAN 完全不加载网关资源。
const transportReady = connectorAccess
  ? attachTransport()
  : Promise.resolve();
transportReady.catch(() => {});
export function viewerTransport() {
  return transportReady.then(() => connectorAccess ? window[`${product}-transport-ready`] : null);
}
async function attachTransport() {
  let owner;
  try {
    if (
      window.parent !== window &&
      window.parent.location.origin === location.origin &&
      window.parent.location.pathname.startsWith(`/${product}/webclient/`)
    ) owner = window.parent[`${product}-transport-ready`];
  } catch (error) {
    if (error.name !== 'SecurityError') throw error;
  }
  if (owner) {
    const transport = await owner;
    if (transport.productID !== product || transport.origin !== location.origin)
      throw new Error('viewer transport identity changed');
    transport.attach(window);
    return transport.state;
  }
  const module = await import(/* @vite-ignore */ `/${product}/transport/viewer.js`);
  return module.attachViewer(product);
}
const accessBase = connectorAccess
  ? `/${product}/webclient/${capability}/connector-access/v2/`
  : `/${product}/webclient/access/v2/`;
let csrf = '';
let accessInstance = '',
  accessEpoch = 0;
function accessDeadline(signal) {
  const timeout = AbortSignal.timeout(15000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
export async function request(url, options = {}) {
  if (!accessInstance || !options.method || options.method === 'GET' || url === `${accessBase}login/`) {
    return sendRequest(url, options);
  }
  const expectedInstance = accessInstance, epoch = accessEpoch;
  const renewing = url === `${accessBase}session/renew/`;
  options = {
    ...options,
    headers: {
      ...options.headers,
      'X-Request-ID': options.headers?.['X-Request-ID'] || crypto.randomUUID(),
      'X-Access-Instance': expectedInstance,
    },
  };
  async function write() {
    for (let attempt = 0; ; attempt++) {
      // 前置读取也必须响应取消，且不能无限挂起。
      const info = await sendRequest(`${accessBase}session/`, { signal: accessDeadline(options.signal) });
      if (epoch !== accessEpoch || accessInstance !== expectedInstance || info.accessInstance !== expectedInstance)
        throw new DOMException('访问会话已变更，旧操作已取消', 'AbortError');
      csrf = info.csrf_token;
      try {
        const result = await sendRequest(url, options);
        if (renewing && epoch === accessEpoch) csrf = result.csrf_token;
        return result;
      } catch (error) {
        // 仅明确在鉴权阶段拒绝、尚未执行的请求允许重发一次；未知结果绝不重放。
        if (attempt || !error.csrfRejected || options.signal?.aborted) throw error;
      }
    }
  }
  if (!renewing) return write();
  // 只协调续期；远端慢I/O不会阻塞其他标签的写入和关闭。
  options.signal = accessDeadline(options.signal);
  if (self.origin === 'null') {
    const result = isolatedRenewal.then(() => {
      options.signal.throwIfAborted();
      return write();
    });
    isolatedRenewal = result.catch(() => {});
    return result;
  }
  return navigator.locks
    ? navigator.locks.request(`${product}-access-renew`, { signal: options.signal }, write)
    : write();
}
async function sendRequest(url, options = {}) {
  // 取消单个等待请求不关闭其他标签共用的连接，但必须立即结束该请求。
  if (options.signal) {
    const signal = options.signal;
    signal.throwIfAborted();
    await new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, {once: true});
      transportReady.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
  } else await transportReady;
  options.signal?.throwIfAborted();
  const headers = { ...options.headers };
  if (options.method && options.method !== 'GET') {
    headers['X-CSRF-Token'] = csrf;
    headers['X-Request-ID'] ||= crypto.randomUUID();
    if (
      typeof options.body === 'object' &&
      !(options.body instanceof Blob) &&
      !(options.body instanceof ArrayBuffer)
    ) {
      headers['Content-Type'] = 'application/json';
      options = { ...options, body: JSON.stringify(options.body) };
    }
  }
  const response = await fetch(url, { ...options, headers, credentials: 'same-origin' });
  if (response.status === 204) return null;
  const value = await response.json();
  if (!response.ok) {
    if (response.status === 401 && csrf) document.dispatchEvent(new Event('access-expired'));
    const error = new Error(value.error?.message || `HTTP ${response.status}`);
    error.status = response.status;
    error.csrfRejected =
      response.status === 400 &&
      value.error?.code === 'invalid_request' &&
      value.error?.retryable === true &&
      value.error?.details?.stage === 'csrf' &&
      value.error?.details?.field === 'x-csrf-token';
    throw error;
  }
  if (value.data && url.startsWith(accessBase)) {
    Object.defineProperty(value.data, 'accessInstance', {
      value: response.headers?.get('x-access-instance') || '',
    });
  }
  return value.data;
}
export function sessionURL(session) {
  return `${base}sessions/${session.business_session_id}/`;
}
export function answerChallenge(session, id, kind, answer) {
  return request(`${sessionURL(session)}challenges/${id}/responses/`, {
    method: 'POST', body: { kind, answer },
  });
}
export function createSession(targetId) {
  return request(`${base}sessions/`, {
    method: 'POST',
    body: { protocol_version: 2, target_id: targetId, options: {}, client_features: [] },
  });
}
export function deleteSession(session) {
  return request(sessionURL(session), { method: 'DELETE' });
}
export async function socketURL(session, channel = 'stream') {
  const ticket = await request(`${sessionURL(session)}stream-tickets/`, {
    method: 'POST',
    body: { channel },
  });
  return {
    url: streamAddress(channel === 'events' ? session.event_url : session.stream_url),
    protocols: [
      { vnc: 'binary', rdp: 'rdcleanpath.v1', ssh: 'terminal.v1' }[capability],
      `raccess.ticket.${ticket.ticket}`,
    ],
  };
}
export function streamAddress(path) {
  const url = new URL(path, window[`${product}-viewer`]?.href ?? location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.href;
}
export function status(text, state = '') {
  $('status').textContent = text;
  $('status').dataset.state = state;
  if ($('connection-state')) $('connection-state').textContent = text;
}
export function message(text) {
  $('message').textContent = text;
}
export async function initAccess(connected, disconnected) {
  let renewalTimer,
    generation = 0;
  function stopRenewal() {
    generation++;
    clearTimeout(renewalTimer);
  }
  function clearAccess() {
    stopRenewal();
    accessEpoch++;
    accessInstance = '';
    csrf = '';
  }
  function scheduleRenewal(info, current = generation) {
    if (!accessInstance || generation !== current) return;
    clearTimeout(renewalTimer);
    // 页面打开期间允许持续观看/传输；绝对期限仍由服务端强制执行。
    const remaining = Date.parse(info.expires_at) - Date.now();
    const delay = Math.max(1000, Math.min(300000, remaining / 2));
    renewalTimer = setTimeout(async () => {
      if (generation !== current) return;
      try {
        scheduleRenewal(await request(`${accessBase}session/renew/`, { method: 'POST' }), current);
      } catch (error) {
        if (generation !== current) return;
        message(`访问续期失败：${error.message}`);
        // 网络恢复后重试续期，不重放任何业务写操作。
        renewalTimer = setTimeout(() => scheduleRenewal(info, current), 10000);
      }
    }, delay);
  }
  document.addEventListener('access-expired', () => {
    if (!accessInstance) return;
    clearAccess();
    void disconnected().catch(() => {});
    document.body.classList.add('login-required');
    $('login').hidden = false;
    $('login-error').textContent = '访问验证已过期，请重新登录';
  });
  async function establish() {
    const info = await request(`${accessBase}session/`);
    if (!info.accessInstance) throw new Error('服务器缺少访问会话实例标识，请更新服务端');
    accessInstance = info.accessInstance;
    accessEpoch++;
    csrf = info.csrf_token;
    document.body.classList.remove('login-required');
    $('login').hidden = true;
    stopRenewal();
    scheduleRenewal(info);
    await connected();
  }
  async function login(credential) {
    if (!connectorAccess) {
      const pre = await request(`${accessBase}bootstrap/`);
      csrf = pre.preauth_csrf;
    }
    await request(`${accessBase}login/`, {
      method: 'POST',
      body: { access_mode: 'cookie', credential: credential ?? $('credential').value },
    });
  }
  $('login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    accessEpoch++;
    const button = event.submitter;
    button.disabled = true;
    $('login-error').textContent = '';
    try {
      await login();
      $('credential').value = '';
      await establish();
    } catch (error) {
      $('login-error').textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  $('login-form').dataset.ready = '1';
  $('logout').onclick = async () => {
    stopRenewal();
    const current = generation;
    try {
      await disconnected();
      await request(`${accessBase}logout/`, { method: 'POST' });
      clearAccess();
      (window[`${product}-viewer`] ?? location).reload();
    } catch (error) {
      message(error.message);
      scheduleRenewal({ expires_at: new Date(Date.now() + 20000).toISOString() }, current);
    }
  };
  window.addEventListener('pagehide', stopRenewal);
  window.addEventListener('pageshow', async (event) => {
    if (!event.persisted || !accessInstance) return;
    const current = generation;
    try {
      scheduleRenewal(await request(`${accessBase}session/`), current);
    } catch (error) {
      message(error.message);
    }
  });
  try {
    if (invitationCredential) {
      const credential = invitationCredential;
      invitationCredential = '';
      await login(credential);
    }
    await establish();
  } catch (error) {
    $('login').hidden = false;
    $('login-error').textContent = error.message.includes('required') ? '' : error.message;
  }
}

export async function toggleFullscreen() {
  if (document.fullscreenElement) await document.exitFullscreen();
  else await document.documentElement.requestFullscreen();
}

// 与 desk 一致：固定只影响自动隐藏，始终允许拖动。
export function toolbar() {
  const bar = $('toolbar');
  let pinned = false,
    timer;
  const reveal = () => {
    bar.classList.remove('auto-hidden');
    clearTimeout(timer);
    if (!pinned)
      timer = setTimeout(() => {
        if (!bar.matches(':hover') && !bar.contains(document.activeElement))
          bar.classList.add('auto-hidden');
      }, 2200);
  };
  $('toolbar-pin').onclick = () => {
    pinned = !pinned;
    $('toolbar-pin').setAttribute('aria-pressed', String(pinned));
    reveal();
  };
  bar.addEventListener('pointerenter', reveal);
  bar.addEventListener('pointerleave', reveal);
  $('toolbar-reveal').addEventListener('pointerenter', reveal);
  const handle = $('toolbar-drag');
  let drag;
  handle.onpointerdown = (event) => {
    const r = bar.getBoundingClientRect();
    drag = { x: event.clientX - r.left, y: event.clientY - r.top };
    handle.setPointerCapture(event.pointerId);
    reveal();
  };
  handle.onpointermove = (event) => {
    if (!drag) return;
    bar.style.transform = 'none';
    bar.style.left = `${Math.max(0, Math.min(innerWidth - bar.offsetWidth, event.clientX - drag.x))}px`;
    bar.style.top = `${Math.max(0, Math.min(innerHeight - bar.offsetHeight, event.clientY - drag.y))}px`;
  };
  handle.onpointerup = () => {
    drag = null;
    reveal();
  };
  $('fullscreen').onclick = () => toggleFullscreen().catch(error => message(error.message));
  reveal();
}
