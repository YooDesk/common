(function () {
  // 邀请片段只在内存使用；认证前清除地址栏，HTTP 请求不携带邀请秘密。
  var invitationFragment = new URLSearchParams(location.hash.slice(1));
  var invitationCredential = invitationFragment.get('invite') || '';
  if (invitationFragment.has('invite')) { history.replaceState(history.state, '', location.pathname + location.search); }
  'use strict';

  var productId = document.documentElement.dataset.productId;
  var productName = document.documentElement.dataset.productName;
  if (!productName) { throw new Error('Missing product name from product.json'); }
  document.title = productName;
  var base = '/' + productId + '/webclient';
  var api = base + '/desk/api/v2';
  var viewerQuery = new URLSearchParams(window[`${productId}-viewer`]?.query ?? location.search);
  var connectorAccess = viewerQuery.get('gateway') === '1' || /^\/[a-z][a-z0-9-]*\/webclient\/[1-9][0-9]{8}\/desk\/$/.test(location.pathname);
  var viewerEntryFetch = window.fetch.bind(window);
  var viewerRecoveryTransport = null;
  var captureAllowed = !connectorAccess;
  var intranetSession = false;
  document.documentElement.dataset.intranetDesk = '1';
  function installWatermark(info) {
    if (!info.mask) return;
    function field(bit, name) { return info.mask & bit ? info[name] : ''; }
    var viewer = [field(1, 'actor'), field(2, 'viewer_ip'), field(4, 'viewer_mac')].filter(Boolean).join(' · ');
    var device = [field(8, 'device'), field(16, 'device_ip'), field(32, 'device_mac')].filter(Boolean).join(' · ');
    var clock = info.mask & 64;
    if (!viewer && !device && !clock) return;
    var mark = document.createElement('div');
    mark.className = 'intranet-watermark';
    mark.setAttribute('aria-hidden', 'true');
    mark.style.opacity = String(info.opacity / 100);
    var timer;
    function render() {
      var now = new Date();
      var stamp = clock ? now.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : '';
      mark.textContent = [viewer, device, stamp].filter(Boolean).join('\n');
      if (clock) timer = setTimeout(render, 60000 - now.getTime() % 60000);
    }
    render();
    document.getElementById('stage').parentElement.appendChild(mark);
    if (clock) window.addEventListener('pagehide', function () { clearTimeout(timer); }, {once: true});
  }
  function setCaptureAllowed(allowed) {
    captureAllowed = allowed;
    document.documentElement.dataset.deskCapture = allowed ? 'allowed' : 'denied';
    document.getElementById('screenshot').hidden = !allowed;
  }
  setCaptureAllowed(captureAllowed);
  // 只保留本页已验证的访问密码；不写入浏览器存储、URL 或诊断。
  var viewerRecoveryCredential = '';
  function refreshProofKey() {
    var bookmark = location.pathname.match(/\/webclient\/([1-9][0-9]{8})\/desk\/$/);
    var device = bookmark ? bookmark[1] : new URLSearchParams(location.search).get('device_id');
    return connectorAccess && device ? productId + ':desk-refresh:' + device : null;
  }
  function clearRefreshProof() {
    try { var key = refreshProofKey(); if (key) { sessionStorage.removeItem(key); } } catch {}
  }
  function readRefreshProof() {
    try {
      var key = refreshProofKey();
      var saved = key && JSON.parse(sessionStorage.getItem(key) || 'null');
      if (saved && saved.expires > Date.now() && typeof saved.proof === 'string' && saved.proof.startsWith('r1.')) { return saved.proof; }
    } catch {}
    clearRefreshProof();
    return '';
  }
  function saveRefreshProof(info) {
    if (!connectorAccess || typeof info.refresh_proof !== 'string') { return; }
    var expires = Number(info.refresh_proof.split('.')[1]) * 1000;
    if (!Number.isFinite(expires) || expires <= Date.now()) { return; }
    try { var key = refreshProofKey(); if (key) { sessionStorage.setItem(key, JSON.stringify({proof: info.refresh_proof, expires: expires})); } } catch {}
  }
  async function initializeViewer(state) {
    intranetSession = !!state.intranet;
    var transport = await window[`${productId}-transport-ready`];
    try {
      if (intranetSession) {
        var record = document.getElementById('record');
        if (record?.dataset.capturePolicy !== '1' && document.readyState !== 'complete') {
          await new Promise(function (resolve) { window.addEventListener('load', resolve, {once: true}); });
        }
        if (record?.dataset.capturePolicy !== '1') {
          throw new Error('请更新受控端录屏组件后重新发起远控');
        }
        installWatermark(state.intranet.watermark);
      }
      setCaptureAllowed(state.intranet === null || state.intranet?.capture === true);
    } catch (error) {
      if (intranetSession) {
        try { await transport.close({uninstall: false}); } catch {}
      }
      throw error;
    }
    if (typeof transport?.reconnect === 'function') { viewerRecoveryTransport = transport; }
    return state;
  }
  var transportReady = connectorAccess ? import('/' + productId + '/transport/viewer.js').then(function (module) {
    return module.attachViewer(productId).then(initializeViewer);
  }) : Promise.resolve();
  transportReady.catch(function (error) {
    // SDK 初次协商失败后，这个 Promise 不会恢复；同页重试只能再次得到原错误。
    if (connectorAccess && !/rejected \((401|403)\)$/.test(error.message)) {
      recoverViewerTransport();
    }
  });
  // 所有业务读取都等待 SDK；信令与授权由 SDK 保存的原生 fetch 执行。
  function fetch(url, options) {
    var ready = transportReady;
    if (options && options.signal) {
      var signal = options.signal;
      if (signal.aborted) { return Promise.reject(signal.reason); }
      ready = new Promise(function (resolve, reject) {
        var abort = function () { reject(signal.reason); };
        signal.addEventListener('abort', abort, {once: true});
        transportReady.then(resolve, reject).finally(function () { signal.removeEventListener('abort', abort); });
      });
    }
    return ready.then(function () {
      if (options && options.signal) { options.signal.throwIfAborted(); }
      return window.fetch(url, options);
    });
  }
  var access = base + (connectorAccess ? '/desk/connector-access/v2' : '/access/v2');

  var state = {
    csrf: '',
    sessionId: null,
    stream: null,
    events: null,
    inputController: null,
    inputVersion: 0,
    modePending: false,
    controlAllowed: false,
    decoder: null,
    decoderGeneration: 0,
    waitingKey: true,
    videoRecovering: false,
    submitted: new Map(),
    stats: { frames: 0, bytes: 0, since: performance.now(), ping: null },
    readonly: false,
    viewerMode: 'control',
    hasVideoFrame: false,
    displays: [],
    frameWidth: 0,
    frameHeight: 0,
    capabilities: null,
    platform: {},
    cursor: { shapes: new Map(), image: null, x: 0, y: 0, visible: false, hotx: 0, hoty: 0 },
  };
  var extensions = window[`${productId}-desk-extensions`]({ request: request, api: api, state: state, fileStreams: true });
  // 剪贴板失败保留诊断状态，按用户要求不显示同步提示。
  var clipboard = window[`${productId}-desk-clipboard`]({ request: request, api: api, state: state, say: function (text) {
    (window[productId + '-desk-diagnostics'] ||= {}).clipboardError = text;
  }, sendInputBatch: sendInputs });
  var chat = window[`${productId}-desk-chat`]({request: request, api: api, state: state});

  var el = function (id) { return document.getElementById(id); };
  if (invitationCredential) {
    el('login').querySelector('h1').textContent = '正在验证邀请';
    el('login').querySelector('p').textContent = '邀请验证通过后将自动连接。';
  }
  var message = el('message');
  var statusEl = el('status');
  var canvas = el('screen');
  var ctx = canvas.getContext('2d', { alpha: false });
  var overlay = el('overlay');
  var overlayCtx = overlay.getContext('2d');
  // Bounded, credential-free diagnostics. Never store URLs, grants, input contents or addresses.
  var diagnosticEvents = [];
  var lastTransportKey = '';
  var transportSamplePending = false;
  var viewerMetricsSupported = true;
  var inputDiagnostic = {batches: 0, failures: 0, maxQueueMs: 0, maxRequestMs: 0};
  function recordDiagnostic(event, data) {
    var entry = {at: new Date().toISOString(), event: event, data: data};
    diagnosticEvents.push(entry);
    if (diagnosticEvents.length > 180) { diagnosticEvents.shift(); }
    console.info('[' + productName + ' diagnostic]', entry);
  }
  async function updateTransportInfo() {
    if (transportSamplePending) { return; }
    transportSamplePending = true;
    try {
      var info;
      if (!connectorAccess) {
        info = {path: 'lan', channel: {label: 'TCP P2P', detail: '直接访问被控端（HTTPS / 局域网）', direct: true}};
      } else {
        var transport = await Promise.resolve(window[`${productId}-transport-ready`]);
        if (!transport || typeof transport.getTransportState !== 'function') {
          if (el('transport-info')) { el('transport-info').textContent = '连接通道检测不可用，请更新网关'; }
          return;
        }
        info = await transport.getTransportState();
        if (!info) { return; }
      }
      var pair = info.pair || {};
      var summary = {path: info.path, label: info.channel.label, detail: info.channel.detail,
        localCandidate: pair.local || null, remoteCandidate: pair.remote || null,
        protocol: pair.protocol || null, relayProtocol: pair.relayProtocol || null,
        iceRttMs: pair.rttMs ?? null, bytesSent: pair.bytesSent ?? null, bytesReceived: pair.bytesReceived ?? null,
        attempts: info.attempts || [], probeEvents: info.probeEvents || [], iceDiagnostics: pair.diagnostics || null};
      (window[productId + '-desk-diagnostics'] ||= {}).connection = summary;
      if (el('transport-info')) { el('transport-info').textContent = summary.label; }
      var key = [summary.path, summary.label, summary.localCandidate, summary.remoteCandidate].join(':');
      if (key !== lastTransportKey) { lastTransportKey = key; recordDiagnostic('transport_changed', summary); }
    } catch (error) {
      if (el('transport-info')) { el('transport-info').textContent = '连接通道检测中'; }
      if (lastTransportKey !== 'unavailable') {
        lastTransportKey = 'unavailable';
        recordDiagnostic('transport_unavailable', {error: error.name});
      }
    } finally { transportSamplePending = false; }
  }
  var transportInfoTimer = setInterval(updateTransportInfo, 1000);
  var performanceLogTimer = setInterval(function () {
    if (!state.sessionId) { return; }
    var d = window[productId + '-desk-diagnostics'] || {};
    recordDiagnostic('viewer_performance', {
      connection: d.connection || null, fps: d.fps ?? null, bitrateMbps: d.bitrateMbps ?? null,
      rttMs: d.rttMs ?? null, decodeMs: d.decodeMs ?? null, decodedFrames: d.decodedFrames || 0,
      decodeErrors: d.decodeErrors || 0, chunkErrors: d.chunkErrors || 0, inputPending: inputPending,
      width: canvas.width, height: canvas.height,
      input: Object.assign({}, inputDiagnostic),
    });
    if (viewerMetricsSupported && d.connection && state.csrf) {
      request('POST', base + '/desk/diagnostics/v1/', {
        v: 1, path: d.connection.path, fps: d.fps || 0,
        rtt_ms: d.rttMs ?? null, ice_rtt_ms: d.connection.iceRttMs ?? null,
        decode_ms: d.decodeMs ?? null, frames: d.decodedFrames || 0,
        input_queue_ms: inputDiagnostic.maxQueueMs, input_request_ms: inputDiagnostic.maxRequestMs,
        ice_diagnostics: d.connection.iceDiagnostics || null,
      }).catch(function (error) { if (error.status === 404 || error.status === 405) { viewerMetricsSupported = false; } });
    }
    inputDiagnostic = {batches: 0, failures: 0, maxQueueMs: 0, maxRequestMs: 0};
  }, 10000);
  window.addEventListener('pagehide', function () { clearInterval(transportInfoTimer); clearInterval(performanceLogTimer); }, {once: true});
  if (el('connection-diagnostics')) { el('connection-diagnostics').onclick = function () {
    var blob = new Blob([JSON.stringify({version: 1, events: diagnosticEvents}, null, 2)], {type: 'application/json'});
    var url = URL.createObjectURL(blob);
    var anchor = document.createElement('a'); anchor.href = url; anchor.download = productId + '-diagnostics.json';
    anchor.click(); setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }; }
  var toolbar = el('toolbar'), dragHandle = el('toolbar-drag');
  var toolbarTimer;
  var toolbarRevealTimer;
  function cancelToolbarReveal() {
    clearTimeout(toolbarRevealTimer);
  }
  function scheduleToolbarReveal() {
    cancelToolbarReveal();
    if (toolbar.classList.contains('auto-hidden')) {
      toolbarRevealTimer = setTimeout(revealToolbar, 500);
    }
  }
  function revealToolbar() {
    cancelToolbarReveal();
    toolbar.classList.remove('auto-hidden');
    clearTimeout(toolbarTimer);
    toolbarTimer = setTimeout(function () {
      if (!pinned && !drag && !toolbar.matches(':hover') &&
          !(toolbar.contains(document.activeElement) && document.activeElement.matches(':focus-visible'))) {
        toolbar.classList.add('auto-hidden');
      }
    }, 5000);
  }
  var revealArea = el('toolbar-reveal');
  revealArea.addEventListener('pointerenter', scheduleToolbarReveal);
  revealArea.addEventListener('pointerleave', cancelToolbarReveal);
  for (const area of [toolbar, revealArea]) {
    area.addEventListener('pointermove', scheduleToolbarReveal);
    area.addEventListener('pointercancel', cancelToolbarReveal);
  }
  toolbar.addEventListener('pointerenter', function () {
    if (toolbar.classList.contains('auto-hidden')) { scheduleToolbarReveal(); }
    else { revealToolbar(); }
  });
  toolbar.addEventListener('pointerleave', function () {
    cancelToolbarReveal();
    if (!toolbar.classList.contains('auto-hidden')) { revealToolbar(); }
  });
  toolbar.addEventListener('focusin', revealToolbar);
  toolbar.addEventListener('focusout', revealToolbar);
  window.addEventListener('pagehide', function () {
    cancelToolbarReveal();
    clearTimeout(toolbarTimer);
  }, {once: true});
  var fit = true;

  function fitStage() {
    var stage = el('stage');
    var padding = getComputedStyle(stage);
    var width = stage.clientWidth - parseFloat(padding.paddingLeft) - parseFloat(padding.paddingRight);
    var height = stage.clientHeight - parseFloat(padding.paddingTop) - parseFloat(padding.paddingBottom);
    var ratio = fit ? Math.min(width / canvas.width, height / canvas.height) : 1;
    var viewport = stage.querySelector('.viewport');
    viewport.style.width = Math.max(1, Math.floor(canvas.width * ratio)) + 'px';
    viewport.style.height = Math.max(1, Math.floor(canvas.height * ratio)) + 'px';
    stage.classList.toggle('native-size', !fit);
  }
  new ResizeObserver(fitStage).observe(canvas);
  function positionToolbar(left, top) {
    toolbar.style.left = Math.max(8, Math.min(innerWidth - toolbar.offsetWidth - 8, left)) + 'px';
    toolbar.style.top = Math.max(8, Math.min(innerHeight - toolbar.offsetHeight - 8, top)) + 'px';
  }
  window.addEventListener('resize', function () {
    fitStage();
    if (toolbar.style.transform === 'none') {
      positionToolbar(parseFloat(toolbar.style.left), parseFloat(toolbar.style.top));
    }
  });
  el('fit').addEventListener('click', function () {
    fit = !fit;
    el('fit').setAttribute('aria-pressed', String(fit));
    el('fit').title = fit ? '切换原始尺寸' : '适应窗口';
    fitStage();
  });
  el('fullscreen').addEventListener('click', function () {
    var action = document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
    action.then(function () {
      if (document.fullscreenElement) { canvas.focus(); }
      updateKeyboardLock();
    }).catch(function (error) { say(error.message, true); });
  });
  document.addEventListener('fullscreenchange', function () {
    if (!document.fullscreenElement) { releasePressedKeyboard(); }
    updateKeyboardLock();
    fitStage();
  });
  el('file-close').addEventListener('click', function () { el('file-panel').hidden = true; });
  var pinned = false;
  var drag;
  el('toolbar-pin').addEventListener('click', function () {
    pinned = !pinned;
    el('toolbar-pin').setAttribute('aria-pressed', String(pinned));
    el('toolbar-pin').title = pinned ? '解除固定' : '固定工具栏';
    revealToolbar();
  });
  dragHandle.addEventListener('pointerdown', function (event) {
    var rect = toolbar.getBoundingClientRect();
    drag = {x: event.clientX - rect.left, y: event.clientY - rect.top};
    dragHandle.setPointerCapture(event.pointerId);
    toolbar.style.transform = 'none';
    toolbar.style.left = rect.left + 'px';
  });
  dragHandle.addEventListener('pointermove', function (event) {
    if (drag) { positionToolbar(event.clientX - drag.x, event.clientY - drag.y); }
  });
  dragHandle.addEventListener('pointerup', function () { drag = null; });
  dragHandle.addEventListener('pointercancel', function () { drag = null; });

  function setStatus(text, kind) {
    statusEl.textContent = ({active: '已连接', connecting: '连接中', transport_ready: '准备就绪', failed: '连接失败', closed: '已断开'})[text] || text;
    if (kind) { statusEl.dataset.state = kind; } else { delete statusEl.dataset.state; }
    if (kind) { recordDiagnostic('viewer_state', {state: kind}); }
    if (kind === 'active') {
      var machineName = document.documentElement.dataset.machineName;
      var machineIP = document.documentElement.dataset.machineIp;
      if (machineName) { document.title = machineName + (machineIP ? '(' + machineIP + ')' : ''); }
    }
  }
  function say(text, isError) {
    message.textContent = text || '';
    message.classList.toggle('error', !!isError);
  }
  function requestId() {
    if (window.crypto && window.crypto.randomUUID) { return window.crypto.randomUUID(); }
    return 'req-' + Date.now() + '-' + Math.random().toString(16).slice(2);
  }
  function headers() {
    var all = { 'X-Request-ID': requestId() };
    if (state.csrf) { all['X-CSRF-Token'] = state.csrf; }
    return all;
  }
  function accessDeadline(signal) {
    var timeout = AbortSignal.timeout(15000);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }
  function request(method, url, body, signal, binaryResponse, uploadId) {
    if (!state.csrf || method === 'GET' || url === access + '/login/') {
      return rawRequest(method, url, body, signal, undefined, undefined, binaryResponse, uploadId);
    }
    var id = requestId();
    var expectedInstance = state.accessInstance;
    var renewing = url === access + '/session/renew/';
    var inputWrite = method === 'POST' && state.sessionId && url === api + '/sessions/' + state.sessionId + '/input/';
    function checkInstance(instance) {
      if (!expectedInstance || state.accessInstance !== expectedInstance || instance !== expectedInstance) {
        throw new DOMException('访问会话已变更，旧操作已取消', 'AbortError');
      }
    }
    async function refresh() {
      var info = await rawRequest('GET', access + '/session/', undefined, accessDeadline(signal));
      checkInstance(info.accessInstance);
      state.csrf = info.csrf_token;
    }
    async function write() {
      // 输入POST本身校验实例与CSRF，不再为每批输入额外等待一次GET。
      if (inputWrite && expectedInstance) {
        signal?.throwIfAborted();
        checkInstance(expectedInstance);
      } else { await refresh(); }
      var send = () => rawRequest(method, url, body, signal, id, expectedInstance, binaryResponse, uploadId);
      var result;
      try { result = await send(); }
      catch (error) {
        // CSRF阶段已拒绝的请求没有执行；保持请求id仅重发一次。
        if (!error.csrfRejected || signal?.aborted) { throw error; }
        await refresh();
        result = await send();
      }
      if (renewing) { state.csrf = result.csrf_token; }
      return result;
    }
    if (!renewing) { return write(); }
    signal = accessDeadline(signal);
    // 锁只协调有期限的续期，不等待任何远端业务I/O。
    return navigator.locks ? navigator.locks.request(productId + '-access-renew', {signal}, write) : write();
  }
  // Chromium's Fetch file upload path is substantially slower than XHR on
  // the measured LAN. Keep the same binary HTTP request and response parser;
  // Connector viewers must continue through the SDK's fetch adapter.
  function uploadLocalFile(url, init) {
    return new Promise(function (resolve, reject) {
      var signal = init.signal;
      if (signal && signal.aborted) { reject(signal.reason || new DOMException('Aborted', 'AbortError')); return; }
      var xhr = new XMLHttpRequest();
      var settled = false;
      function finish(error, response) {
        if (settled) { return; }
        settled = true;
        if (signal) { signal.removeEventListener('abort', abort); }
        if (error) { reject(error); } else { resolve(response); }
      }
      function abort() {
        xhr.abort();
        finish(signal.reason || new DOMException('Aborted', 'AbortError'));
      }
      xhr.open(init.method, url);
      xhr.withCredentials = true;
      Object.keys(init.headers).forEach(function (name) { xhr.setRequestHeader(name, init.headers[name]); });
      xhr.onload = function () {
        try {
          var responseHeaders = new Headers();
          xhr.getAllResponseHeaders().trim().split(/[\r\n]+/).forEach(function (line) {
            var colon = line.indexOf(':');
            if (colon > 0) { responseHeaders.append(line.slice(0, colon), line.slice(colon + 1).trim()); }
          });
          finish(null, new Response(xhr.status === 204 ? null : xhr.responseText, {status: xhr.status, headers: responseHeaders}));
        } catch (error) { finish(error); }
      };
      xhr.onerror = function () { finish(new TypeError('File upload network failure')); };
      xhr.onabort = function () { finish(signal && signal.reason || new DOMException('Aborted', 'AbortError')); };
      if (signal) { signal.addEventListener('abort', abort, {once: true}); }
      try { xhr.send(init.body); } catch (error) { finish(error); }
    });
  }
  function rawRequest(method, url, body, signal, id, instance, binaryResponse, uploadId) {
    var init = { method: method, headers: headers(), credentials: 'same-origin' };
    // Local SDK routing hint; fetch ignores it and it adds no wire header or permission.
    if (uploadId !== undefined || (body && typeof body.action === 'string' && body.action.indexOf('files.') === 0)) {
      if (state.filesAllowed === false) return Promise.reject(new Error('当前会话未授权文件传输'));
      init.raccessLane = 'bulk';
    }
    if (binaryResponse) { init.headers.Accept = 'application/octet-stream'; }
    if (id) { init.headers['X-Request-ID'] = id; }
    if (method !== 'GET' && url !== access + '/login/' && (instance || state.accessInstance)) {
      init.headers['X-Access-Instance'] = instance || state.accessInstance;
    }
    // 页面退出仍发送小型关闭请求，避免浏览器导航取消资源回收。
    if (method === 'DELETE' && url.indexOf(api + '/sessions/') === 0) { init.keepalive = true; }
    if (signal) { init.signal = signal; }
    if (uploadId !== undefined || body instanceof Uint8Array) {
      init.headers['Content-Type'] = 'application/octet-stream';
      if (uploadId !== undefined) { init.headers['X-Desk-Transfer-ID'] = String(uploadId); }
      init.body = body;
    } else if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    var pending = uploadId !== undefined && !connectorAccess ? uploadLocalFile(url, init) : fetch(url, init);
    return pending.then(async function (response) {
      var type = response.headers.get('Content-Type') || '';
      if (binaryResponse && response.ok) {
        if (type !== 'application/octet-stream' || !response.body) {
          if (response.body) { void response.body.cancel().catch(function () {}); }
          throw new Error('Invalid file stream response');
        }
        return response.body;
      }
      var payload = type.startsWith('application/json') ? await response.json() : null;
      if (!response.ok) {
        var rejection = payload?.error;
        var error = new Error(rejection?.message || 'HTTP ' + response.status);
        error.status = response.status;
        error.csrfRejected = response.status === 400 && rejection?.code === 'invalid_request' &&
          rejection.retryable === true && rejection.details?.stage === 'csrf' && rejection.details.field === 'x-csrf-token';
        if (response.status === 401 && connectionWanted) { expireAccess(); }
        throw error;
      }
      if (payload?.data && url.startsWith(access + '/')) { bindInstance(payload.data, response); }
      return payload ? payload.data : null;
    });
  }
  function bindInstance(data, response) {
    Object.defineProperty(data, 'accessInstance', {value: response.headers.get('x-access-instance') || ''});
  }

  function showLogin(show) {
    document.body.classList.remove('auth-pending');
    if (show) {
      el('login').querySelector('h1').textContent = '访问验证';
      el('login').querySelector('p').textContent = '输入访问密码以连接这台电脑。';
    }
    el('login').classList.toggle('hidden', !show);
    document.body.classList.toggle('login-required', show);
  }

  async function bootstrap() {
    var response = await fetch(access + '/bootstrap/?mode=cookie', { credentials: 'same-origin' });
    var payload = await response.json();
    if (payload?.v !== 2 || !payload.data) { throw new Error('bootstrap failed'); }
    state.csrf = payload.data.preauth_csrf;
  }

  async function login(credential, recovering, signal) {
    try {
      await (connectorAccess ? undefined : bootstrap());
      var info = await request('POST', access + '/login/', { credential, access_mode: 'cookie' }, signal);
      signal?.throwIfAborted();
      state.csrf = info.csrf_token;
      (window[productId + '-desk-diagnostics'] ||= {}).csrf = info.csrf_token;
      if (connectorAccess) { viewerRecoveryCredential = credential; }
      el('credential').value = '';
      if (recovering) { stopViewerTransportRecovery(); }
      return await afterLogin(info);
    } catch (error) {
      if (recovering && transportRecoveryPending) { throw error; }
      el('login-error').textContent = error.message;
      showLogin(true);
      throw error;
    }
  }

  async function loadSession() {
    var response = await fetch(access + '/session/', { credentials: 'same-origin' });
    if (response.status === 401) { return null; }
    var payload = await response.json();
    if (!response.ok) { return null; }
    bindInstance(payload.data, response);
    state.csrf = payload.data.csrf_token;
    return payload.data;
  }

  // 按服务端能力裁剪 UI：不支持的控件隐藏，而不是点了才报错。
  function videoReopenSupported(data) {
    var features = data && data.supported_features;
    return Array.isArray(features) && features.length <= 128 && features.every(function (feature) {
      return typeof feature === 'string' && feature.length >= 1 && feature.length <= 256 &&
        Array.from(feature).length <= 128;
    }) && features.includes('desk.video.stream.reopen');
  }

  function applyCapabilities(data) {
    state.mediaReopenSupported = videoReopenSupported(data);
    state.codecReductionSupported = (data.supported_features || []).includes('desk.video.codecs.reduce');
    state.capabilities = data.capabilities || null;
    var caps = state.capabilities || {};
    var __diag = window[productId + '-desk-diagnostics'] ||= {};
    __diag.capabilities = caps;
    __diag.mediaReopenSupported = state.mediaReopenSupported;
    extensions.applyCapabilities(state.filesAllowed === false ? { ...caps, file_transfer: false } : caps);
    el('chat').hidden = !caps.chat;
    updateReadonlyControl();
    var platform = data.platform || {};
    state.platform = platform;
    __diag.platform = platform;
    say('桌面能力已就绪');
  }

  // 读取一次能力，供 UI 裁剪与“是否允许输入”的判断使用。
  // 会话只读取决于实际授权；viewer的“只看”只是本地输入开关。
  function loadCapabilities(signal) {
    return request('GET', api + '/capabilities/', undefined, signal).then(applyCapabilities);
  }

  function loadDisplays(signal) {
    var selected = el('display').value;
    return request('GET', api + '/displays/', undefined, signal).then(function (data) {
      state.displays = data.items || [];
      var select = el('display');
      select.textContent = '';
      state.displays.forEach(function (display, index) {
        var option = document.createElement('option');
        option.value = display.display_id;
        option.textContent = '显示器' + (index + 1) + '(' + display.width + '*' + display.height + ')';
        select.appendChild(option);
      });
      if (state.displays.some(function (display) { return display.display_id === selected; })) { select.value = selected; }
      select.closest('.display-picker').hidden = state.displays.length <= 1;
    });
  }

  // 单个连接任务串行执行；切模式、退出、网络变化立即隔离旧回调和输入队列。
  var connectionWanted = false;
  var connectionGeneration = 0;
  var connectionAttempt = null;
  var connectionController = null;
  var mediaRecoveryController = null;
  var mediaDisabled = false;
  var mediaUpgradeAttempted = false;
  var mediaUpgradeRetryAt = 0;
  var mediaUpgradeRetryDelay = 500;
  var mediaTransportGeneration = 0;
  function syncMediaGeneration() {
    var generation = Number(WebSocket.mediaGeneration || 0);
    if (Number.isSafeInteger(generation) && generation > 0 && generation !== mediaTransportGeneration) {
      mediaTransportGeneration = generation;
      mediaDisabled = false;
      mediaUpgradeAttempted = false;
      mediaUpgradeRetryAt = 0;
      mediaUpgradeRetryDelay = 500;
    }
  }
  function disableMediaCarrier(stream) {
    mediaDisabled = true;
    mediaTransportGeneration = Number(stream?.mediaCarrierGeneration || WebSocket.mediaGeneration || 0);
  }
  var reconnectTimer;
  var retryDelay = 500;
  var restartAt = 0;
  var streamOpenedAt = null;
  var cleanupTail = Promise.resolve();
  var lastPong = 0;
  var transportRecoveryTimer;
  var transportRecoveryPending = false;
  var transportRecoveryNavigating = false;
  var transportRecoveryController;
  var transportRecoveryAttempts = 0;
  var transportRecoveryDelays = [1000, 2000, 5000, 10000, 15000];
  var transportRecoveryLimit = 10;
  var transportRecoveryCleared = false;
  var transportRetryFailures = 0;
  var transportRecoveryKey = productId + '-desk-reconnect:' + location.pathname;

  function recoverViewerTransport() {
    if (!connectorAccess || transportRecoveryPending) { return; }
    if (intranetSession) {
      connectionWanted = false;
      setStatus('请从管理页重新发起远控', 'failed');
      return;
    }
    var attempts;
    try {
      attempts = Number(sessionStorage.getItem(transportRecoveryKey) || '0');
      // 跨页面保留预算；权限失效或持续故障不能造成无限刷新。
      if (!Number.isInteger(attempts) || attempts < 0) { return; }
      if (attempts >= transportRecoveryLimit) {
        connectionWanted = false;
        setStatus('重连失败', 'failed');
        return;
      }
    } catch { return; }
    transportRecoveryAttempts = attempts;
    transportRecoveryPending = true;
    clearTimeout(reconnectTimer);
    setStatus('等待重连', 'connecting');
    resumeViewerTransportRecovery(transportRecoveryDelays[Math.min(attempts, transportRecoveryDelays.length - 1)]);
  }

  function resumeViewerTransportRecovery(delay) {
    clearTimeout(transportRecoveryTimer);
    if (!transportRecoveryPending || transportRecoveryNavigating || !navigator.onLine) { return; }
    transportRecoveryTimer = setTimeout(async function () {
      if (!transportRecoveryPending || transportRecoveryNavigating || !navigator.onLine) { return; }
      try { sessionStorage.setItem(transportRecoveryKey, String(transportRecoveryAttempts + 1)); }
      catch { stopViewerTransportRecovery(); return; }
      transportRecoveryNavigating = true;
      try {
        if (viewerRecoveryTransport) {
          var controller = transportRecoveryController = new AbortController();
          var credential = viewerRecoveryCredential;
          // 已排队的旧输入/关闭请求不能跨到新的授权。
          connectionGeneration += 1;
          if (connectionController) { connectionController.abort(); }
          await disconnect();
          if (!transportRecoveryPending || controller.signal.aborted) { return; }
          var replacement = viewerRecoveryTransport.reconnect(controller.signal);
          transportReady = replacement.then(function (next) { return next.state; });
          transportReady.catch(function () {});
          viewerRecoveryTransport = await replacement;
          if (!transportRecoveryPending || controller.signal.aborted) { return; }
          if (credential) {
            await login(credential, true, controller.signal);
          } else {
            stopViewerTransportRecovery();
            connectionWanted = false;
            showLogin(true);
          }
          return;
        }
        // 只探测当前页面入口，业务请求仍只能走 SDK。已失效的入口不能把页面刷成错误页。
        var response = await viewerEntryFetch(location.href, {
          credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000)
        });
        if (!transportRecoveryPending) { return; }
        if (response.ok && (response.headers.get('content-type') || '').includes('text/html')) {
          if (window[`${productId}-viewer`]?.reload) { window[`${productId}-viewer`].reload(); }
          else { location.reload(); }
          return;
        }
        if ([401, 403].includes(response.status)) {
          stopViewerTransportRecovery();
          connectionWanted = false;
          setStatus('访问已失效', 'failed');
          return;
        }
      } catch {
        if (!transportRecoveryPending) { return; }
      }
      stopViewerTransportRecovery();
      recoverViewerTransport();
    }, delay);
  }

  function stopViewerTransportRecovery() {
    transportRecoveryPending = false;
    transportRecoveryNavigating = false;
    clearTimeout(transportRecoveryTimer);
    if (transportRecoveryController) { transportRecoveryController.abort(); transportRecoveryController = null; }
  }

  function ensureGeneration(generation) {
    if (!connectionWanted || generation !== connectionGeneration) {
      throw new DOMException('连接已取消', 'AbortError');
    }
  }
  function deleteSession(id) {
    if (!id) { return Promise.resolve(); }
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, 5000);
    return request('DELETE', api + '/sessions/' + id + '/', undefined, controller.signal)
      .catch(function (error) {
        if (error.status !== 404 && !transportRecoveryPending) { say('关闭会话失败：' + error.message, true); }
      }).finally(function () { clearTimeout(timer); });
  }
  function scheduleConnection(delay) {
    clearTimeout(reconnectTimer);
    if (!connectionWanted || connectionAttempt || !navigator.onLine || transportRecoveryPending) { return; }
    reconnectTimer = setTimeout(runConnection, delay);
  }
  function endIdleSession() {
    clearRefreshProof();
    stopAccessRenewal();
    var cleanup = stopConnection();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    setStatus('空闲超时，已断开', 'closed');
    if (connectorAccess) {
      say(intranetSession ? '长时间未操作键鼠，请从管理页重新发起远控。' : '长时间未操作键鼠，请重新连接。', true);
      void cleanup.then(function () { return viewerRecoveryTransport?.close({uninstall: false}); }).catch(function () {});
    } else {
      void cleanup.then(function () { return request('POST', access + '/logout/'); }).catch(function () {}).finally(function () {
        state.csrf = '';
        state.accessInstance = '';
        el('login-error').textContent = '长时间未操作键鼠，请重新登录。';
        showLogin(true);
      });
    }
  }
  function restartConnection(unexpected, reason) {
    if (!connectionWanted) { return; }
    if (connectorAccess && document.documentElement.dataset.transportState === 'closed') {
      recoverViewerTransport();
      if (transportRecoveryPending || !connectionWanted) { return; }
    }
    var now = performance.now();
    var diagnostic = window[productId + '-desk-diagnostics'] ||= {};
    diagnostic.lastReconnectReason = reason || 'other';
    diagnostic.lastReconnectPongAgeMs = now - lastPong;
    if (!unexpected || (streamOpenedAt !== null && now - streamOpenedAt >= 10000)) {
      retryDelay = 500;
    }
    streamOpenedAt = null;
    var delay = unexpected ? retryDelay : 0;
    if (unexpected) { retryDelay = Math.min(10000, retryDelay * 2); }
    restartAt = now + delay;
    connectionGeneration += 1;
    if (connectionController) { connectionController.abort(); }
    disconnect();
    setStatus(navigator.onLine ? '连接中' : '等待网络', 'connecting');
    scheduleConnection(delay);
  }
  async function runConnection() {
    if (!connectionWanted || connectionAttempt || !navigator.onLine || transportRecoveryPending) { return; }
    var generation = connectionGeneration;
    var controller = connectionController = new AbortController();
    // 等待关闭旧会话后才创建新会话，避免遗留按键和隐私屏跨越模式。
    connectionAttempt = (async function () {
      await cleanupTail;
      ensureGeneration(generation);
      setStatus('连接中', 'connecting');
      await loadCapabilities(controller.signal);
      ensureGeneration(generation);
      if (state.platform?.backend === 'rustdesk-android') {
        clearTimeout(timeout);
        timeout = setTimeout(function () { controller.abort(); }, 45000);
      }
      await loadDisplays(controller.signal);
      ensureGeneration(generation);
      await createSession(generation, controller.signal);
    }());
    var timeout = setTimeout(function () { controller.abort(); }, 15000);
    try {
      await connectionAttempt;
      ensureGeneration(generation);
      transportRetryFailures = 0;
      message.textContent = '';
    } catch (error) {
      if (generation === connectionGeneration && connectionWanted) {
        if (error.status === 403 && error.message === 'input_idle_timeout') {
          endIdleSession();
          return;
        }
        if (error.status === 403) {
          connectionWanted = false;
          setStatus('访问被拒绝', 'failed');
        } else {
          setStatus('等待重连', 'connecting');
          // 信令还活着时，业务通道也可能已经不可用。给原页重连机会，再重开入口。
          if (connectorAccess && navigator.onLine &&
              (!error.status || [429, 502, 503, 504].includes(error.status)) &&
              ++transportRetryFailures >= 3) {
            recoverViewerTransport();
          }
        }
        say(error.name === 'AbortError' ? '连接超时' : error.message, true);
        disconnect();
      }
    } finally {
      clearTimeout(timeout);
      connectionAttempt = null;
      if (connectionController === controller) { connectionController = null; }
      if (!state.stream) {
        if (generation === connectionGeneration) {
          scheduleConnection(retryDelay);
          retryDelay = Math.min(10000, retryDelay * 2);
        } else {
          scheduleConnection(Math.max(0, restartAt - performance.now()));
        }
      }
    }
  }
  async function supportedDecoderFormats() {
    var support = window.VideoDecoder && window.VideoDecoder.isConfigSupported;
    if (!support || ['dependency2', 'dependency2-expiry2000'].indexOf(viewerQuery.get('media_profile')) < 0) { return null; }
    var timer;
    try {
      return await Promise.race([
        Promise.all([['av1', 'av01.0.08M.08'], ['hevc', 'hev1.1.6.L120.B0'], ['h264', 'avc1.42E01F']].map(async function (candidate) {
          try { return (await support.call(window.VideoDecoder, {codec: candidate[1]})).supported ? candidate[0] : null; }
          catch { return null; }
        })).then(function (formats) { return formats.filter(Boolean); }),
        new Promise(function (resolve) { timer = setTimeout(function () { resolve(null); }, 2000); })
      ]);
    } finally { clearTimeout(timer); }
  }

  async function createSession(generation, signal) {
    updateReadonlyControl();
    var options = { read_only: !state.controlAllowed || !(state.capabilities.pointer || state.capabilities.keyboard) };
    var displayId = el('display').value;
    if (displayId) { options.display_id = displayId; }
    var codecs = await supportedDecoderFormats();
    if (codecs && !codecs.length) { throw new Error('浏览器没有可用的视频解码器'); }
    if (codecs && codecs.length) { options.video_codecs = codecs; }
    if (!connectionWanted || generation !== connectionGeneration || signal.aborted) {
      throw new DOMException('连接已取消', 'AbortError');
    }
    var videoFeatures = codecs ? codecs.map(function (codec) { return {h264: 'h264s', hevc: 'h265s', av1: 'av1s'}[codec]; }) : ['h264s'];
    // 创建请求收到响应后检查代次，晚到的新资源也必须关闭。
    var info = await request('POST', api + '/sessions/', {
      protocol_version: 2, target_id: 'local', options: options,
      client_features: videoFeatures.concat(['mouse', 'keyboard'])
    }, AbortSignal.timeout(15000));
    if (!connectionWanted || generation !== connectionGeneration || signal.aborted) {
      await deleteSession(info.business_session_id);
      throw new DOMException('连接已取消', 'AbortError');
    }
    state.sessionId = info.business_session_id;
    state.softwareDecoderCodecs = Object.create(null);
    state.decoderFormats = codecs || ['h264'];
    state.failedDecoderFormats = Object.create(null);
    state.decoderFailureBursts = Object.create(null);
    state.inputController = new AbortController();
    state.frameWidth = 0;
    state.frameHeight = 0;
    var diagnostic = window[productId + '-desk-diagnostics'] ||= {};
    diagnostic.sessionId = state.sessionId;
    diagnostic.sessionCreations = (diagnostic.sessionCreations || 0) + 1;
    diagnostic.readOnly = state.readonly;
    diagnostic.modePending = false;
    // 事件/心跳与视频写入分开；均使用同一访问实例的单次票据。
    await Promise.all([
      openEvents(info.event_url, generation, signal),
      waitForStream(generation, signal)
    ]);
  }
  async function waitForStream(generation, signal) {
    var id = state.sessionId;
    var android = state.platform?.backend === 'rustdesk-android';
    var androidDeadline = performance.now() + 38000;
    for (var attempts = 0; android ? performance.now() < androidDeadline : attempts < 100; attempts += 1) {
      ensureGeneration(generation);
      var info = await request('GET', api + '/sessions/' + id + '/', undefined, signal);
      ensureGeneration(generation);
      if (info.stream_available) { return openStream(info.stream_url, generation, signal); }
      if (info.state === 'failed' || info.state === 'closed') { throw new Error('会话已结束：' + info.state); }
      await new Promise(function (resolve, reject) {
        var timer = setTimeout(done, android ? 250 : 100);
        function done() { signal.removeEventListener('abort', cancelled); resolve(); }
        function cancelled() { clearTimeout(timer); signal.removeEventListener('abort', cancelled); reject(new DOMException('连接已取消', 'AbortError')); }
        signal.addEventListener('abort', cancelled, {once: true});
        if (signal.aborted) { cancelled(); }
      });
    }
    throw new Error('等待数据流超时');
  }
  function deskSocket(url, protocols) {
    var origin = window[`${productId}-viewer`]?.origin ?? location.origin;
    return new WebSocket(new URL(url, origin).toString().replace(/^http/, 'ws'), protocols);
  }
  function waitForSocket(socket, channel, generation, signal, onOpen, onClose) {
    var label = channel === 'events' ? '事件通道' : '数据流';
    return new Promise(function (resolve, reject) {
      var opened = false;
      function cancelled() { socket.close(); reject(new DOMException('连接已取消', 'AbortError')); }
      signal.addEventListener('abort', cancelled, {once: true});
      socket.onopen = function () {
        signal.removeEventListener('abort', cancelled);
        if (state[channel] !== socket || generation !== connectionGeneration) { cancelled(); return; }
        opened = true;
        onOpen();
        resolve();
      };
      socket.onclose = function () {
        signal.removeEventListener('abort', cancelled);
        reject(new Error(label + '已关闭'));
        if (state[channel] === socket) { onClose(opened); }
      };
      socket.onerror = function () { reject(new Error(label + '连接失败')); };
      if (signal.aborted) { cancelled(); }
    });
  }
  async function openEvents(url, generation, signal) {
    var ticket = await request('POST', api + '/sessions/' + state.sessionId + '/stream-tickets/', {channel: 'events'}, signal);
    ensureGeneration(generation);
    if (signal.aborted) { throw new DOMException('连接已取消', 'AbortError'); }
    var socket = deskSocket(url, ['raccess.business.v2', 'raccess.ticket.' + ticket.ticket]);
    state.events = socket;
    socket.onmessage = function (event) {
      if (state.events !== socket || generation !== connectionGeneration) { return; }
      var data;
      try { data = JSON.parse(event.data); } catch { return; }
      if (data.type === 'pong') { observePong(data); return; }
      if (data.type === 'session.closed' && data.payload?.reason === 'input_idle_timeout') {
        endIdleSession();
        return;
      }
      if (data.type === 'session.closed' || (data.type === 'session.state' && ['closed', 'failed'].includes((data.payload || {}).state))) { restartConnection(true, 'session_closed'); }
    };
    await waitForSocket(socket, 'events', generation, signal,
      () => { lastPong = performance.now(); }, () => restartConnection(true, 'events_closed'));
  }
  function observePong(control) {
    lastPong = performance.now();
    if (state.stats.ping && control.id === state.stats.ping.id) {
      window[productId + '-desk-diagnostics'].rttMs = performance.now() - state.stats.ping.at;
      state.stats.ping = null;
    }
  }
  async function requestStreamTicket(signal) {
    traceMediaRecovery('ticket_start');
    var ticket = await request('POST', api + '/sessions/' + state.sessionId + '/stream-tickets/', {channel: 'stream', protocols: ['h264s']}, signal);
    traceMediaRecovery('ticket_ready');
    return ticket;
  }
  async function openStream(url, generation, signal, reliableOnly, preparedTicket) {
    var ticket = preparedTicket || await requestStreamTicket(signal);
    ensureGeneration(generation);
    var protocols = ['raccess.business.v2', 'raccess.ticket.' + ticket.ticket];
    syncMediaGeneration();
    if (!reliableOnly && !mediaDisabled && WebSocket.mediaAvailable === true) {
      protocols.unshift(WebSocket.mediaVersion === 2 || ['dependency2', 'dependency2-expiry2000'].indexOf(viewerQuery.get('media_profile')) >= 0 ? 'raccess.media-ws.v2' : 'raccess.media-ws.v1');
      if (protocols[0] === 'raccess.media-ws.v2' && WebSocket.mediaResetFence === 1) {
        protocols.push('raccess.media-reset-fence.v1');
      }
    }
    var ws = deskSocket(url, protocols);
    state.stream = ws;
    state.waitingKey = true;
    ws.binaryType = 'arraybuffer';
    function currentStream() { return state.stream === ws && generation === connectionGeneration; }
    ws.addEventListener('mediafence', function (event) {
      if (currentStream()) {
        state.videoRecovering = true;
        resetDecoder();
        event.preventDefault();
      }
    });
    ws.addEventListener('mediareset', function () {
      if (currentStream()) {
        var diagnostic = window[productId + '-desk-diagnostics'] ||= {};
        diagnostic.mediaEpoch = ws.mediaEpoch;
        diagnostic.mediaResets = (diagnostic.mediaResets || 0) + 1;
        resetDecoder();
      }
    });
    ws.addEventListener('mediagap', function (event) {
      if (currentStream()) {
        var diagnostic = window[productId + '-desk-diagnostics'] ||= {};
        diagnostic.mediaGaps = (diagnostic.mediaGaps || 0) + 1;
        diagnostic.lastMediaGap = event.detail?.reason || 'unknown';
        refreshVideo();
      }
    });
    ws.onmessage = function (event) {
      if (!currentStream()) { return; }
      if (typeof event.data === 'string') {
        var control;
        try { control = JSON.parse(event.data); } catch { say('无效的视频控制消息', true); return; }
        if (control.type === 'video_reset') {
          // 可靠通知可能晚于独立通道的新起点到达，不能清掉已交付的新关键帧。
          if (ws.media && Number.isInteger(control.media_epoch) && control.media_epoch <= ws.mediaEpoch) { return; }
          if (ws.media) { ws.discardMedia(control.media_epoch); }
          state.videoRecovering = true; resetDecoder();
        }
        else if (control.type === 'pong') {
          observePong(control);
        }
        return;
      }
      var diagnostic = window[productId + '-desk-diagnostics'] ||= {};
      diagnostic.binaryMessages = (diagnostic.binaryMessages || 0) + 1;
      handleFrame(new Uint8Array(event.data));
    };
    try {
      await waitForSocket(ws, 'stream', generation, signal, function () {
        var diagnostic = window[productId + '-desk-diagnostics'] ||= {};
        diagnostic.mediaLane = ws.media === true;
        diagnostic.mediaCarrierGeneration = ws.mediaCarrierGeneration || 0;
        traceMediaRecovery('stream_open', ws);
        if (ws.media && state.mediaReopenSupported && WebSocket.mediaGeneration > 0) {
          primeStreamRecoveryTicket(ws, generation, signal);
        }
        lastPong = streamOpenedAt = performance.now();
        setStatus('已连接', 'active');
        updateReadonlyControl();
        if (!state.readonly) { clipboard.start(); }
        chat.start();
      }, function (opened) {
        if (!ws.media) { restartConnection(true, 'stream_closed'); }
        else if (opened) { recoverMediaStream(url, generation); }
      });
    } catch (error) {
      if (ws.media && !reliableOnly && !signal.aborted && currentStream()) {
        var diagnostic = window[productId + '-desk-diagnostics'] ||= {};
        diagnostic.mediaFallbacks = (diagnostic.mediaFallbacks || 0) + 1;
        disableMediaCarrier(ws);
        state.stream = null; ws.close(); resetDecoder();
        // 每次取得新票据，只重开视频流；不删除业务会话或重放输入/文件。
        return openStream(url, generation, signal, true);
      }
      throw error;
    }
  }

  function retireMediaStream(stream, signal) {
    if (!stream || stream.readyState === WebSocket.CLOSED) { return Promise.resolve(); }
    return new Promise(function (resolve, reject) {
      function cleanup() {
        stream.removeEventListener('close', closed);
        signal.removeEventListener('abort', cancelled);
      }
      function closed() { cleanup(); resolve(); }
      function cancelled() { cleanup(); reject(signal.reason); }
      stream.addEventListener('close', closed, {once: true});
      signal.addEventListener('abort', cancelled, {once: true});
      if (signal.aborted) { cancelled(); return; }
      try {
        if (typeof stream.abort === 'function') { stream.abort(); }
        else { stream.close(); }
      } catch (error) { cleanup(); reject(error); }
    });
  }

  function maybeUpgradeMediaStream() {
    syncMediaGeneration();
    if (!connectionWanted || !state.mediaReopenSupported || mediaDisabled || mediaUpgradeAttempted || mediaRecoveryController ||
        performance.now() < mediaUpgradeRetryAt ||
        !state.stream || state.stream.media || state.stream.readyState !== WebSocket.OPEN ||
        !state.stream.deskFirstDecoded ||
        typeof state.stream.abort !== 'function' ||
        WebSocket.mediaAvailable !== true) { return; }
    recoverMediaStream(state.stream.url, connectionGeneration, true);
  }

  function traceMediaRecovery(phase, stream) {
    var diagnostic = window[productId + '-desk-diagnostics'] ||= {};
    var timeline = diagnostic.mediaTimeline = diagnostic.mediaTimeline || [];
    if (timeline.length >= 64) { timeline.shift(); }
    timeline.push({phase: phase, atMs: performance.now(), media: stream?.media === true,
      carrierGeneration: stream?.mediaCarrierGeneration || 0, publishedGeneration: WebSocket.mediaGeneration || 0,
      failure: stream?.mediaFailureReason || null});
  }

  function primeStreamRecoveryTicket(stream, generation, signal) {
    if (stream.deskRecoveryTicket) { return; }
    var business = state.sessionId;
    var issuedAt = performance.now();
    var entry = stream.deskRecoveryTicket = {generation: generation, active: true, ticket: null, validUntil: 0};
    // One speculative ticket per physical media stream; never persist or log it.
    requestStreamTicket(AbortSignal.any([signal, AbortSignal.timeout(2000)])).then(function (ticket) {
      if (!entry.active || generation !== connectionGeneration || state.sessionId !== business) { return; }
      var remaining = Date.parse(ticket.expires_at) - Date.now() - 1000;
      if (!Number.isFinite(remaining) || remaining <= 0) { return; }
      entry.validUntil = Math.min(issuedAt + 25000, performance.now() + remaining);
      entry.ticket = ticket;
      traceMediaRecovery('recovery_ticket_ready', stream);
    }).catch(function (error) {
      entry.active = false;
      traceMediaRecovery('recovery_ticket_failed', stream);
      if ((error.status === 401 || error.status === 403) && generation === connectionGeneration &&
          connectionWanted && state.stream === stream) { restartConnection(true, 'media_ticket_authorization_failed'); }
    });
  }

  function takeStreamRecoveryTicket(stream, generation) {
    var entry = stream?.deskRecoveryTicket;
    if (!entry) { return null; }
    stream.deskRecoveryTicket = null;
    entry.active = false;
    return entry.generation === generation && entry.validUntil > performance.now() ? entry.ticket : null;
  }

  function recoverMediaStream(url, generation, preferMedia) {
    if (mediaRecoveryController || !connectionWanted || generation !== connectionGeneration) { return; }
    // A prepared replacement can take over directly; going through reliable
    // video first would discard two decoders and reopen the same stream twice.
    if (!preferMedia && state.stream?.media && WebSocket.mediaAvailable === true &&
        WebSocket.mediaGeneration > (state.stream.mediaCarrierGeneration || 0)) { preferMedia = true; }
    traceMediaRecovery(preferMedia ? 'upgrade_start' : 'fallback_start', state.stream);
    var controller = mediaRecoveryController = new AbortController();
    var diagnostic = window[productId + '-desk-diagnostics'] ||= {};
    if (preferMedia) {
      mediaUpgradeAttempted = true;
      diagnostic.mediaUpgradeAttempts = (diagnostic.mediaUpgradeAttempts || 0) + 1;
    } else {
      diagnostic.mediaFallbacks = (diagnostic.mediaFallbacks || 0) + 1;
      disableMediaCarrier(state.stream);
    }
    var deadline = setTimeout(function () { controller.abort(); }, 4500);
    var previous = state.stream;
    var business = state.sessionId;
    var mediaGeneration = mediaTransportGeneration;
    function failed() {
      if (!controller.signal.aborted && generation === connectionGeneration) { restartConnection(true, 'media_fallback_failed'); }
      else if (generation === connectionGeneration && connectionWanted) { restartConnection(true, 'media_fallback_timeout'); }
    }
    // Prepare authorization while the current reliable picture still flows.
    // Retiring it before a slow ticket request unnecessarily lengthens the gap.
    var spareTicket = takeStreamRecoveryTicket(previous, generation);
    var prepared = spareTicket ? Promise.resolve(spareTicket) :
      preferMedia ? requestStreamTicket(controller.signal) : Promise.resolve(null);
    prepared.then(function (ticket) {
      controller.signal.throwIfAborted();
      ensureGeneration(generation);
      if (preferMedia && state.stream === previous && previous?.readyState === WebSocket.OPEN &&
          WebSocket.mediaAvailable !== true) {
        throw new Error('media carrier unavailable after ticket preparation');
      }
      state.stream = null;
      state.videoRecovering = true;
      resetDecoder();
      return (preferMedia ? retireMediaStream(previous, controller.signal) : Promise.resolve()).then(function () {
        controller.signal.throwIfAborted();
        ensureGeneration(generation);
        return openStream(url, generation, controller.signal, !preferMedia, ticket);
      });
    }).then(function () {
      if (preferMedia && generation === connectionGeneration && state.stream?.media) {
        diagnostic.mediaUpgrades = (diagnostic.mediaUpgrades || 0) + 1;
        diagnostic.mediaUpgradePreservedBusiness = state.sessionId === business;
      }
    }).catch(function (error) {
      if (preferMedia && generation === connectionGeneration && connectionWanted && state.stream === previous &&
          previous?.readyState === WebSocket.OPEN && error.status !== 401 && error.status !== 403) {
        if (mediaGeneration === mediaTransportGeneration) {
          mediaUpgradeAttempted = false;
          mediaUpgradeRetryAt = performance.now() + mediaUpgradeRetryDelay;
          mediaUpgradeRetryDelay = Math.min(mediaUpgradeRetryDelay * 2, 10000);
        }
        traceMediaRecovery('upgrade_preparation_failed', previous);
        return;
      }
      if (preferMedia && !controller.signal.aborted && generation === connectionGeneration && connectionWanted &&
          error.status !== 401 && error.status !== 403) {
        disableMediaCarrier(state.stream);
        diagnostic.mediaFallbacks = (diagnostic.mediaFallbacks || 0) + 1;
        var stream = state.stream; state.stream = null;
        if (stream) { stream.close(); }
        return openStream(url, generation, controller.signal, true).catch(failed);
      }
      failed();
    }).finally(function () {
      traceMediaRecovery('recovery_end', state.stream);
      clearTimeout(deadline);
      if (mediaRecoveryController === controller) { mediaRecoveryController = null; }
      if (connectionWanted && generation === connectionGeneration) { maybeUpgradeMediaStream(); }
    });
  }

  window.addEventListener('transportmediachange', maybeUpgradeMediaStream);

  // protobuf 编码字段保留实际格式；不按字节前缀猜成 H.264。
  function readVarint(bytes, offset) {
    var result = 0, shift = 0, byte;
    do {
      if (offset >= bytes.length) { throw new Error('varint overflow'); }
      byte = bytes[offset++];
      result += (byte & 0x7f) * Math.pow(2, shift);
      if (!Number.isSafeInteger(result) || shift >= 49 && byte & 0x80) { throw new Error('varint overflow'); }
      shift += 7;
    } while (byte & 0x80);
    return [result, offset];
  }
  function fields(bytes) {
    const out = [];
    let offset = 0;
    while (offset < bytes.length) {
      const [tag, next] = readVarint(bytes, offset);
      const field = Math.floor(tag / 8), wire = tag & 7;
      if (field < 1 || field > 536870911) { throw new Error('invalid protobuf field'); }
      if (wire === 0 || wire === 2) {
        const [value, start] = readVarint(bytes, next);
        offset = wire === 0 ? start : start + value;
        if (offset > bytes.length) { throw new Error('truncated protobuf field'); }
        out.push([field, wire, wire === 0 ? value : bytes.subarray(start, offset)]);
      } else if (wire === 1 || wire === 5) {
        offset = next + (wire === 1 ? 8 : 4);
        if (offset > bytes.length) { throw new Error('truncated protobuf field'); }
      } else { throw new Error('unsupported wire type ' + wire); }
    }
    return out;
  }
  function singularFields(bytes, ...wires) {
    const values = [];
    for (const [field, wire, value] of fields(bytes)) {
      if (field <= wires.length && wires[field - 1] === wire) { values[field - 1] = value; }
    }
    return values;
  }
  function decodeMessageFields(messageBytes) {
    // Message 的 oneof：video_frame = 6、cursor_data = 12、cursor_position = 13。
    var result = { video: null, cursorData: null, cursorPosition: null, audio: null, audioFormat: null };
    var top;
    try { top = fields(messageBytes); } catch { return result; }
    for (const [field, wire, value] of top) {
      if (wire !== 2) { continue; }
      if (field === 6) { result.video = decodeVideoFrame(value); }
      else if (field === 12) { result.cursorData = decodeCursorData(value); }
      else if (field === 13) { result.cursorPosition = decodeCursorPosition(value); }
      else if (field === 11) { result.audio = value; }
      else if (field === 19) {
        for (const [id, type, format] of fields(value)) {
          if (id === 8 && type === 2) { result.audioFormat = format; }
        }
      }
    }
    return result;
  }

  function decodeVideoFrame(video) {
    // Repeated records may split one picture's parameter sets and payload.
    // The host separates distinct pictures before assigning fetch/ACK identities.
    const formats = {6: 'vp9', 10: 'h264', 11: 'hevc', 12: 'vp8', 13: 'av1'};
    let encoded, format;
    for (const [field, wire, value] of fields(video)) {
      if (wire !== 2 || !formats[field]) { continue; }
      if (encoded) { throw new Error('ambiguous video format'); }
      encoded = value;
      format = formats[field];
    }
    if (!encoded || !['h264', 'hevc', 'av1'].includes(format)) { return null; }
    const chunks = [];
    let key = false, pts = null, total = 0;
    for (const [field, wire, piece] of fields(encoded)) {
      if (field !== 1 || wire !== 2) { continue; }
      const [data, frameKey = 0, framePts = 0] = singularFields(piece, 2, 0, 0);
      if (!data?.length) { continue; }
      if (pts !== null && pts !== framePts) { throw new Error('multiple video pictures require separate messages'); }
      chunks.push(data);
      total += data.length;
      key ||= frameKey !== 0;
      pts = framePts;
    }
    if (!total) { return null; }
    const data = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      data.set(chunk, offset);
      offset += chunk.length;
    }
    const config = videoConfig(data, format);
    return {format, data, key, pts, width: config ? config.width : 0, height: config ? config.height : 0};
  }

  // 从 SPS 解析宽高（仅覆盖 emulation-prevention 之后的 exp-golomb 头部）。
  function dimensionsFromSps(sps) {
    if (!sps || sps.length < 8) { return null; }
    // 跳过 NAL 头 (1) + profile/constraints/level (3)。
    var bits = spsBits(sps, 4);
    function readSe() {
      var value = bits.ue();
      var magnitude = Math.ceil(value / 2);
      return (value % 2 === 1) ? magnitude : -magnitude;
    }
    try {
      var profileIdc = sps[1];
      var chromaFormatIdc = 1;
      var separateColourPlane = 0;
      bits.ue(); // seq_parameter_set_id
      if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].indexOf(profileIdc) >= 0) {
        chromaFormatIdc = bits.ue();
        if (chromaFormatIdc === 3) { separateColourPlane = bits.read(1); }
        bits.ue(); // bit_depth_luma_minus8
        bits.ue(); // bit_depth_chroma_minus8
        bits.read(1); // qpprime_y_zero_transform_bypass_flag
        if (bits.read(1)) {
          var lists = (chromaFormatIdc !== 3) ? 8 : 12;
          for (var i = 0; i < lists; i += 1) {
            if (bits.read(1)) {
              var size = (i < 6) ? 16 : 64;
              var last = 8;
              for (var j = 0; j < size; j += 1) {
                if (last !== 0) { last = (last + readSe() + 256) % 256; }
              }
            }
          }
        }
      }
      bits.ue(); // log2_max_frame_num_minus4
      var pocType = bits.ue();
      if (pocType === 0) {
        bits.ue();
      } else if (pocType === 1) {
        bits.read(1);
        readSe();
        readSe();
        var cycle = bits.ue();
        for (var i = 0; i < cycle; i += 1) { readSe(); }
      }
      bits.ue(); // max_num_ref_frames
      bits.read(1); // gaps_in_frame_num_value_allowed_flag
      var widthMbs = bits.ue() + 1;
      var heightMapUnits = bits.ue() + 1;
      var frameMbsOnly = bits.read(1);
      if (!frameMbsOnly) { bits.read(1); }
      bits.read(1); // direct_8x8_inference_flag
      var crop = [0, 0, 0, 0];
      if (bits.read(1)) {
        crop = [bits.ue(), bits.ue(), bits.ue(), bits.ue()];
      }
      var chromaArrayType = separateColourPlane ? 0 : chromaFormatIdc;
      var subWidth = (chromaArrayType === 0) ? 1 : ((chromaArrayType === 3) ? 1 : 2);
      var subHeight = (chromaArrayType === 0) ? 1 : ((chromaArrayType === 1) ? 2 : 1);
      var cropUnitX = subWidth;
      var cropUnitY = subHeight * (2 - (frameMbsOnly ? 1 : 0));
      var width = widthMbs * 16 - cropUnitX * (crop[0] + crop[1]);
      var height = (2 - frameMbsOnly) * heightMapUnits * 16 - cropUnitY * (crop[2] + crop[3]);
      return [width, height];
    } catch {
      return null;
    }
  }

  function decodeCursorData(bytes) {
    // CursorData: id=1(uint64), hotx=2(sint32), hoty=3, width=4, height=5, colors=6(bytes)
    const [id = 0, hotx = 0, hoty = 0, width = 0, height = 0, colors = null] = singularFields(bytes, 0, 0, 0, 0, 0, 2);
    return {id, hotx: zigzag(hotx), hoty: zigzag(hoty), width, height, colors};
  }

  function decodeCursorPosition(bytes) {
    const [horizontal = 0, vertical = 0] = singularFields(bytes, 0, 0);
    return {x: zigzag(horizontal), y: zigzag(vertical)};
  }

  // protobuf sint32 使用 zigzag 编码。
  function zigzag(value) {
    return (value >>> 1) ^ -(value & 1);
  }

  function handleCursorShape(data) {
    if (!data || !data.colors || !data.width || !data.height) { return; }
    var key = String(data.id);
    if (state.cursor.shapes.has(key)) {
      state.cursor.image = state.cursor.shapes.get(key);
    } else {
      var image = new ImageData(new Uint8ClampedArray(data.colors), data.width, data.height);
      var bitmap = document.createElement('canvas');
      bitmap.width = data.width;
      bitmap.height = data.height;
      bitmap.getContext('2d').putImageData(image, 0, 0);
      state.cursor.shapes.set(key, bitmap);
      // 形状缓存有界：超过 64 个时丢弃最早的。
      if (state.cursor.shapes.size > 64) {
        state.cursor.shapes.delete(state.cursor.shapes.keys().next().value);
      }
      state.cursor.image = bitmap;
    }
    state.cursor.hotx = data.hotx || 0;
    state.cursor.hoty = data.hoty || 0;
    state.cursor.visible = data.width > 0 && data.height > 0;
    drawOverlay();
  }

  function handleCursorPosition(position) {
    if (!position) { return; }
    state.cursor.x = position.x;
    state.cursor.y = position.y;
    drawOverlay();
  }

  // 光标单独绘制在叠加层：视频帧里不含光标，避免每帧重复编码。
  function drawOverlay() {
    if (overlay.width !== canvas.width || overlay.height !== canvas.height) {
      overlay.width = canvas.width;
      overlay.height = canvas.height;
    }
    overlayCtx.clearRect(0, 0, overlay.width, overlay.height);
    if (!state.cursor.visible || !state.cursor.image) { return; }
    overlayCtx.drawImage(
      state.cursor.image,
      state.cursor.x - state.cursor.hotx,
      state.cursor.y - state.cursor.hoty
    );
  }

  // 从 SPS NAL 推导 WebCodecs 的 codec 字符串。
  //
  // openh264 默认输出 baseline（profile_idc 0x42，约束 0xC0，level 0x1E），
  // 写死 `avc1.42E01E` 会与实际码流不符并导致解码器静默不输出帧。
  function codecStringFromSps(sps) {
    if (!sps || sps.length < 4) { return null; }
    var profile = sps[1], constraints = sps[2], level = sps[3];
    var hex = function (value) { return ('0' + value.toString(16)).slice(-2).toUpperCase(); };
    return 'avc1.' + hex(profile) + hex(constraints) + hex(level);
  }

  function videoBits(bytes) {
    var position = 0;
    return {
      read: function (count) {
        if (count < 0 || count > 32 || position + count > bytes.length * 8) { throw new Error('truncated video header'); }
        var value = 0;
        for (var i = 0; i < count; i += 1, position += 1) {
          value = value * 2 + ((bytes[position >> 3] >> (7 - (position & 7))) & 1);
        }
        return value;
      },
      skip: function (count) {
        if (count < 0 || position + count > bytes.length * 8) { throw new Error('truncated video header'); }
        position += count;
      },
      ue: function () {
        var zeros = 0;
        while (this.read(1) === 0) { if (++zeros > 31) { throw new Error('video header integer overflow'); } }
        return Math.pow(2, zeros) - 1 + this.read(zeros);
      }
    };
  }

  function spsBits(data, offset) {
    var rbsp = [];
    for (var index = offset; index < data.length; index += 1) {
      if (index >= offset + 2 && data[index] === 3 && data[index - 1] === 0 && data[index - 2] === 0) { continue; }
      rbsp.push(data[index]);
    }
    return videoBits(rbsp);
  }

  function findSps(data, hevc = false) {
    function prefixAt(index) {
      if (data[index] !== 0 || data[index + 1] !== 0) { return 0; }
      if (data[index + 2] === 1) { return 3; }
      return hevc && data[index + 2] === 0 && data[index + 3] === 1 ? 4 : 0;
    }
    var header = hevc ? 2 : 1;
    for (var index = 0; index + 3 + header <= data.length; index += 1) {
      var prefix = prefixAt(index);
      if (!prefix) { continue; }
      var start = index + prefix;
      if (hevc ? ((data[start] >> 1) & 63) !== 33 : (data[start] & 31) !== 7) { continue; }
      if (hevc && (data[start] & 128 || !(data[start + 1] & 7))) { return null; }
      for (var end = start + header; end + (hevc ? 2 : 3) < data.length; end += 1) {
        if (prefixAt(end)) { return data.subarray(start, end); }
      }
      return data.subarray(start);
    }
    return null;
  }

  function hevcConfig(data) {
    try {
      var sps = findSps(data, true);
      if (!sps) { return null; }
      var bits = spsBits(sps, 2); bits.skip(4);
      var layers = bits.read(3); bits.skip(1);
      var profile = bits.read(8), compatibility = bits.read(32), reversed = 0;
      for (var n = 0; n < 32; n += 1) { reversed = reversed * 2 + (compatibility & 1); compatibility = Math.floor(compatibility / 2); }
      var constraints = [];
      for (var c = 0; c < 6; c += 1) { constraints.push(bits.read(8)); }
      var level = bits.read(8), profiles = [], levels = [];
      for (var l = 0; l < layers; l += 1) { profiles.push(bits.read(1)); levels.push(bits.read(1)); }
      if (layers) { bits.skip((8 - layers) * 2); }
      for (var sub = 0; sub < layers; sub += 1) { if (profiles[sub]) { bits.skip(88); } if (levels[sub]) { bits.skip(8); } }
      bits.ue(); var chroma = bits.ue(), separate = chroma === 3 ? bits.read(1) : 0;
      if (chroma > 3) { return null; }
      var width = bits.ue(), height = bits.ue();
      if (bits.read(1)) {
        var x = !separate && (chroma === 1 || chroma === 2) ? 2 : 1;
        var y = !separate && chroma === 1 ? 2 : 1;
        width -= x * (bits.ue() + bits.ue()); height -= y * (bits.ue() + bits.ue());
      }
      if (width <= 0 || height <= 0 || width > 16384 || height > 16384) { return null; }
      while (constraints.length && constraints[constraints.length - 1] === 0) { constraints.pop(); }
      var suffix = constraints.map(function (v) { return ('0' + v.toString(16)).slice(-2).toUpperCase(); });
      return {codec: 'hev1.' + ['', 'A', 'B', 'C'][profile >> 6] + (profile & 31) + '.' +
        reversed.toString(16).toUpperCase() + '.' + (profile & 32 ? 'H' : 'L') + level +
        (suffix.length ? '.' + suffix.join('.') : ''), width: width, height: height};
    } catch { return null; }
  }

  function av1Config(data) {
    try {
      var offset = 0;
      while (offset < data.length) {
        var header = data[offset++];
        if (header & 129) { return null; }
        var type = (header >> 3) & 15;
        if (header & 4) { if (offset >= data.length || data[offset++] & 7) { return null; } }
        var size = data.length - offset;
        if (header & 2) {
          size = 0; var shift = 0, byte;
          do {
            if (offset >= data.length || shift >= 56) { return null; }
            byte = data[offset++]; size += (byte & 127) * Math.pow(2, shift); shift += 7;
          } while (byte & 128);
        }
        if (!Number.isSafeInteger(size) || size > data.length - offset) { return null; }
        if (type !== 1) { offset += size; continue; }
        var bits = videoBits(data.subarray(offset, offset + size));
        var profile = bits.read(3); bits.skip(1); var reduced = bits.read(1);
        if (profile > 2) { return null; }
        var level, tier = 0, model = false, delayLength = 0;
        if (reduced) { level = bits.read(5); }
        else {
          if (bits.read(1)) {
            bits.skip(64); if (bits.read(1)) { bits.ue(); }
            model = bits.read(1) !== 0;
            if (model) { delayLength = bits.read(5) + 1; bits.skip(42); }
          }
          var initialDelay = bits.read(1), points = bits.read(5) + 1;
          for (var op = 0; op < points; op += 1) {
            bits.skip(12); var opLevel = bits.read(5), opTier = opLevel > 7 ? bits.read(1) : 0;
            if (op === 0) { level = opLevel; tier = opTier; }
            if (model && bits.read(1)) { bits.skip(delayLength * 2 + 1); }
            if (initialDelay && bits.read(1)) { bits.skip(4); }
          }
        }
        var widthBits = bits.read(4) + 1, heightBits = bits.read(4) + 1;
        var width = bits.read(widthBits) + 1, height = bits.read(heightBits) + 1;
        if (!reduced && bits.read(1)) { bits.skip(7); }
        bits.skip(3);
        if (!reduced) {
          bits.skip(4); var orderHint = bits.read(1); if (orderHint) { bits.skip(2); }
          var screen = bits.read(1) ? 2 : bits.read(1);
          if (screen > 0) { if (!bits.read(1)) { bits.skip(1); } }
          if (orderHint) { bits.skip(3); }
        }
        bits.skip(3);
        var highDepth = bits.read(1), depth = highDepth ? 10 : 8;
        if (profile === 2 && highDepth) { depth = bits.read(1) ? 12 : 10; }
        if (width > 16384 || height > 16384) { return null; }
        var monochrome = profile === 1 ? 0 : bits.read(1);
        var primaries = 2, transfer = 2, matrix = 2;
        if (bits.read(1)) { primaries = bits.read(8); transfer = bits.read(8); matrix = bits.read(8); }
        var fullRange = !monochrome && primaries === 1 && transfer === 13 && matrix === 0 ? true : bits.read(1) !== 0;
        var colorSpace = {};
        var colorPrimaries = {1: 'bt709', 5: 'bt470bg', 6: 'smpte170m', 9: 'bt2020', 12: 'smpte432'};
        var colorTransfers = {1: 'bt709', 6: 'smpte170m', 8: 'linear', 13: 'iec61966-2-1', 16: 'pq', 18: 'hlg'};
        var colorMatrices = {0: 'rgb', 1: 'bt709', 5: 'bt470bg', 6: 'smpte170m', 9: 'bt2020-ncl'};
        if (colorPrimaries[primaries]) { colorSpace.primaries = colorPrimaries[primaries]; }
        if (colorTransfers[transfer]) { colorSpace.transfer = colorTransfers[transfer]; }
        if (colorMatrices[matrix]) { colorSpace.matrix = colorMatrices[matrix]; }
        if (Object.keys(colorSpace).length) { colorSpace.fullRange = fullRange; } else { colorSpace = undefined; }
        return {codec: 'av01.' + profile + '.' + ('0' + level).slice(-2) + (tier ? 'H' : 'M') + '.' +
          ('0' + depth).slice(-2), width: width, height: height, colorSpace: colorSpace};
      }
    } catch { return null; }
    return null;
  }

  function videoConfig(data, format) {
    if (format === 'hevc') { return hevcConfig(data); }
    if (format === 'av1') { return av1Config(data); }
    if (format !== 'h264') { return null; }
    var sps = findSps(data), codec = codecStringFromSps(sps);
    if (!codec) { return null; }
    var geometry = dimensionsFromSps(sps);
    return {codec: codec, width: geometry ? geometry[0] : 0, height: geometry ? geometry[1] : 0};
  }

  // 输出间隔只描述解码节奏；静止画面没有输出不代表网络卡顿。
  var videoOutputGaps = [];
  var lastVideoOutputAt = null;
  function recordVideoOutput(now) {
    if (lastVideoOutputAt !== null) {
      if (videoOutputGaps.length === 256) { videoOutputGaps.shift(); }
      videoOutputGaps.push(Math.max(0, now - lastVideoOutputAt));
    }
    lastVideoOutputAt = now;
  }
  function videoOutputSummary(now) {
    var sorted = videoOutputGaps.slice().sort(function (a, b) { return a - b; });
    return {
      samples: sorted.length,
      p95Ms: sorted.length ? sorted[Math.ceil(sorted.length * 0.95) - 1] : null,
      maxMs: sorted.length ? sorted[sorted.length - 1] : null,
      sinceLastMs: lastVideoOutputAt === null ? null : Math.max(0, now - lastVideoOutputAt)
    };
  }

  function ensureDecoder(width, height, firstFrame, format) {
    format = format || 'h264';
    var header = firstFrame ? videoConfig(firstFrame, format) : null;
    var codec = header ? header.codec : null;
    var colorKey = header && header.colorSpace ? JSON.stringify(header.colorSpace) : '';
    if (state.decoder && state.decoderFormat !== format && !codec) { return null; }
    if (!codec && !state.decoder) { return null; }
    if (state.decoder && state.frameWidth === width && state.frameHeight === height &&
        state.decoderFormat === format && (!codec || (state.decoderCodec === codec && (state.decoderColorSpace || '') === colorKey))) { return state.decoder; }
    // A new decoder needs a sequence header even when an old instance exists.
    if (!codec) { return null; }
    resetDecoder();
    state.frameWidth = width;
    state.frameHeight = height;
    canvas.width = width;
    canvas.height = height;
    fitStage();
    var support = window.VideoDecoder && window.VideoDecoder.isConfigSupported;
    if (!support) { say('浏览器不支持 WebCodecs 视频解码', true); return null; }
    // 不提供 description：H264/HEVC 使用带起始码的 Annex B，AV1 使用 OBU。
    var config = { codec: codec, optimizeForLatency: true };
    if (header.colorSpace) { config.colorSpace = header.colorSpace; }
    var software = !!(state.softwareDecoderCodecs && state.softwareDecoderCodecs[codec]);
    if (software) { config.hardwareAcceleration = 'prefer-software'; }
    state.decoderCodec = codec;
    state.decoderColorSpace = colorKey;
    state.decoderFormat = format;
    var generation = state.decoderGeneration;
    var stream = state.stream;
    function currentDecoder() {
      return generation === state.decoderGeneration && state.stream === stream;
    }
    var __diag = window[productId + '-desk-diagnostics'] ||= {};
    __diag.codecConfigured = codec;
    __diag.codecSupported = null;
    __diag.codecSupportCheckFailed = false;
    window.VideoDecoder.isConfigSupported(config).then(function (result) {
      if (!currentDecoder()) { return; }
      var __obs = window[productId + '-desk-diagnostics'] ||= {};
      __obs.codecSupported = !!result.supported;
      if (!result.supported) { say('浏览器不支持 ' + codec + ' 解码', true); }
    }).catch(function () {
      if (!currentDecoder()) { return; }
      var __obs = window[productId + '-desk-diagnostics'] ||= {};
      __obs.codecSupportCheckFailed = true;
    });
    state.decoder = new window.VideoDecoder({
      output: function (frame) {
        try {
          if (generation !== state.decoderGeneration || state.stream !== stream) { return; }
          var pts = Math.round(frame.timestamp / 1000);
          var submitted = state.submitted.get(pts);
          state.submitted.delete(pts);
          var __obs = window[productId + '-desk-diagnostics'] ||= {};
          __obs.decodedFrames = (__obs.decodedFrames || 0) + 1;
          if (!stream.deskFirstDecoded) { stream.deskFirstDecoded = true; traceMediaRecovery('first_decoded', stream); }
          __obs.decodedMediaLane = stream.media === true;
          __obs.decodedMediaCarrierGeneration = stream.mediaCarrierGeneration || 0;
          __obs.lastDecodedPts = pts;
          __obs.decodeMs = submitted === undefined ? null : performance.now() - submitted;
          state.stats.frames += 1;
          if (state.decoderFailureBursts) { state.decoderFailureBursts[format] = 0; }
          recordVideoOutput(performance.now());
          ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
          if (!state.hasVideoFrame) { focusDeskKeyboard(); }
          state.hasVideoFrame = true;
          el('screenshot').disabled = !captureAllowed;
          if (state.videoRecovering) { state.videoRecovering = false; say('画面已恢复'); }
          if (stream && stream.readyState === WebSocket.OPEN) {
            stream.send(JSON.stringify({type: 'video_received', pts: pts}));
            if (typeof stream.mediaDecoded === 'function') { stream.mediaDecoded(); }
          }
          // An opened fallback is not yet a picture. Never retire it for a
          // prepared peer until decoded progress has broken the handover gap.
          if (!stream.media && WebSocket.mediaAvailable === true) { queueMicrotask(maybeUpgradeMediaStream); }
        } finally { frame.close(); }
      },
      error: function (error) {
        if (!currentDecoder()) { return; }
        if (!state.decoderFailureBursts) { state.decoderFailureBursts = Object.create(null); }
        var failures = state.decoderFailureBursts[format] = (state.decoderFailureBursts[format] || 0) + 1;
        // After an actual failure, ask the browser to prefer software decoding.
        // Keep the choice across keyframe recovery, scoped to this session/codec.
        if (!software) {
          if (!state.softwareDecoderCodecs) { state.softwareDecoderCodecs = Object.create(null); }
          state.softwareDecoderCodecs[codec] = true;
        }
        var __obs = window[productId + '-desk-diagnostics'] ||= {};
        __obs.decodeErrors = (__obs.decodeErrors || 0) + 1;
        __obs.lastDecodeError = String(error && error.message);
        say('解码失败：' + error.message, true);
        var rejected = state.failedDecoderFormats || (state.failedDecoderFormats = Object.create(null));
        var remaining = (state.decoderFormats || []).filter(function (candidate) { return candidate !== format && !rejected[candidate]; });
        if (software && failures >= 2 && state.codecReductionSupported && remaining.length && !rejected[format]) {
          rejected[format] = true;
          resetDecoder();
          var session = state.sessionId;
          __obs.codecReductions = (__obs.codecReductions || 0) + 1;
          request('POST', api + '/sessions/' + session + '/endpoint/', {action: 'video.codecs', video_codecs: remaining}, AbortSignal.timeout(15000)).then(function () {
            if (state.sessionId !== session) { return; }
            state.decoderFormats = remaining;
            if (state.stream === stream) { refreshVideo(); }
          }).catch(function (failure) {
            if (state.sessionId !== session) { return; }
            var diagnostic = window[productId + '-desk-diagnostics'] ||= {};
            diagnostic.codecReductionFailed = true;
            say('视频格式降级失败：' + failure.message, true);
          });
          return;
        }
        if (generation === state.decoderGeneration) { refreshVideo(); }
      }
    });
    state.decoder.configure(config);
    return state.decoder;
  }

  function handleFrame(bytes) {
    var frame;
    try {
      // 同一条业务流里既有视频帧也有光标消息，按字段区分。
      var parsed = decodeMessageFields(bytes);
      extensions.consume(parsed, fields);
      var __obs = window[productId + '-desk-diagnostics'] ||= {};
      if (parsed.video) { __obs.videoMessages = (__obs.videoMessages || 0) + 1; }
      if (parsed.cursorData) { __obs.cursorDataMessages = (__obs.cursorDataMessages || 0) + 1; }
      if (parsed.cursorPosition) {
        __obs.cursorPositionMessages = (__obs.cursorPositionMessages || 0) + 1;
        // 只观测实际后端消息；系统隐藏光标形状时仍可核对远端位置反馈。
        __obs.lastCursorPosition = { x: parsed.cursorPosition.x, y: parsed.cursorPosition.y };
      }
      if (parsed.cursorData) { handleCursorShape(parsed.cursorData); }
      if (parsed.cursorPosition) { handleCursorPosition(parsed.cursorPosition); }
      if (!parsed.video) {
        __obs.nonVideoMessages = (__obs.nonVideoMessages || 0) + 1;
        return;
      }
      frame = parsed.video;
      __obs.lastReceivedPts = frame.pts;
      __obs.lastReceivedKey = frame.key;
      if (frame.key) { __obs.keyframes = (__obs.keyframes || 0) + 1; }
      if (!__obs.firstFrameDiag) {
        __obs.firstFrameDiag = {
          bytes: frame.data.length,
          key: frame.key,
          width: frame.width,
          height: frame.height,
        };
      }
    } catch (e) { say('视频消息解析失败：' + e.message, true); refreshVideo(); return; }
    if (!frame) { return; }
    state.stats.bytes += frame.data.length;
    if (state.failedDecoderFormats && state.failedDecoderFormats[frame.format]) { return; }
    if (state.waitingKey && !frame.key) { return; }
    // 首帧才可能包含 SPS；用它配置解码器，之后复用同一实例。
    // 尺寸取自 VideoFrame 自身（SPS 里没有画布信息），不能用 canvas 的当前尺寸：
    // 那是上一次的初始化值，会让解码器停在错误的几何上。
    if (state.decoderFormat && state.decoderFormat !== frame.format && !frame.key) { refreshVideo(); return; }
    var decoder = ensureDecoder(frame.width || canvas.width, frame.height || canvas.height, frame.data, frame.format);
    if (!decoder) { return; }
    try {
      state.waitingKey = false;
      // H.264 may legally buffer16 DPB pictures before its first output. Keep a
      // bounded decode window without resetting such a decoder at picture8.
      if (state.submitted.size >= 18) { refreshVideo(); return; }
      state.submitted.set(frame.pts, performance.now());
      decoder.decode(new window.EncodedVideoChunk({
        type: frame.key ? 'key' : 'delta',
        timestamp: (frame.pts || 0) * 1000,
        data: frame.data
      }));
    } catch (e) {
      var __obs = window[productId + '-desk-diagnostics'] ||= {};
      __obs.chunkErrors = (__obs.chunkErrors || 0) + 1;
      __obs.lastChunkError = String(e && e.message);
      say('提交解码失败：' + e.message, true);
      refreshVideo();
    }
  }

  // 编码器重建或参考链丢失后，旧回调不能确认新一代的视频帧。
  function resetDecoder() {
    state.decoderGeneration += 1;
    if (state.decoder && state.decoder.state !== 'closed') { state.decoder.close(); }
    state.decoder = null;
    state.decoderCodec = null;
    state.decoderColorSpace = null;
    state.decoderFormat = null;
    state.waitingKey = true;
    state.submitted.clear();
  }

  function refreshVideo() {
    state.videoRecovering = true;
    resetDecoder();
    if (state.stream && state.stream.readyState === WebSocket.OPEN) {
      state.stream.send(JSON.stringify({type: 'refresh_video'}));
    }
  }

  setInterval(function () {
    var now = performance.now();
    var elapsed = (now - state.stats.since) / 1000;
    var diagnostic = window[productId + '-desk-diagnostics'] ||= {};
    diagnostic.fps = state.stats.frames / elapsed;
    diagnostic.decodeOutputGaps = videoOutputSummary(now);
    diagnostic.bitrateMbps = state.stats.bytes * 8 / elapsed / 1000000;
    state.stats.frames = 0;
    state.stats.bytes = 0;
    state.stats.since = now;
    if (el('video-stats')) {
      el('video-stats').textContent = state.sessionId ? diagnostic.fps.toFixed(0) + ' FPS · ' +
        diagnostic.bitrateMbps.toFixed(1) + ' Mbps · ' + (diagnostic.rttMs === undefined ? '—' : diagnostic.rttMs.toFixed(0)) + ' ms' : '等待连接';
      el('video-detail').textContent = canvas.width + ' × ' + canvas.height + ' · 解码 ' +
        (diagnostic.decodeMs == null ? '—' : diagnostic.decodeMs.toFixed(1)) + ' ms';
    }
    if (state.stream && state.stream.readyState === WebSocket.OPEN) {
      // Allow up to 60s for carrier stall detection and 15s for the first WSS recovery attempt.
      var pongTimeout = WebSocket.resumable === true ? 75000 : 8000;
      if (now - lastPong > pongTimeout) { restartConnection(true, 'pong_timeout'); return; }
      if (connectorAccess && !transportRecoveryCleared && streamOpenedAt !== null &&
          now - streamOpenedAt >= 30000 && state.hasVideoFrame) {
        transportRecoveryCleared = true;
        try { sessionStorage.removeItem(transportRecoveryKey); } catch {}
      }
      state.stats.ping = {id: Date.now(), at: now};
      if (state.events && state.events.readyState === WebSocket.OPEN) {
        state.events.send(JSON.stringify({type: 'ping', id: state.stats.ping.id}));
      }
      // RTC capability may arrive after the reliable first picture. Reuse this
      // heartbeat instead of delaying startup or adding a polling timer.
      maybeUpgradeMediaStream();
    }
  }, 1000);

  function teardown() {
    window.removeEventListener('transportmediachange', maybeUpgradeMediaStream);
    // 关闭时取消旧输入 HTTP，新会话不必等待旧请求的网络超时。
    if (state.inputController) { state.inputController.abort(); state.inputController = null; }
    state.inputVersion += 1;
    pendingMouseMove = null;
    state.modePending = false;
    state.hasVideoFrame = false;
    el('screenshot').disabled = true;
    pressedKeyboard.clear();
    resetControlCopy();
    chat.stop();
    clipboard.stop();
    resetDecoder();
    state.videoRecovering = false;
    state.stats.ping = null;
    extensions.teardown();
    var stream = state.stream; var events = state.events;
    state.stream = null; state.events = null;
    if (stream) { stream.close(); }
    if (events) { events.close(); }
    state.sessionId = null;
    state.cursor = {shapes: new Map(), image: null, x: 0, y: 0, visible: false, hotx: 0, hoty: 0};
    overlayCtx.clearRect(0, 0, overlay.width, overlay.height);
    if (window[productId + '-desk-diagnostics']) { window[productId + '-desk-diagnostics'].sessionId = null; }
    setStatus('未连接');
    updateReadonlyControl();
  }

  function disconnect() {
    if (mediaRecoveryController) { mediaRecoveryController.abort(); mediaRecoveryController = null; }
    var id = state.sessionId;
    teardown();
    cleanupTail = cleanupTail.then(function () { return deleteSession(id); });
    return cleanupTail;
  }
  function cancelConnectionAttempts() {
    connectionWanted = false;
    viewerRecoveryCredential = '';
    stopViewerTransportRecovery();
    connectionGeneration += 1;
    clearTimeout(reconnectTimer);
    if (connectionController) { connectionController.abort(); }
  }
  function stopConnection() {
    chat.clear();
    cancelConnectionAttempts();
    return disconnect();
  }
  function expireAccess() {
    stopAccessRenewal();
    stopConnection();
    state.csrf = '';
    state.accessInstance = '';
    el('credential').value = '';
    el('login-error').textContent = '登录已失效，请重新输入访问密码';
    showLogin(true);
  }
  function logout() {
    clearRefreshProof();
    stopAccessRenewal();
    return stopConnection().then(function () {
      return request('POST', access + '/logout/');
    }).then(function () { state.csrf = ''; state.accessInstance = ''; showLogin(true); }).catch(function (error) {
      el('login-error').textContent = error.message;
      showLogin(true);
    });
  }
  window.addEventListener('offline', function () {
    if (transportRecoveryPending) { clearTimeout(transportRecoveryTimer); }
    else { restartConnection(true, 'offline'); }
  });
  window.addEventListener('online', function () {
    if (transportRecoveryPending) { resumeViewerTransportRecovery(0); }
    else { restartConnection(false, 'online'); }
  });
  if (connectorAccess) {
    new MutationObserver(function () {
      if (connectionWanted && document.documentElement.dataset.transportState === 'closed') {
        recoverViewerTransport();
      }
    }).observe(document.documentElement, {attributes: true, attributeFilter: ['data-transport-state']});
  }
  function closeOnPageHide() {
    var id = state.sessionId;
    // 卸载期间必须同步发出keepalive请求，不能排队等锁/前置GET。
    if (id) { rawRequest('DELETE', api + '/sessions/' + id + '/').catch(function () {}); }
    cancelConnectionAttempts();
    chat.clear();
    teardown();
  }
  window.addEventListener('pagehide', closeOnPageHide);
  window.addEventListener('pagehide', stopAccessRenewal);
  el('mode').addEventListener('change', changeViewerMode);
  el('display').addEventListener('change', function () { restartConnection(false, 'display_changed'); });
  // 只保存当前浏览器画布；只看模式也可用，图片不经过服务器。
  el('screenshot').addEventListener('click', function () {
    if (!captureAllowed) return;
    if (!state.hasVideoFrame || !state.sessionId) { say('尚未收到桌面画面，暂时无法截图', true); return; }
    try {
      canvas.toBlob(function (blob) {
        if (!blob) { say('截图生成失败，请重试', true); return; }
        var url = URL.createObjectURL(blob);
        var link = document.createElement('a');
        var brand = (document.documentElement.dataset.productName || productId).replace(/[\\/:*?"<>|]/g, '-');
        link.href = url;
        link.download = brand + '-desk-' + new Date().toISOString().replace(/[:.]/g, '-') + '.png';
        document.body.appendChild(link);
        try { link.click(); } finally { link.remove(); setTimeout(function () { URL.revokeObjectURL(url); }, 1000); }
      }, 'image/png');
    } catch (error) { say('截图失败：' + error.message, true); }
  });

  var inputTail = Promise.resolve();
  var inputPending = 0;
  var modeTail = Promise.resolve();
  function changeViewerMode() {
    state.viewerMode = el('mode').value;
    updateReadonlyControl();
    var version = ++state.inputVersion;
    pendingMouseMove = null;
    pressedKeyboard.clear();
    if (!state.sessionId || !state.inputController) { return; }
    var session = state.sessionId;
    var signal = state.inputController.signal;
    var drain = inputTail;
    state.modePending = true;
    window[productId + '-desk-diagnostics'].modePending = true;
    updateReadonlyControl();
    // 不动视频/事件WS和解码器。先让已发送输入完成，丢弃旧排队键，再释放远端按键/鼠标。
    var paused = state.readonly ? extensions.pause().then(function () { return null; }, function (error) { return error; }) : Promise.resolve(null);
    modeTail = modeTail.then(async function () {
      await drain;
      var pauseError = await paused;
      if (pauseError) { throw pauseError; }
      if (state.sessionId !== session || signal.aborted) { return; }
      await request('POST', api + '/sessions/' + session + '/endpoint/', {action: 'input.release'}, signal);
      if (state.sessionId !== session || state.inputVersion !== version || signal.aborted) { return; }
      state.modePending = false;
      window[productId + '-desk-diagnostics'].modePending = false;
      updateReadonlyControl();
      if (!state.readonly) { clipboard.start(); chat.start(); }
    }).catch(function (error) {
      if (state.sessionId !== session || state.inputVersion !== version || signal.aborted) { return; }
      // 清理失败时保持输入关闭；用户切换可重试，画面保持连接。
      say(error.message, true);
    });
  }
  function sendInput(payload) {
    return sendInputs([payload]);
  }
  // 只合并相邻且尚未发送的绝对坐标；按钮、滚轮和键盘都是顺序屏障。
  var pendingMouseMove = null;
  var queuedInputBatch = null;
  var inputBatchLimit = 32;
  var inputQueueLimit = 128;
  function sendInputs(payloads) {
    if (!payloads.length || !state.sessionId || state.readonly || state.modePending ||
        !state.inputController || transportRecoveryPending) { return Promise.resolve(); }
    var session = state.sessionId;
    var signal = state.inputController.signal;
    var version = state.inputVersion;
    function sameGeneration(batch) {
      return batch && batch.session === session && batch.version === version && batch.signal === signal;
    }
    var motion = payloads.length === 1 && payloads[0].type === 'mouse' && payloads[0].mask === 0;
    if (motion && pendingMouseMove && sameGeneration(pendingMouseMove.batch)) {
      pendingMouseMove.batch.events[pendingMouseMove.index] = payloads[0];
      return pendingMouseMove.batch.done;
    }
    pendingMouseMove = null;
    if (inputPending + payloads.length > inputQueueLimit) {
      // 无法保留按下/抬起顺序时结束会话，由服务端释放按键，避免丢掉抬起后卡键。
      restartConnection(true, 'input_queue_overflow');
      return Promise.resolve();
    }
    inputPending += payloads.length;
    var offset = 0;
    while (offset < payloads.length) {
      var batch = queuedInputBatch;
      if (!sameGeneration(batch) || batch.events.length === inputBatchLimit) {
        batch = queuedInputBatch = {session: session, version: version, signal: signal, events: []};
        batch.done = scheduleInputBatch(batch);
      }
      var count = Math.min(inputBatchLimit - batch.events.length, payloads.length - offset);
      if (motion) { pendingMouseMove = {batch: batch, index: batch.events.length}; }
      batch.events.push.apply(batch.events, payloads.slice(offset, offset + count));
      offset += count;
    }
    return batch.done;
  }
  function scheduleInputBatch(batch) {
    var queuedAt = performance.now();
    // 同时只发送一个请求；等响应期间收集后续事件，不让每次按键都等待网络往返。
    inputTail = inputTail.then(async function () {
      if (queuedInputBatch === batch) { queuedInputBatch = null; }
      if (pendingMouseMove && pendingMouseMove.batch === batch) { pendingMouseMove = null; }
      if (state.sessionId !== batch.session || state.readonly || state.inputVersion !== batch.version || batch.signal.aborted) { return; }
      var body = batch.events.length === 1 ? batch.events[0] : {type: 'batch', events: batch.events};
      var startedAt = performance.now();
      inputDiagnostic.maxQueueMs = Math.max(inputDiagnostic.maxQueueMs, startedAt - queuedAt);
      inputDiagnostic.batches += 1;
      try {
        await request('POST', api + '/sessions/' + batch.session + '/input/', body, batch.signal);
      } finally {
        inputDiagnostic.maxRequestMs = Math.max(inputDiagnostic.maxRequestMs, performance.now() - startedAt);
      }
    }).catch(function (error) {
      if (state.sessionId !== batch.session || state.inputVersion !== batch.version || batch.signal.aborted) { return; }
      inputDiagnostic.failures += 1;
      say(error.message, true);
      // 执行结果不明时不能重放。关闭旧会话以释放可能仍按下的键和按钮。
      restartConnection(true, 'input_batch_failed');
    }).finally(function () { inputPending -= batch.events.length; });
    return inputTail;
  }

  function canvasPoint(event) {
    var rect = canvas.getBoundingClientRect();
    var x = Math.round((event.clientX - rect.left) * (canvas.width / rect.width));
    var y = Math.round((event.clientY - rect.top) * (canvas.height / rect.height));
    return { x: Math.max(0, Math.min(canvas.width, x)), y: Math.max(0, Math.min(canvas.height, y)) };
  }
  const mouseButtons = [0x01, 0x04, 0x02, 0x08, 0x10];
  function sendPointer(event, kind) {
    const mask = kind ? (mouseButtons[event.button] << 3) | kind : 0;
    sendInput({ type: 'mouse', mask, ...canvasPoint(event) });
  }
  canvas.addEventListener('mousemove', function (event) {
    if (event.buttons === 0 && event.movementX === 0 && event.movementY === 0) { return; }
    sendPointer(event, 0);
  });
  canvas.addEventListener('mousedown', function (event) {
    if (state.readonly || state.modePending) { return; }
    resetControlCopy();
    flushDeferredMeta();
    canvas.focus({preventScroll: true});
    sendPointer(event, 1);
    event.preventDefault();
  });
  canvas.addEventListener('mouseup', event => sendPointer(event, 2));
  canvas.addEventListener('contextmenu', function (event) { event.preventDefault(); });
  canvas.addEventListener('wheel', function (event) {
    if (state.readonly) { return; }
    var horizontal = Math.round(event.deltaX / 100);
    var vertical = Math.round(-event.deltaY / 100);
    if (horizontal === 0 && vertical === 0) { return; }
    sendInput({ type: 'mouse', mask: 3, x: horizontal, y: vertical });
    event.preventDefault();
  }, { passive: false });

  // HTTP 沿用兼容编号（Home=16、Insert=29）；原生桥按名称转换到 RustDesk 枚举。
  var CONTROL_KEYS = {
    Backspace: 2, Delete: 5, ArrowDown: 6, End: 7, Escape: 8,
    Home: 16, ArrowLeft: 17, PageDown: 20, PageUp: 21, Enter: 22, ArrowRight: 23,
    Shift: 25, ' ': 26, Tab: 27, ArrowUp: 28, Insert: 29, Control: 4, Alt: 1, Meta: 18,
    F1: 9, F2: 13, F3: 14, F4: 15, F10: 10, F11: 11, F12: 12
  };

  // 用物理键标识保留按下时的字符，Shift先抬起时仍释放同一个键；断开后丢弃旧状态。
  var pressedKeyboard = new Map();
  var controlCopyAt = null;
  var copyKeyDown = false;
  var rawCopyDown = false;
  function resetControlCopy() {
    controlCopyAt = null;
    copyKeyDown = false;
    rawCopyDown = false;
  }
  function isMacViewerKeyboard() {
    return /^mac/i.test(navigator.userAgentData?.platform || navigator.platform || '');
  }
  function focusDeskKeyboard() {
    // 登录表单隐藏或会话重连后，焦点可能落到 body；不抢聊天、菜单等控件的焦点。
    if (state.readonly || state.modePending || !state.sessionId || !state.capabilities?.keyboard) { return; }
    var active = document.activeElement;
    if (!active || active === document.body || active === document.documentElement ||
        el('login').contains(active)) {
      canvas.focus({preventScroll: true});
    }
  }
  // 画布只接受物理按键。拒绝浏览器能取消的文本合成，不影响其他控件。
  ['beforeinput', 'compositionstart', 'compositionupdate', 'compositionend'].forEach(function (type) {
    canvas.addEventListener(type, function (event) {
      if (event.cancelable) { event.preventDefault(); }
    });
  });
  function baseLayoutKey(code) {
    if (/^Key[A-Z]$/.test(code)) { return code.slice(-1).toLowerCase(); }
    if (/^Digit[0-9]$/.test(code)) { return code.slice(-1); }
    return {
      Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']',
      Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/'
    }[code];
  }
  // RustDesk 按原生键位区分数字区，不能把小键盘回车合并为主键盘回车。
  function keypadControl(event) {
    var code = event.code;
    if (/^Numpad[0-9]$/.test(code) && /^[0-9]$/.test(event.key)) {
      return 34 + Number(code.slice(-1));
    }
    if (code === 'NumpadDecimal' && event.key === 'Delete') { return undefined; }
    return {
      NumpadDecimal: 44, NumpadDivide: 45, NumpadMultiply: 46, NumpadSubtract: 47,
      NumpadAdd: 48, NumpadEnter: 49, NumpadEqual: 50, NumLock: 19
    }[code];
  }
  function flushDeferredMeta() {
    pressedKeyboard.forEach(function (key) {
      if (!key.deferred) { return; }
      key.deferred = false;
      sendKey({control: key.control, down: true});
    });
  }
  canvas.addEventListener('keydown', function (event) {
    if (state.readonly || state.modePending) { return; }
    // Caps Lock 由浏览器反映在字母大小写中，不再让远端锁键独立切换一次。
    if (event.code === 'CapsLock' || event.key === 'CapsLock') {
      resetControlCopy();
      event.preventDefault();
      return;
    }
    if (!event.isComposing && event.key !== 'Process' && handleShortcut(event)) { return; }
    var capsLock = event.getModifierState?.('CapsLock');
    var letterOnly = /^[a-z]$/i.test(event.key) && !event.ctrlKey && !event.metaKey && !event.altKey;
    if (letterOnly && !pressedKeyboard.has(event.code || event.key) &&
        (capsLock || (!event.shiftKey && /^[A-Z]$/.test(event.key)))) {
      var upper = /^[A-Z]$/.test(event.key);
      // macOS 布局入口需要未移位键码；大小写通过 Shift 发送。
      var layout = state.platform.os === 'macos' ? event.key.toLowerCase() : event.key;
      var shift = state.platform.os === 'macos' ? upper : (capsLock && event.shiftKey && !upper ? false : undefined);
      sendInputs(remapShortcutKeys({layout: layout}, [], [], shift));
      event.preventDefault();
      return;
    }
    // 本机输入法可能把 key 改成 Process；用 code 识别键，交给远端输入法处理。
    var controlKey = event.isComposing || event.key === 'Process' ? event.code : event.key;
    var modifiers = { ControlRight: 30, ShiftRight: 31, AltRight: 32, MetaRight: 33, OSRight: 33, MetaLeft: 18, OSLeft: 18 };
    var identity = event.code || event.key;
    var previous = pressedKeyboard.get(identity);
    var code = previous?.control ?? keypadControl(event) ?? modifiers[event.code] ??
      CONTROL_KEYS[controlKey === 'Space' ? ' ' : controlKey];
    if (code === undefined && /^(Shift|Control|Alt|Meta)(Left|Right)$/.test(controlKey)) {
      code = CONTROL_KEYS[controlKey.replace(/Left$|Right$/, '')];
    }
    if ((code === 18 || code === 33) && state.platform.os === 'windows' && isMacViewerKeyboard()) {
      // 等到下一键再发送 Win；Command+C/V 映射到 Ctrl 时不应误触发开始菜单。
      if (!previous) { pressedKeyboard.set(identity, {control: code, deferred: true}); }
      event.preventDefault();
      return;
    }
    if (![1, 4, 25, 30, 31, 32].includes(code)) { flushDeferredMeta(); }
    if (code !== undefined) {
      pressedKeyboard.set(identity, {control: code});
      sendInput({ type: 'key', control: code, down: true });
      event.preventDefault();
    } else {
      var base = baseLayoutKey(event.code);
      var ascii = event.key.length === 1 && event.key >= ' ' && event.key <= '~';
      var layout = ascii ? event.key : base;
      if (base && (event.isComposing || event.ctrlKey || event.metaKey ||
          (state.platform.os === 'macos' && (event.shiftKey || event.altKey)))) { layout = base; }
      var key = pressedKeyboard.get(identity) || (layout && {layout: layout});
      if (!key) { return; }
      pressedKeyboard.set(identity, key);
      sendKey({layout: key.layout, down: true});
      event.preventDefault();
    }
  });
  canvas.addEventListener('keyup', function (event) {
    if (event.code === 'KeyC' || (!event.code && event.key.toLowerCase() === 'c')) {
      copyKeyDown = false;
      rawCopyDown = false;
    }
    if (state.readonly || state.modePending) { return; }
    var identity = event.code || event.key;
    var key = pressedKeyboard.get(identity);
    if (key) {
      pressedKeyboard.delete(identity);
      if (key.deferred) {
        if (!key.usedForEdit) {
          sendInputs([{type: 'key', control: key.control, down: true}, {type: 'key', control: key.control, down: false}]);
        }
      } else if (key.control !== undefined) { sendKey({control: key.control, down: false}); }
      else { sendKey({layout: key.layout, down: false}); }
      event.preventDefault();
    }
  });
  function releasePressedKeyboard() {
    resetControlCopy();
    // 工具栏/聊天取得焦点时立即释放，不能把修饰键留在远端。
    var releases = Array.from(pressedKeyboard.values()).filter(function (key) { return !key.deferred; })
      .map(function (key) {
        return key.control === undefined ? {type: 'key', layout: key.layout, down: false}
          : {type: 'key', control: key.control, down: false};
      });
    pressedKeyboard.clear();
    if (releases.length) { sendInputs(releases); }
  }
  canvas.addEventListener('blur', releasePressedKeyboard);

  // 全屏且画布获得控制焦点时请求所有系统允许的物理键（含Win/Command）。
  // 权限响应可能晚到；请求串行且按会话/输入代次失效，不能在退出后重新锁住本机键盘。
  var keyboardLockVersion = 0;
  var keyboardLockKey = '';
  var keyboardLockTail = Promise.resolve();
  function updateKeyboardLock() {
    var keyboard = navigator.keyboard;
    var supported = !!(keyboard && keyboard.lock && keyboard.unlock);
    var wanted = !!(supported && document.fullscreenElement && document.hasFocus() && !document.hidden &&
      document.activeElement === canvas && state.sessionId && !state.readonly && !state.modePending &&
      state.capabilities && state.capabilities.keyboard);
    var key = wanted ? state.sessionId + ':' + state.inputVersion : '';
    var diagnostic = window[productId + '-desk-diagnostics'] ||= {};
    diagnostic.keyboardLockSupported = supported;
    if (diagnostic.keyboardLocked === undefined) { diagnostic.keyboardLocked = false; }
    if (key === keyboardLockKey) {
      if (!document.fullscreenElement) { el('fullscreen').title = '全屏'; }
      else if (!supported) { el('fullscreen').title = '退出全屏 · 当前浏览器不支持键盘锁定'; }
      return;
    }
    keyboardLockKey = key;
    var version = ++keyboardLockVersion;
    if (supported) { keyboard.unlock(); }
    diagnostic.keyboardLocked = false;
    diagnostic.keyboardLockError = null;
    el('fullscreen').title = document.fullscreenElement ? '退出全屏' : '全屏';
    if (!wanted) { return; }
    keyboardLockTail = keyboardLockTail.then(async function () {
      if (version !== keyboardLockVersion) { return; }
      try {
        await keyboard.lock();
        if (version !== keyboardLockVersion) { keyboard.unlock(); return; }
        diagnostic.keyboardLocked = true;
        el('fullscreen').title = '退出全屏 · 键盘已锁定（长按 Esc 退出）';
      } catch (error) {
        if (version !== keyboardLockVersion) { return; }
        diagnostic.keyboardLockError = error.message;
        el('fullscreen').title = '退出全屏 · 键盘锁定未获允许';
        say('未能锁定键盘：' + error.message, true);
      }
    });
  }
  window.addEventListener('blur', function () { releasePressedKeyboard(); updateKeyboardLock(); });
  window.addEventListener('focus', updateKeyboardLock);
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { releasePressedKeyboard(); }
    updateKeyboardLock();
  });
  document.addEventListener('focusin', updateKeyboardLock);
  document.addEventListener('focusout', function () { queueMicrotask(updateKeyboardLock); });
  canvas.tabIndex = 0;

  // Ctrl+C/X 正常发给远端应用；Ctrl+V 在自动同步完成后发完整粘贴组合键。
  function handleShortcut(event) {
    var caps = state.capabilities || {};
    var key = /^Key[A-Z]$/.test(event.code) ? event.code.slice(-1).toLowerCase() : event.key.toLowerCase();
    var targetMac = state.platform.os === 'macos';
    var viewerMac = isMacViewerKeyboard();
    var plainControlCopy = targetMac && key === 'c' && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
    if (key === 'c') {
      if (!copyKeyDown && !event.repeat) {
        copyKeyDown = true;
        var now = performance.now();
        rawCopyDown = plainControlCopy && controlCopyAt !== null && now - controlCopyAt <= 1000;
        controlCopyAt = plainControlCopy ? now : null;
      }
      if (rawCopyDown) {
        if (event.repeat) { event.preventDefault(); return true; }
        return false;
      }
    } else if (!/^(Control|Meta|OS)(Left|Right)$/.test(event.code) &&
               !['control', 'meta', 'os'].includes(key)) {
      controlCopyAt = null;
    }
    if (viewerMac && state.platform.os === 'windows' && !event.ctrlKey &&
        event.metaKey !== event.altKey) {
      var navigation = event.metaKey ? {arrowleft: 16, arrowright: 7}
        : {arrowleft: 17, arrowright: 23, backspace: 2};
      var destination = navigation[key];
      if (Object.hasOwn(navigation, key)) {
        event.preventDefault();
        if (event.metaKey) { markDeferredMetaUsed(); }
        sendInputs(remapShortcutKeys({control: destination}, event.metaKey ? [18, 33] : [1, 32],
          event.altKey ? [4, 30] : []));
        return true;
      }
    }
    if (event.ctrlKey === event.metaKey || event.altKey || (event.metaKey && !viewerMac && !targetMac)) { return false; }
    var clipboardKey = ['c', 'x', 'v'].includes(key);
    var crossPlatform = targetMac !== viewerMac;
    var commonEdit = clipboardKey || key === 'a' || (crossPlatform && ['z', 's', 'f'].includes(key));
    var redoMac = crossPlatform && targetMac && event.ctrlKey && key === 'y' && !event.shiftKey;
    var redoWin = crossPlatform && !targetMac && event.metaKey && key === 'z' && event.shiftKey;
    if (!commonEdit && !redoMac && !redoWin) { return false; }
    if (event.metaKey && state.platform.os === 'windows' && viewerMac) {
      markDeferredMetaUsed();
    }
    if (key === 'v' && !event.shiftKey && caps.clipboard_write && !state.readonly) {
      event.preventDefault();
      if (!event.repeat) { clipboard.paste(function () { return editShortcutKeys('v'); }); }
      return true;
    }
    if ((key === 'c' || key === 'x') && !event.shiftKey && caps.clipboard_read && !event.repeat) {
      clipboard.copiedRemote();
    }
    var needsMapping = targetMac ? event.ctrlKey : event.metaKey;
    if (needsMapping) {
      event.preventDefault();
      if (!event.repeat) { sendInputs(editShortcutKeys(redoMac ? 'z' : redoWin ? 'y' : key, redoMac ? true : redoWin ? false : undefined)); }
      return true;
    }
    return false;
  }

  function editShortcutKeys(letter, shift) {
    var mac = state.platform.os === 'macos';
    return remapShortcutKeys({layout: letter}, mac ? [4, 30] : [18, 33],
      mac ? [18, 33] : [4, 30], shift);
  }
  function markDeferredMetaUsed() {
    pressedKeyboard.forEach(function (held) { if (held.deferred) { held.usedForEdit = true; } });
  }
  function remapShortcutKeys(key, source, target, shift) {
    var held = Array.from(pressedKeyboard.values()).filter(function (key) { return !key.deferred; })
      .map(function (key) { return key.control; });
    var wrong = source.filter(function (key) { return held.includes(key); });
    var temporary = target.length && !target.some(function (key) { return held.includes(key); });
    var heldShift = [25, 31].filter(function (key) { return held.includes(key); });
    if (shift === false) { wrong = wrong.concat(heldShift); }
    var temporaryShift = shift === true && !heldShift.length;
    function control(key, down) { return {type: 'key', control: key, down: down}; }
    var events = wrong.map(function (key) { return control(key, false); });
    if (temporary) { events.push(control(target[0], true)); }
    if (temporaryShift) { events.push(control(25, true)); }
    events.push(Object.assign({type: 'key', down: true}, key), Object.assign({type: 'key', down: false}, key));
    if (temporary) { events.push(control(target[0], false)); }
    if (temporaryShift) { events.push(control(25, false)); }
    return events.concat(wrong.map(function (key) { return control(key, true); }));
  }

  // 键盘事件走与鼠标相同的 input 端点，但字段名不同：服务端按 `control`/`layout`/`text` 区分。
  function sendKey(payload) {
    if (!state.sessionId || state.readonly) { return Promise.resolve(); }
    return sendInput({type: 'key', ...payload});
  }



  el('login-form').addEventListener('submit', function (event) {
    event.preventDefault();
    var credential = el('credential').value;
    if (credential.length < 6) { el('login-error').textContent = '密钥至少 6 个字符'; return; }
    login(credential).catch(function () {});
  });
  // 脚本完成初始化后才允许提交，避免资源未就绪时触发表单的默认导航。
  el('login-form').dataset.ready = '1';
  el('login-form').querySelector('button[type=submit]').disabled = false;
  el('logout').addEventListener('click', function () { logout().catch(function () {}); });

  var accessRenewalTimer;
  var accessRenewalGeneration = 0;
  function stopAccessRenewal() {
    accessRenewalGeneration += 1;
    clearTimeout(accessRenewalTimer);
  }
  function scheduleAccessRenewal(info) {
    saveRefreshProof(info);
    clearTimeout(accessRenewalTimer);
    var generation = accessRenewalGeneration;
    var delay = Math.max(1000, Math.min(connectorAccess ? 120000 : 300000, (Date.parse(info.expires_at) - Date.now()) / 2));
    const current = () => connectionWanted && state.csrf && generation === accessRenewalGeneration;
    accessRenewalTimer = setTimeout(function () {
      if (!current()) { return; }
      request('POST', access + '/session/renew/').then(function (renewed) {
        if (current()) { scheduleAccessRenewal(renewed); }
      }).catch(function (error) {
        if (!current()) { return; }
        say('访问续期失败：' + error.message, true);
        accessRenewalTimer = setTimeout(function () {
          if (generation === accessRenewalGeneration) { scheduleAccessRenewal(info); }
        }, 10000);
      });
    }, delay);
  }
  function afterLogin(info) {
    if (!info.accessInstance) { throw new Error('服务器缺少访问会话实例标识，请更新服务端'); }
    state.accessInstance = info.accessInstance;
    state.controlAllowed = (info.scopes || []).includes('input.pointer') && (info.scopes || []).includes('input.keyboard');
    state.filesAllowed = (info.scopes || []).includes('files.read') && (info.scopes || []).includes('files.write');
    showLogin(false);
    connectionWanted = true;
    stopAccessRenewal();
    scheduleAccessRenewal(info);
    revealToolbar();
    restartConnection();
    return Promise.resolve();
  }
  function updateReadonlyControl() {
    var caps = state.capabilities || {};
    var canInput = state.controlAllowed && (!!caps.pointer || !!caps.keyboard);
    el('mode').disabled = !canInput;
    // worker 切换时能力会暂时不可用；不能因此覆盖用户选择的控制/只看意图。
    el('mode').value = canInput ? state.viewerMode : 'view';
    state.readonly = el('mode').value === 'view' || !canInput;
    ['audio', 'privacy', 'files', 'chat'].forEach(function (id) { el(id).disabled = !state.sessionId || state.readonly || state.modePending; });
    extensions.updateAvailability();
    if (state.filesAllowed === false) { el('files').disabled = true; el('file-panel').hidden = true; }
    if (state.readonly) { clipboard.stop(); chat.stop(); el('file-panel').hidden = true; el('chat-panel').hidden = true; }
    document.body.classList.toggle('view-only', state.readonly);
    if (window[productId + '-desk-diagnostics']) { window[productId + '-desk-diagnostics'].readOnly = state.readonly; }
    updateKeyboardLock();
  }

  if (invitationCredential) {
    var invitationInput = invitationCredential;
    invitationCredential = '';
    login(invitationInput).catch(function () {});
  } else { loadSession().then(function (info) {
    if (!info) {
      var proof = readRefreshProof();
      if (proof) { return login(proof).catch(function () { clearRefreshProof(); }); }
      showLogin(true); return;
    }
    return afterLogin(info);
  }).catch(function (error) {
    if (transportRecoveryPending) { return; }
    el('login-error').textContent = error.message;
    showLogin(true);
  }); }
}());
