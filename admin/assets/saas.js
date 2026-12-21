import { t, getLanguage, setLanguage, translateStatic, serverMessage } from './saas_i18n.js?v=20261019-2';
const $ = document.getElementById.bind(document);
const encoder = new TextEncoder();
const productId = document.documentElement.dataset.productId;
const quickHistoryKey = `${productId}/quick-history`;
const productName = document.documentElement.dataset.productName;
if (!productName) throw new Error("Missing product name from product.json");
let summary = null;
let devicesBusy = false, page = 'assist', remarkDevice = null;
let remarkAccount = '';
let toastTimer = 0;
let desktopAccount = null, desktopCommandBusy = false;
let summaryRequest = null;
let androidAccountRequest = false;
const pageTitles = { assist: '远程协助', devices: '设备', about: '关于', permissions: '权限与设置' };
let lastUpdate = null;
let aboutRequest = null;
const androidRequests = new Map();
const androidNamespace = `${productId}-android`;
if (window[androidNamespace]) {
  document.documentElement.classList.add('android-shell');
  window[`${androidNamespace}-resume`] = () => { refreshAndroidPermissions(); void refreshSummary(); };
  window[`${androidNamespace}-show-password`] = () => displayPassword(true);
  window[`${androidNamespace}-hide-password`] = () => displayPassword(false);
  $('authorization-link').addEventListener('click', event => {
    event.preventDefault();
    if (!$('authorization-link').hidden) openViewer($('authorization-link').href);
  });
}
window[`${androidNamespace}-reply`] = function (id, data, ok) {
  const pending = androidRequests.get(id);
  if (!pending) return;
  androidRequests.delete(id); clearTimeout(pending.timer);
  if (ok) pending.resolve(data);
  else pending.reject(new Error(t('无法连接本机服务，请稍后重试。')));
};

function openViewer(url) {
  if (window[androidNamespace]) window[androidNamespace].openExternal(url);
  else window.open(url, '_blank', 'noopener,noreferrer');
}

// 中文注释：统一显示操作结果，不把账号凭据或服务端原始响应写入页面。
function toast(message) {
  $('toast').textContent = serverMessage(message); $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, 3200);
}
// 中文注释：定时隐藏轻量提示。
function hideToast() { $('toast').hidden = true; }
// 中文注释：显示可恢复错误，摘要轮询成功后清除本机网络错误。
function showError(error) { $('error').textContent = serverMessage(error.message) || t('操作失败，请重试。'); $('error').hidden = false; }
// 中文注释：请求本机管理 API，标识真实管理页以读取长期密码，并限制超时与重定向。
async function localApi(path, body, method = body === undefined ? 'GET' : 'POST') {
  if (window[androidNamespace]) {
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { androidRequests.delete(id); reject(new Error(t('本机服务请求超时，请稍后重试。'))); }, 18000);
      androidRequests.set(id, { resolve, reject, timer });
      window[androidNamespace].request(id, method, path, JSON.stringify(body ?? null));
    });
  }
  const controller = new AbortController(), timeout = setTimeout(abortRequest, 18000);
  // 中文注释：请求超时后释放连接，避免按钮永久等待。
  function abortRequest() { controller.abort(); }
  try {
    const response = await fetch(path, { method, cache: 'no-store', redirect: 'error', signal: controller.signal,
      headers: { 'Content-Type': 'application/json', 'x-connector-admin-page': '1' },
      body: body === undefined ? undefined : JSON.stringify(body) });
    if (!response.ok) { const message = path === '/api/admin/saas/desktop' ? (await response.text()).slice(0, 1024) : ''; throw new Error(message && !message.trim().startsWith('<') ? serverMessage(message) : t('本机服务请求失败（{status}），请重试。', { status: response.status })); }
    return await response.json();
  } catch (error) {
    if (controller.signal.aborted) throw new Error(t('本机服务请求超时，请稍后重试。'));
    if (error instanceof TypeError) throw new Error(t('无法连接本机服务，请稍后重试。'));
    throw error;
  } finally { clearTimeout(timeout); }
}
// 中文注释：切换页签保留输入状态，安卓权限页独立于账号登录。
function switchPage(next) {
  page = next;
  for (const name of Object.keys(pageTitles)) {
    $(name + '-page').hidden = name !== next;
    $('nav-' + name).classList.toggle('active', name === next);
    if (name === next) $('nav-' + name).setAttribute('aria-current', 'page'); else $('nav-' + name).removeAttribute('aria-current');
  }
  $('page-title').textContent = t(pageTitles[next]);
  if (next === 'devices') void refreshDevices();

  if (next === 'permissions') refreshAndroidPermissions();
}
// 中文注释：读取真实系统状态，旧版宿主缺少接口时提示升级。
function refreshAndroidPermissions() {
  const bridge = window[androidNamespace];
  $('nav-permissions').hidden = !bridge;
  if (!bridge) return;
  const sharing = bridge.isScreenCaptureRunning();
  $('android-permission-toolbar').hidden = false;
  setText('permission-capture', sharing ? t('停止共享') : t('开启录屏'));
  setText('capture-hint', t('开启录屏后，请在系统页面确认授权。'));
  if (typeof bridge.requestNotifications === 'function') setText('permission-notification', t('通知设置'));
  if (page === 'permissions' && !document.hidden) {
    setText('capture-state', !sharing ? t('尚未开启录屏') :
      bridge.isCaptureFrameReady() ? t('正在共享屏幕') : t('录屏已授权，等待首帧。'));
  }
  for (const [id, method, yes, no] of [
    ['accessibility-state', 'isAccessibilityReady', t('已开启远程操作'), t('尚未开启无障碍输入服务')],
    ['battery-state', 'isIgnoringBatteryOptimizations', t('已忽略电池优化'), t('仍受电池优化限制')],
    ['notification-state', 'canPostNotifications', t('已允许通知'), t('尚未允许通知')]
  ]) {
    try { setText(id, typeof bridge[method] === 'function' ? (bridge[method]() ? yes : no) : t('请更新应用以查看此状态')); }
    catch (_) { setText(id, t('暂时无法读取，请重试')); }
  }
}
function setText(id, value) {
  const node = $(id);
  if (node.textContent !== value) node.textContent = value;
}
// 中文注释：统一调用宿主权限入口，缺失接口时给出升级提示。
function invokeAndroid(method) {
  try {
    const bridge = window[androidNamespace];
    if (!bridge || typeof bridge[method] !== 'function') { toast('当前应用不支持此入口，请更新应用。'); return false; }
    bridge[method](); return true;
  } catch (_) { toast('无法打开系统授权，请重试。'); return false; }
}
function displayPassword(visible) {
  $('password').type = visible ? 'text' : 'password';
  const button = $('password-visibility');
  button.setAttribute('aria-pressed', String(visible));
  button.setAttribute('aria-label', visible ? t('隐藏密码') : t('显示密码'));
  button.title = visible ? t('隐藏密码') : t('显示密码');
  if (!visible) window[androidNamespace]?.protectVisiblePassword(false);
}
// 中文注释：账号状态完全来自 Server，浏览器不保存或恢复任何登录令牌。
// 中文注释：账号状态来自 Server；悬浮提示展示完整账号及对应操作，与 Qt 账号入口保持一致。
function renderState(message) {
  const state = desktopAccount?.state || 'unavailable', hasAccount = !!desktopAccount?.has_account;
  const waiting = state === 'waiting_browser', pending = state === 'logout_pending';
  const account = $('account-name');
  account.textContent = pending ? t('正在退出登录…') : hasAccount ? desktopAccount.display_name || t('已登录') : waiting ? t('等待登录完成…') : state === 'unavailable' ? t('正在连接客户端…') : t('未登录');
  const canLogin = ['logged_out', 'login_required', 'error'].includes(state);
  account.disabled = desktopCommandBusy || pending || (!hasAccount && !waiting && !canLogin);
  const hint = account.disabled ? t('账号操作进行中，请稍候。') : hasAccount ? t('点击退出登录') : waiting ? t('点击取消登录') : t('点击登录');
  account.title = hasAccount ? (desktopAccount.display_name || t('已登录')) + '\n' + hint : hint;
  account.setAttribute('aria-label', account.textContent + '，' + hint);
  $('refresh-devices').disabled = !hasAccount || state !== 'logged_in' || devicesBusy || desktopCommandBusy;
  const states = { logged_out: t('仅限局域网访问 · 登录后启用互联网远程协助'), login_required: t('登录已失效，请重新登录。'), waiting_browser: t('请在浏览器完成登录，登录完成后所有界面将同步更新。'), opening_browser: t('正在准备登录…'), restoring: t('正在恢复账号授权…'), applying_host: t('正在更新本机授权…'), logout_pending: t('正在退出登录，等待服务器确认…'), waiting_network: t('正在恢复账号连接，请稍候…'), unavailable: t('正在连接本机服务…'), error: t('账号操作失败，请重试。') };
  if (window[androidNamespace]) states.logged_out = t('未授权设备 · 点击登录开启远程协助');
  const status = state === 'logged_in' ? loggedInStatus() : states[state] || t('正在同步账号状态…');
  const detail = state === 'logged_in' ? '' : serverMessage(message || desktopAccount?.message);
  $('login-state').textContent = detail ? status + '\n' + detail : status;
  $('cancel-login').disabled = desktopCommandBusy;
  if (waiting && desktopAccount.authorization_url) {
    try {
      const url = new URL(desktopAccount.authorization_url);
      if (url.origin !== summary.configuredRepeaterOrigin || url.pathname !== summary.configuredLoginPath || !url.searchParams.get('transaction_id') || url.username || url.password || url.hash) throw new Error(t('无效登录地址'));
      $('authorization-link').href = url.href; $('authorization-link').hidden = false;
      $('login-instructions').textContent = t('请完成当前登录请求，所有管理界面共用此登录。');
      if (!$('login-dialog').open) $('login-dialog').showModal();
    } catch (_) { $('authorization-link').hidden = true; }
  } else if ($('login-dialog').open) $('login-dialog').close();
}
// 中文注释：与 Qt 一致优先显示协助总开关，再根据 Server 摘要显示中继禁用、连接中或已连接，不用登录状态猜测连接成功。
function loggedInStatus() {
  if (summary?.saasDesktopManaged) return desktopAccount?.server_connected ? t('已登录 · 服务器已连接') : t('已登录 · 正在连接服务器');
  if (summary?.remoteAccessEnabled === false) return t('已登录 · 远程协助已关闭');
  if (!summary?.repeater?.enabled) return t('已登录 · 服务器未连接');
  return summary.repeater.controlConnected ? t('已登录 · 服务器已连接') : t('已登录 · 正在连接服务器');
}
// 中文注释：以本机当前有效会话选择账号来源，浏览器保存的旧账号不能覆盖托盘当前登录。
function useDesktopAccount() { return !!summary?.saasLoginMode; }
// 中文注释：直接读取 Server 唯一账号快照，不读取或恢复浏览器旧凭据。
async function refreshDesktopAccount() {
  const previous = desktopAccount;
  try {
    const snapshot = await localApi('/api/admin/saas/desktop');
    if (snapshot.device_id !== summary.saasDeviceId) throw new Error(t('本机身份已改变。'));
    snapshot.devices = JSON.parse(snapshot.devices_json || '[]');
    if (!Array.isArray(snapshot.devices)) throw new Error(t('设备目录响应无效。'));
    if (window[androidNamespace] && JSON.stringify(previous) === JSON.stringify(snapshot)) return false;
    desktopAccount = snapshot;
    if (page === 'devices' && !devicesBusy && !desktopCommandBusy) renderDevices(snapshot.devices);
    return true;
  } catch (_) {
    if (window[androidNamespace] && !previous) return false;
    desktopAccount = null;
    if (summary?.saasDesktopManaged && page === 'devices') emptyDevices(t('客户端连接中断，正在重试…'));
    return true;
  }
}
// 中文注释：账号及设备操作均交给 Server，登录退出允许身份变化，其它操作严格核对原账号。
async function desktopCommand(action, device, remark) {
  if (desktopCommandBusy || !desktopAccount) throw new Error(t('客户端正在同步账号，请稍后重试。'));
  desktopCommandBusy = true; renderState();
  const requestId = crypto.randomUUID(), accountId = desktopAccount.account_id, instanceId = desktopAccount.instance_id;
  const accountAction = ['login', 'logout', 'cancel_login'].includes(action);
  try {
    await localApi('/api/admin/saas/desktop', { request_id: requestId, action, target_id: device?.device_id || '', remark: remark || '', instance_id: desktopAccount.instance_id, account_epoch: desktopAccount.account_epoch, account_id: desktopAccount.account_id, session_id: desktopAccount.session_id, device_id: desktopAccount.device_id });
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      if (desktopAccount && desktopAccount.instance_id !== instanceId) throw new Error(t('本机服务已重启，请检查当前账号状态。'));
      const result = await localApi('/api/admin/saas/desktop/result?request_id=' + encodeURIComponent(requestId));
      if (result.request_id === requestId) {
        if (!result.success) throw new Error(serverMessage(result.message) || t('客户端操作失败，请重试。'));
        await refreshSummary();
        if (!desktopAccount || (!accountAction && desktopAccount.account_id !== accountId)) throw new Error(t('账号已变化，请刷新设备列表。'));
        return;
      }
      // 中文注释：让出事件循环等待托盘完成操作，页面仍可响应其它输入。
      await new Promise(function waitForDesktop(resolve) { setTimeout(resolve, 500); });
    }
    throw new Error(t('等待客户端操作超时，请确认客户端正在运行后刷新列表。'));
  } finally { desktopCommandBusy = false; renderState(); }
}
// 中文注释：复用进行中的升级状态请求；关于页与导航红点共用快照，慢网络下不积压重复轮询。
async function refreshAbout() {
  if (summary?.saasDesktopManaged) { renderAbout(); return; }
  if (aboutRequest) return aboutRequest;
  // 中文注释：请求完成后同步快照并释放占用，失败保留之前已确认的更新提示。
  aboutRequest = (async function loadAbout() {
    try {
      lastUpdate = await localApi('/api/admin/saas/update/controller');
      renderAbout();
    } finally { aboutRequest = null; }
  })();
  return aboutRequest;
}
// 中文注释：仅在 Server 本次在线确认有效更新后提示，启动恢复的缓存和商店入口不触发红点。
function renderAbout() {
  const update = lastUpdate;
  $('about-product').textContent = t('{product}远程控制');
  $('about-version').textContent = t('当前版本：{version}', { version: update?.current_version || summary?.version || '—' });
  const managed = summary?.saasDesktopManaged;
  const check = $('check-updates');
  check.disabled = !!check.dataset.busy || !!update?.busy || (managed ? !summary.canCheckUpdates : !update);
  const store = managed || update?.install_mode === 'store';
  const automatic = $('update-automatic').closest('label');
  automatic.hidden = !update || store;
  automatic.nextElementSibling.hidden = !!store;
  const availableVersion = String(update?.available_version || '');
  const currentVersion = String(update?.current_version || '');
  const differentVersion = /^\d+\.\d+\.\d+\.\d+$/.test(availableVersion) &&
    /^\d+\.\d+\.\d+\.\d+$/.test(currentVersion) &&
    availableVersion.split('.').map(Number).join('.') !== currentVersion.split('.').map(Number).join('.');
  const hasUpdate = update?.update_available === true && !['idle', 'up_to_date', 'installed'].includes(update.state) && differentVersion;
  const download = $('download-update');
  download.hidden = !managed || !summary.canDownloadUpdates || !hasUpdate;
  download.disabled = !!update?.busy;
  download.textContent = t(({ verified: '保存更新包', saved: '重新下载并校验' })[update?.state] || '下载并校验');
  $('nav-about').classList.toggle('has-update', hasUpdate);
  $('about-update-dot').hidden = !hasUpdate;
  if (!update) {
    $('about-update-state').textContent = $('update-notes').textContent = '';
    $('install-update').hidden = $('update-progress').hidden = true;
    return;
  }
  $('about-update-state').textContent = (update.state === 'installed' ? t('更新安装成功。') : serverMessage(update.message)) || t(update.install_mode === 'store' ? '请通过应用商店检查更新。' : '自动检查将在后台运行。');
  if (summary?.saasDesktopManaged && hasUpdate) $('about-update-state').textContent += ` (${availableVersion})`;
  $('update-automatic').checked = !!update.automatic_download;
  $('install-update').hidden = store || !update.ready; $('install-update').disabled = !!update.busy;
  const total = Number(update.total_bytes || 0);
  $('update-progress').hidden = update.state !== 'downloading';
  $('update-progress').value = total > 0 ? Number(update.downloaded_bytes || 0) * 100 / total : 0;
  $('update-notes').textContent = Array.isArray(update.release_notes) ? update.release_notes.join('\n') : '';
}
// 中文注释：升级命令只描述动作或用户确认，不向 Server 指定安装包文件路径。
async function submitUpdate(action, fields = {}) {
  await localApi('/api/admin/saas/desktop', { request_id: crypto.randomUUID(), action, ...fields });
  await refreshAbout();
}
// 中文注释：复用进行中的摘要请求，避免慢网络下多个轮询并发积压。
function refreshSummary() {
  if (summaryRequest) return summaryRequest;
  summaryRequest = loadSummary().finally(clearSummaryRequest);
  return summaryRequest;
}
// 中文注释：摘要请求结束后允许下一次轮询。
function clearSummaryRequest() { summaryRequest = null; }
// 中文注释：轮询摘要时保留密码草稿与进行中的开关选择，远程协助关闭时禁用邀请复制。
let savingLocalSettings = false;
let passwordDraft = false;
function disableSettingsActions(disabled) {
  for (const id of ['local-protocols', 'save-password', 'remote-access']) $(id).disabled = disabled;
}
async function refreshLocalSettings() {
  if (savingLocalSettings) return;
  let settings;
  try { settings = await localApi('/api/admin/local-settings'); } catch { settings = null; }
  if (savingLocalSettings) return;
  $('password').disabled = !settings;
  disableSettingsActions(!settings);
  $('local-settings-status').textContent = settings ? '' : t('本机服务设置不可用');
  if (settings && summary) {
    if (!passwordDraft && document.activeElement !== $('password')) $('password').value = settings.password || '';
    summary.remoteAccessEnabled = settings.remote_enabled && ['desk', 'ssh', 'rdp', 'vnc'].some(protocol => !settings.disabled.includes(protocol));
    $('remote-access').checked = settings.remote_enabled;
  }
  if (settings) for (const input of $('local-protocols').querySelectorAll('[data-protocol]')) {
    input.checked = !settings.disabled.includes(input.dataset.protocol);
  }
}
async function loadSummary() {
  summary = await localApi('/api/admin/summary');
  await refreshLocalSettings();
  await refreshDesktopAccount(); renderState(); renderAbout();
  updateSessionControls();
}
function updateSessionControls() {
  summary.sessionId = desktopAccount?.session_code || '';
  setText('session-code', summary.sessionId || t('登录后获取'));
  $('quick-connect').disabled = !summary.viewerBase;
  if (!$('copy-invitation').dataset.busy) $('copy-invitation').disabled = !summary.remoteAccessEnabled || !summary.lanViewerBase && !summary.sessionId;
}
// 中文注释：双方都有稳定设备 ID 时只按 ID 识别本机，避免旧会话码复用导致其他设备误判为本机。
function isSelf(device) {
  const localId = desktopAccount?.device_id || summary?.saasDeviceId;
  if (device.device_id && localId) return device.device_id === localId;
  return !!device.session_code && [summary?.sessionId, summary?.repeater?.sessionId].includes(device.session_code);
}
// 中文注释：本机无论在线离线均排首位，其余设备在线优先。
function devicePriority(device) { return isSelf(device) ? 0 : device.online ? 1 : 2; }
function deviceAccountKey() {
  const account = desktopAccount;
  return account?.has_account && account.state === 'logged_in'
    ? JSON.stringify([account.instance_id, account.account_epoch, account.account_id, account.session_id]) : '';
}
function deviceProtocols(device) {
  return device.online && Array.isArray(device.capabilities)
    ? ['desk', 'ssh', 'rdp', 'vnc'].filter(protocol => device.capabilities.includes(protocol)) : [];
}
function canConnectDevice(device) {
  return !!(deviceAccountKey() && summary?.viewerBase && !isSelf(device) && /^[1-9]\d{8}$/.test(device.session_code) && deviceProtocols(device).length);
}
// 中文注释：旧版本机备注仅作为编辑候选，按主节点、账号和设备隔离，不自动上传。
function remarkKey(device) { return `${productId}/remarks/` + JSON.stringify([summary?.configuredRepeaterOrigin, desktopAccount?.account_id, device.device_id]); }
// 中文注释：本地设置不可用时仍允许正常远控，存储操作由调用方报告错误。
function readSetting(key, fallback = '') { try { return localStorage.getItem(key) || fallback; } catch (_) { return fallback; } }
// 中文注释：按设备身份复用未变化的 DOM 行，只替换真实变化的行，保留文本选择、按钮焦点和安全的纯文本渲染。
function renderDevices(items) {
  const list = $('device-list');
  const previous = new Map(Array.from(list.children, row => [row.dataset.deviceKey, row]));
  const focused = document.activeElement, focusedRow = focused?.closest('.device-row');
  const focusKey = focusedRow?.dataset.deviceKey;
  const focusButton = focusedRow ? Array.from(focusedRow.querySelectorAll('button')).indexOf(focused) : -1;
  const rows = [];
  if (useDesktopAccount() && !desktopAccount?.has_account) { emptyDevices(t('登录后查看当前账号的全部设备。')); return; }
  if (!items.length) { emptyDevices(desktopAccount?.has_account ? t('当前账号还没有绑定设备。') : t('登录后查看当前账号的全部设备。')); return; }
  const sorted = items.map(indexDevice).sort(compareDevices);
  // 中文注释：记录原始序号，使本机、在线及离线分组内保持服务端顺序。
  function indexDevice(device, index) { return { device, index }; }
  // 中文注释：本机优先，其余在线优先，同组按服务器原顺序展示。
  function compareDevices(a, b) { return devicePriority(a.device) - devicePriority(b.device) || a.index - b.index; }
  const accountKey = deviceAccountKey();
  for (const { device, index } of sorted) {
    const key = device.device_id ? 'id:' + device.device_id : 'index:' + index;
    const renderKey = JSON.stringify([getLanguage(), accountKey, desktopAccount?.device_id, summary?.saasDeviceId, summary?.sessionId, summary?.repeater?.sessionId, summary?.viewerBase, device]);
    const existing = previous.get(key);
    if (existing?._deviceRenderKey === renderKey) { rows.push(existing); continue; }
    const row = document.createElement('div'); row.className = 'device-row'; row.dataset.deviceKey = key; row._deviceRenderKey = renderKey;
    const info = document.createElement('div'); info.className = 'device-info';
    for (const [text, className] of [[device.remark || '', 'device-remark'], [device.display_name || t('未命名设备'), 'device-name'],
      [[device.platform, device.session_code, isSelf(device) ? t('· 本机') : ''].filter(Boolean).join(' '), 'device-detail']]) {
      if (text) { const line = document.createElement('span'); line.className = className; line.textContent = text; info.append(line); }
    }
    const protocols = deviceProtocols(device);
    if (protocols.length) {
      const methods = document.createElement('span');
      methods.className = 'device-detail';
      methods.textContent = protocols.map(protocol => protocol.toUpperCase()).join(' / ');
      info.append(methods);
    }
    const badge = document.createElement('span'); badge.className = 'badge' + (device.online ? ' online' : ''); badge.textContent = device.online ? t('在线') : t('离线');
    const connect = document.createElement('button'); connect.textContent = t('连接'); connect.className = 'primary'; connect.disabled = !canConnectDevice(device);
    connect.title = isSelf(device) ? t('不能从本机远程连接自身。') : !device.online ? t('设备离线') : connect.disabled ? t('没有可用的连接方式。') : t('连接此设备');
    // 中文注释：按钮与双击都走点击时的本机身份检查。
    connect.onclick = function connectDevice() { void perform(connect, connectTarget); };
    // 中文注释：双击行可连接，按钮双击不额外触发远控。
    row.ondblclick = function doubleClickDevice(event) { if (!event.target.closest('button') && !connect.disabled) void perform(connect, connectTarget); };
    // 中文注释：连接失败通过页面错误提示反馈，避免未处理的异步异常。
    async function connectTarget() { await openQuick(device.session_code, device, accountKey); }
    const canEdit = !!accountKey && /^[A-Za-z0-9_-][A-Za-z0-9._~-]{0,127}$/.test(device.device_id || '');
    const remark = document.createElement('button'); remark.textContent = t('修改备注'); remark.disabled = !canEdit;
    // 中文注释：优先编辑云端备注，旧版本机备注仅在用户保存确认后上传。
    remark.onclick = function editRemark() {
      remarkDevice = device; remarkAccount = accountKey; $('remark-label').textContent = t('{name}的备注', { name: device.display_name || t('设备') });
      $('remark-input').value = device.remark || readSetting(remarkKey(device)); $('remark-dialog').showModal(); $('remark-input').focus();
    };
    const remove = document.createElement('button'); remove.textContent = t('删除设备'); remove.className = 'device-delete'; remove.disabled = !canEdit || isSelf(device);
    // 中文注释：所有删除操作均先确认，在线设备解绑将撤销登录并断开会话。
    remove.onclick = function deleteDevice() { void perform(remove, confirmDelete); };
    // 中文注释：按点击时的设备身份提交解绑，取消不发送请求。
    async function confirmDelete() {
      const name = device.display_name || t('设备');
      if (!window.confirm(device.online ? t('删除 {name}？该设备在线，删除会退出登录并断开远程会话。', { name }) : t('删除 {name}？该设备将从账号解绑，重新登录后才能再次出现。', { name }))) return;
      await mutateDevice(device, 'DELETE', accountKey); toast('设备已删除。');
    }
    row.append(info, badge, connect, remark, remove); rows.push(row);
  }
  const desired = new Set(rows);
  for (const row of Array.from(list.children)) if (!desired.has(row)) row.remove();
  for (let index = 0; index < rows.length; index++) if (list.children[index] !== rows[index]) list.insertBefore(rows[index], list.children[index] || null);
  if (focusKey && focusButton >= 0 && !list.contains(document.activeElement)) {
    const button = rows.find(row => row.dataset.deviceKey === focusKey)?.querySelectorAll('button')[focusButton];
    if (button && !button.disabled) button.focus({ preventScroll: true });
  }
}
// 中文注释：展示无设备、未登录或网络错误状态，不填充演示设备。
function emptyDevices(message) {
  const list = $('device-list');
  if (list.children.length === 1 && list.firstElementChild.className === 'empty-state' && list.firstElementChild.textContent === message) return;
  const text = document.createElement('p'); text.className = 'empty-state'; text.textContent = message; list.replaceChildren(text);
}
// 中文注释：目录分页和身份检查由 Server 完成，界面仅请求刷新并显示同一份完整快照。
async function refreshDevices() {
  if (devicesBusy || desktopCommandBusy) return;
  if (!desktopAccount?.has_account || desktopAccount.state !== 'logged_in') { emptyDevices(t('登录后查看当前账号的全部设备。')); return; }
  devicesBusy = true; renderState();
  try { await desktopCommand('refresh'); renderDevices(desktopAccount.devices); }
  catch (error) { showError(error); }
  finally { devicesBusy = false; renderState(); }
}
// 中文注释：设备变更通过 Server 唯一账号完成，网页不持有 Bearer 或私钥。
async function mutateDevice(device, method, accountKey, body = {}) {
  if (!accountKey || accountKey !== deviceAccountKey()) throw new Error(t('账号已变化，请刷新设备列表。'));
  await desktopCommand(method === 'PATCH' ? 'remark' : 'delete', device, body.remark);
  renderDevices(desktopAccount.devices);
}
// 中文注释：登录、退出和取消全部提交到 Server，用户确认只发生在界面。
async function activateAccount() {
  await refreshDesktopAccount();
  if (!desktopAccount) throw new Error(t('账号服务尚未就绪，请稍后重试。'));
  const waiting = desktopAccount.state === 'waiting_browser';
  if (desktopAccount.has_account || waiting) {
    if (!window.confirm(waiting ? t('取消当前登录请求？所有管理界面将同步取消。') : t('退出账号 {name}？所有管理界面将同步退出。', { name: desktopAccount.display_name || '' }))) return;
    await desktopCommand(waiting ? 'cancel_login' : 'logout');
  } else {
    await desktopCommand('login');
    if (desktopAccount?.authorization_url) openViewer(desktopAccount.authorization_url);
  }
}
// 中文注释：可见设备页周期刷新，账号续期本身由 Server 持续执行。
async function pollAccountState() {
  if (desktopAccount?.has_account && desktopAccount.state === 'logged_in' && !document.hidden && page === 'devices') {
    await refreshDevices();
  }
}
// 中文注释：快速连接校验地址并拒绝自身连接，使用登录账号名作为发送者，保留历史。
async function openQuick(raw, device, accountKey) {
  let value = String(raw || '').trim(); if (!value) throw new Error(t('请输入IP或会话码。'));
  if (t(value) === t('清空历史记录')) { localStorage.removeItem(quickHistoryKey); $('quick-target').value = ''; renderHistory(); toast('连接历史已清空。'); return; }
  await refreshSummary();
  let protocol = 'desk';
  if (device) {
    if (!accountKey || accountKey !== deviceAccountKey()) throw new Error(t('账号已变化，请刷新设备列表。'));
    const current = desktopAccount.devices.find(item => item.device_id === device.device_id);
    if (!current || !canConnectDevice(current)) throw new Error(t('没有可用的连接方式。'));
    value = current.session_code;
    protocol = deviceProtocols(current)[0];
  }
  let url;
  if (/^[1-9]\d{8}$/.test(value.replace(/\s/g, ''))) {
    if (!desktopAccount?.has_account) throw new Error(t('请先登录后使用会话码连接。'));
    const code = value.replace(/\s/g, ''); if ([summary.sessionId, summary.repeater?.sessionId].includes(code)) throw new Error(t('不能从本机连接自身。'));
    if (!summary.viewerBase) throw new Error(t('尚未配置中继服务器。'));
    url = new URL(code + '/' + protocol + '/', summary.viewerBase);
  } else {
    if (!/^(?:https:\/\/)?(?:\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::[0-9]{1,5})?\/?$/i.test(value)) throw new Error(t('请输入有效的IP、主机名或会话码；IPv6 请使用方括号。'));
    url = new URL(value.startsWith('https://') ? value : 'https://' + value);
    if (!url.port && !/:\d{1,5}\/?$/.test(value)) url.port = String(summary.httpsPort || 30443);
    url.pathname = new URL('desk/', summary.lanViewerBase || summary.viewerBase).pathname;
    if (url.origin === location.origin) throw new Error(t('不能从本机连接自身。'));
  }
  let history; try { history = JSON.parse(readSetting(quickHistoryKey, '[]')); } catch (_) { history = []; }
  try { localStorage.setItem(quickHistoryKey, JSON.stringify([value, ...(Array.isArray(history) ? history : []).filter(otherTarget)].slice(0, 12))); } catch (_) { /* 中文注释：历史保存失败不阻止本次连接。 */ }
  // 中文注释：去掉重复历史项，最新目标排在前面。
  function otherTarget(item) { return item !== value; }
  // 中文注释：普通连接优先用当前登录账号作为远程发送者名称。
  const sender = desktopAccount?.has_account ? desktopAccount.display_name || '' : '';
  if (sender) url.searchParams.set('sender', sender);
  renderHistory(); openViewer(url.href);
}
// 中文注释：历史目标通过 option 文本安全写入，不执行用户输入。
function renderHistory() {
  let history; try { history = JSON.parse(readSetting(quickHistoryKey, '[]')); } catch (_) { history = []; }
  $('quick-history').replaceChildren();
  for (const target of Array.isArray(history) ? history : []) { const option = document.createElement('option'); option.value = target; $('quick-history').append(option); }
  if (Array.isArray(history) && history.length) { const clear = document.createElement('option'); clear.value = t('清空历史记录'); $('quick-history').append(clear); }
}
// 中文注释：复制前回读远程协助开关，邀请生成后再次检查，关闭时不生成邀请或写入剪贴板。
async function copyInvitation() {
  await refreshSummary();
  if (summary?.remoteAccessEnabled === false || !$('remote-access').checked) throw new Error(t('远程协助已关闭'));
  const invitation = await localApi('/api/admin/invitation/create', {});
  const protocols = invitation.protocols;
  const protocol = protocols[0];
  const lines = [productName, ...(summary.sessionId ? [t('会话码：{code}', { code: summary.sessionId })] : []), t('本机IP: {ip}', { ip: summary.localIp || '—' }), t('临时密码：{password}', { password: invitation.temporary_password }), t('有效期至：{time}', { time: new Date(invitation.expires_at).toLocaleString(getLanguage()) })];
  if (protocol) {
    if (summary.lanViewerBase) {
      const url = new URL(protocol + '/', summary.lanViewerBase);
      url.hash = new URLSearchParams({ invite: invitation.token }).toString();
      lines.push(t('局域网访问：{url}', { url: url.href }));
    }
    if (desktopAccount?.has_account && summary.sessionId && summary.viewerBase) {
      const url = new URL(summary.sessionId + '/' + protocol + '/', summary.viewerBase);
      url.hash = new URLSearchParams({ invite: invitation.token }).toString();
      lines.push(t('互联网访问：{url}', { url: url.href }));
    }
    const alternatives = protocols.filter(value => value !== protocol);
    if (alternatives.length) lines.push(t('将{protocol}替换成{protocols}，可切换成其他访问协议。', { protocol, protocols: alternatives.join(getLanguage() === 'en' ? ', ' : '，') }));
  }
  const text = lines.join('\n');
  if (summary?.remoteAccessEnabled === false || !$('remote-access').checked) throw new Error(t('远程协助已关闭'));
  if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
  else { const area = document.createElement('textarea'); area.value = text; area.style.position = 'fixed'; area.style.opacity = '0'; document.body.append(area); area.select(); const copied = document.execCommand('copy'); area.remove(); if (!copied) throw new Error(t('无法访问剪贴板，请检查系统权限。')); }
  toast('邀请信息已复制。');
}
// 中文注释：可变更操作统一防重入并报告失败，操作结束后仍按真实开关状态控制邀请复制。
async function followDownload(status) {
  while (status) {
    lastUpdate = status;
    renderAbout();
    if (!status.busy) return;
    await new Promise(resolve => setTimeout(resolve, 500));
    status = await localApi('/api/admin/saas/update/status');
  }
  throw new Error(t('更新包不可用，请重新检查更新。'));
}
async function downloadUpdate() {
  const update = lastUpdate;
  if (!summary?.canDownloadUpdates || !update?.update_available || update.busy) return;
  const selection = { filename: update.filename, sha256: update.sha256, size_bytes: update.total_bytes };
  lastUpdate = { ...update, busy: true };
  renderAbout();
  try {
    if (update.state !== 'verified') {
      await followDownload(await localApi('/api/admin/saas/update/download', selection));
      return;
    }
    const response = await fetch('/api/admin/saas/update/export', {
      method: 'POST', redirect: 'error', cache: 'no-store', body: JSON.stringify(selection),
      headers: { 'Content-Type': 'application/json', 'x-connector-admin-page': '1' },
    });
    if (!response.ok || response.headers.get('Content-Type') !== 'application/zip') throw new Error();
    const file = await response.blob();
    if (file.size !== update.total_bytes) throw new Error();
    const link = document.createElement('a');
    link.href = URL.createObjectURL(file);
    link.download = update.filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    lastUpdate = { ...update, state: 'saved', busy: false, message: '已请求浏览器保存更新包，请在下载列表中确认。' };
  } catch (_) {
    lastUpdate = { state: 'failed', message: '更新包不可用，请重新检查更新。' };
  } finally { renderAbout(); }
}
async function perform(button, action) {
  if (button.dataset.busy) return; button.dataset.busy = '1'; button.disabled = true; $('error').hidden = true;
  try { await action(); } catch (error) { showError(error); }
  finally {
    delete button.dataset.busy;
    if (button.id === 'check-updates') renderAbout();
    else button.disabled = button.id === 'copy-invitation' && (summary?.remoteAccessEnabled === false || !$('remote-access').checked);
  }
}
// 中文注释：绑定界面交互，所有写操作都调用真实管理接口。
function bindEvents() {
  const download = document.createElement('button');
  download.id = 'download-update'; download.className = 'primary'; download.hidden = true;
  download.onclick = () => { void downloadUpdate(); };
  $('check-updates').after(download);
  // 中文注释：只重译当前界面，保留账号、密码输入、备注内容、页签及后台更新任务。
  $('language-select').onchange = function changeLanguage() { setLanguage(this.value); applyLanguage(); };
  // 中文注释：导航不重新加载账号状态。
  for (const name of Object.keys(pageTitles)) $('nav-' + name).onclick = () => switchPage(name);
  // 中文注释：手动刷新实际服务版本和更新任务状态。
  $('check-updates').onclick = function checkUpdatesClick() { void perform(this, checkUpdates); };
  // 中文注释：商店平台获取发布入口后直接打开系统商店，其他平台继续后台检查和下载。
  async function checkUpdates() {
    if (summary?.saasDesktopManaged) {
      lastUpdate = { current_version: summary.version, busy: true, message: '正在检查更新…' };
      renderAbout();
      try { lastUpdate = await localApi('/api/admin/saas/update/check', {}); }
      catch (error) { lastUpdate = null; throw error; }
      return;
    }
    if (lastUpdate?.install_mode !== 'store') { await submitUpdate('update_check'); return; }
    const requestId = crypto.randomUUID();
    await localApi('/api/admin/saas/desktop', { request_id: requestId, action: 'update_check' });
    for (let attempt = 0; attempt < 40; attempt++) {
      // 中文注释：短时轮询本次检查结果，避免打开旧清单中的商店入口。
      await new Promise(resolve => setTimeout(resolve, 500));
      const result = await localApi('/api/admin/saas/desktop/result?request_id=' + encodeURIComponent(requestId));
      if (result.request_id !== requestId) continue;
      await refreshAbout();
      if (!result.success) throw new Error(result.message || t('无法获取应用商店地址。'));
      if (!lastUpdate.install_url) throw new Error(t('当前平台暂未发布应用商店入口。'));
      window.location.assign(lastUpdate.install_url);
      return;
    }
    throw new Error(t('操作超时，请稍后重试。'));
  }
  // 中文注释：自动检查设置由 Server 保存，失败重新读取真实值。
  $('update-automatic').onchange = function automaticUpdatesClick() { const enabled = this.checked; void perform(this, saveAutomaticUpdates); async function saveAutomaticUpdates() { try { await submitUpdate('update_settings', { automatic_download: enabled }); } finally { await refreshAbout(); } } };
  // 中文注释：安装会断开远程会话，只有明确确认后才提交后台任务。
  $('install-update').onclick = function installUpdateClick() { void perform(this, confirmUpdate); };
  // 中文注释：界面只提交确认，不下载或执行包文件。
  async function confirmUpdate() { if (window.confirm(t(lastUpdate?.install_mode === 'android' ? '将打开 Android 系统安装器，是否继续？' : '安装更新将断开远程会话并重启服务，是否立即更新？'))) await submitUpdate('update_install', { confirmed: true }); }
  // 中文注释：权限入口均由用户点击触发，由宿主在主线程打开系统设置。
  $('permission-refresh').onclick = refreshAndroidPermissions;
  $('permission-app-settings').onclick = () => invokeAndroid('openAppSettings');
  $('permission-notification').onclick = () => invokeAndroid(
    typeof window[androidNamespace]?.requestNotifications === 'function' ? 'requestNotifications' : 'openAppSettings');
  for (const [id, method] of [['permission-capture', 'requestScreenCapture'], ['permission-accessibility', 'openAccessibilitySettings'], ['permission-battery', 'openBatteryOptimizationSettings'], ['permission-background-power', 'openBackgroundPowerSettings']]) {
    // 中文注释：绑定当前权限按钮对应的系统入口。
    $(id).onclick = function openPermission() { invokeAndroid(method); };
  }
  document.addEventListener('visibilitychange', refreshAndroidPermissions);
  window.addEventListener('focus', refreshAndroidPermissions);
  // 中文注释：仅切换显示类型，默认隐藏长期密码。
  $('password').oninput = () => { passwordDraft = true; };
  $('password-visibility').onclick = function togglePassword() {
    const visible = $('password').type === 'password';
    if (visible && window[androidNamespace]) window[androidNamespace].protectVisiblePassword(true);
    else displayPassword(visible);
  };
  // 中文注释：保存成功后才解除编辑保护，失败保留输入。
  async function saveLocalSettings(update) {
    if (savingLocalSettings) return;
    savingLocalSettings = true;
    disableSettingsActions(true);
    try {
      await localApi('/api/admin/local-settings', update);
      if (update.action === 'password') { passwordDraft = false; $('password').blur(); }
      toast(update.action === 'password' ? '密码已保存。' : '远程方式已更新。');
    } catch { toast('保存失败，请重试。'); }
    finally { savingLocalSettings = false; await refreshLocalSettings(); }
  }
  $('save-password').onclick = function () {
    const password = $('password').value;
    if ([...password].length < 6 || /[\s\p{Cc}]/u.test(password)) {
      toast('访问密码至少需要 6 个字符，不能包含空白或控制字符。');
      return;
    }
    void saveLocalSettings({ action: 'password', password });
  };
  for (const input of $('local-protocols').querySelectorAll('[data-protocol]')) {
    input.onchange = () => void saveLocalSettings({ action: 'protocol',
      protocol: input.dataset.protocol, enabled: input.checked });
  }
  $('copy-invitation').onclick = function copyClick() { void perform(this, copyInvitation); };
  // 中文注释：关闭远程协助时立即禁用邀请复制，开关失败从服务端回读恢复真实状态。
  $('remote-access').onchange = function () {
    void saveLocalSettings({ action: 'remote', enabled: this.checked });
  };

  // 中文注释：侧栏账号统一处理登录、确认退出和取消登录。
  $('account-name').onclick = function accountClick() { void perform(this, activateAccount); };
  $('cancel-login').onclick = function cancelLogin() { void perform(this, activateAccount); };
  $('login-dialog').oncancel = function preventImplicitCancel(event) { event.preventDefault(); void perform($('cancel-login'), activateAccount); };
  $('refresh-devices').onclick = function refreshDeviceClick() { void refreshDevices(); };
  // 中文注释：提交快捷目标前避免表单导航，错误留在当前页。
  $('connect-form').onsubmit = function connectSubmit(event) { event.preventDefault(); void perform($('quick-connect'), connectInput); };
  async function connectInput() { await openQuick($('quick-target').value); }
  $('remark-cancel').onclick = function cancelRemark() { $('remark-dialog').close(); };
  // 中文注释：云端保存成功后清除旧本机候选，失败保留编辑内容，按 UTF-8 字节校验长度。
  $('remark-form').onsubmit = function saveRemark(event) { event.preventDefault(); void perform($('remark-save'), commitRemark); };
  // 中文注释：记录提交时的设备，异步期间禁止关闭编辑框造成目标混淆。
  async function commitRemark() {
    const device = remarkDevice, value = $('remark-input').value.trim();
    if (encoder.encode(value).length > 256 || Array.from(value).length > 100) throw new Error(t('备注最多 100 个字符，且不能超过 256 字节。'));
    const key = remarkKey(device); $('remark-cancel').disabled = true;
    try { await mutateDevice(device, 'PATCH', remarkAccount, { remark: value }); try { localStorage.removeItem(key); } catch (_) { /* 中文注释：旧候选清理失败不影响云端保存。 */ } $('remark-dialog').close(); toast('备注已同步。'); }
    finally { $('remark-cancel').disabled = false; }
  }
  // 中文注释：请求进行中阻止 Escape 关闭备注窗口。
  $('remark-dialog').oncancel = function preventRemarkCancel(event) { if ($('remark-save').dataset.busy) event.preventDefault(); };
}
// 中文注释：即刻重译静态标签和缓存状态，不刷新页面、不发账号或设备写入请求。
function applyLanguage() {
  translateStatic(); $('language-select').value = getLanguage();
  $('page-title').textContent = t(pageTitles[page]);
  const passwordTitle = $('password').type === 'password' ? t('显示密码') : t('隐藏密码');
  $('password-visibility').title = passwordTitle; $('password-visibility').setAttribute('aria-label', passwordTitle);
  renderState(); renderAbout(); renderHistory(); refreshAndroidPermissions();
  if (summary && !summary.sessionId) $('session-code').textContent = t('登录后获取');
  if (desktopAccount?.devices && !devicesBusy) renderDevices(desktopAccount.devices);
  else if (!desktopAccount?.has_account) emptyDevices(t('登录后查看当前账号的全部设备。'));
  if (remarkDevice) $('remark-label').textContent = t('{name}的备注', { name: remarkDevice.display_name || t('设备') });
}
// 中文注释：页面只启动 UI 与系统权限轮询，不创建、存储或恢复浏览器账号凭据。
async function initialize() {
  bindEvents(); applyLanguage();
  for (const id of ['check-updates', 'install-update', 'update-automatic']) {
    $(id).disabled = true;
  }
  $('update-automatic').closest('label').hidden = true;
  $('about-update-state').textContent = '';
  try { await refreshSummary(); } catch (error) { showError(error); }
  if (summary?.canDownloadUpdates) {
    try {
      const pending = await localApi('/api/admin/saas/update/status');
      if (pending && !lastUpdate) void followDownload(pending).catch(error => {
        lastUpdate = { state: 'failed', message: '更新包不可用，请重新检查更新。' };
        renderAbout(); showError(error);
      });
    } catch (error) { lastUpdate = null; renderAbout(); showError(error); }
  }
  if (window[androidNamespace]) {
    setTimeout(pollAndroidStatus, 4000);
  } else {
    setInterval(pollService, 2000);
  }
  setInterval(pollAccountState, 30000);
}
async function pollAndroidStatus() {
  try {
    if (document.hidden || summaryRequest || androidAccountRequest || desktopCommandBusy) return;
    if (page === 'permissions') refreshAndroidPermissions();
    if (!summary) { await pollService(); return; }
    androidAccountRequest = true;
    if (await refreshDesktopAccount()) { renderState(); updateSessionControls(); }
  } finally {
    androidAccountRequest = false;
    setTimeout(pollAndroidStatus, desktopAccount?.state === 'waiting_browser' ? 3000 : 8000);
  }
}
// 中文注释：任意页面均轮询后台升级现状以提示关于导航红点；页面关闭不影响 Server 任务。
async function pollService() {
  if (document.hidden) return;
  try { await refreshSummary(); }
  catch (_) { $('login-state').textContent = t('本机服务连接中断，正在重试…'); }
}
void initialize();
