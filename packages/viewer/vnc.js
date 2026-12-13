import { keyboardLock, screenshot } from './browser.js';
import RFB from '@novnc/novnc';
import './start.js';
import { $, createSession, deleteSession, socketURL, status, message } from './access.js';
import { textClipboard } from './clipboard.js';
import { autoReconnect } from './reconnect.js';
import { desktopTargets } from './viewer-bridge.js';

let rfb = null,
  session = null,
  generation = 0,
  connected = false;
let clientEnded = true;
let credentials;
const reconnect = autoReconnect({
  connect,
  waiting: () => status('连接中断，正在自动重连', 'connecting'),
});
const canControl = () => connected && $('mode').value === 'control';
const clipboard = textClipboard({
  session: () => (connected ? rfb : null),
  enabled: canControl,
  focused: () =>
    document.hasFocus() && !document.hidden && $('stage').contains(document.activeElement),
  send: (text) => rfb.clipboardPasteFrom(text),
  report: message,
});
const pasteKeys = () => {
  rfb.sendKey(0xffe3, 'ControlLeft', true);
  rfb.sendKey(0x76, 'KeyV', true);
  rfb.sendKey(0x76, 'KeyV', false);
  rfb.sendKey(0xffe3, 'ControlLeft', false);
};
const updateKeyboardLock = keyboardLock($('stage'), canControl, (error) =>
  message(`系统快捷键锁定失败：${error.message}`),
);
function apply() {
  if (!rfb) return;
  rfb.viewOnly = $('mode').value !== 'control' || !document.hasFocus();
  rfb.scaleViewport = $('scaling').value === 'fit';
  rfb.resizeSession = $('scaling').value === 'resize';
  rfb.clipViewport = $('scaling').value === 'clip';
  rfb.dragViewport = $('drag-viewport').checked && $('vnc-display').value === 'all';
  rfb.showDotCursor = $('dot-cursor').checked;
  rfb.qualityLevel = Number($('quality').value);
  rfb.compressionLevel = Number($('compression').value);
  for (const id of ['ctrl-alt-del', 'send-key', 'power-action']) $(id).disabled = !canControl();
  updateKeyboardLock();
}
async function disconnect(keepGeneration = false) {
  if (!keepGeneration) {
    generation++;
    reconnect.stop();
    credentials = undefined;
  }
  connected = false;
  clipboard.reset();
  const old = session;
  session = null;
  if (rfb && !clientEnded) rfb.disconnect();
  rfb = null;
  updateKeyboardLock();
  $('stage').replaceChildren();
  $('vnc-auth').close();
  $('server-verify').close();
  if (old) await deleteSession(old).catch(() => {});
}
async function connect() {
  const gen = ++generation;
  const targetId = $('target').value;
  reconnect.start();
  try {
    await disconnect(true);
    if (gen !== generation) return;
    status('正在连接');
    message('');
    const created = await createSession(targetId);
    if (gen !== generation) {
      await deleteSession(created);
      return;
    }
    session = created;
    const target = currentTarget(targetId);
    const { url, protocols } = await socketURL(created);
    if (gen !== generation) return;
    const client = new RFB($('stage'), url, {
      shared: true,
      wsProtocols: protocols,
      credentials: credentials || (target?.username ? { username: target.username } : undefined),
    });
    rfb = client;
    clientEnded = false;
    $('vnc-display').replaceChildren(new Option('全部显示器', 'all'));
    $('vnc-display').hidden = true;
    apply();
    const on = (type, handle) => client.addEventListener(type, (event) => {
      if (gen === generation) handle(event);
    });
    on('screens', (event) => {
      const previous = $('vnc-display').value;
      const screens = event.detail.screens;
      $('vnc-display').replaceChildren(
        new Option('全部显示器', 'all'),
        ...screens.map(
          (screen, index) =>
            new Option(`显示器${index + 1} (${screen.width}×${screen.height})`, screen.id),
        ),
      );
      $('vnc-display').hidden = screens.length <= 1;
      const selected = screens.some((screen) => screen.id === previous) ? previous : 'all';
      $('vnc-display').value = selected;
      client.selectScreen(selected === 'all' ? null : selected);
      $('scaling').querySelector('[value=resize]').disabled = screens.length > 1;
      if (screens.length > 1 && $('scaling').value === 'resize') $('scaling').value = 'fit';
      apply();
    });
    on('connect', () => {
      connected = true;
      reconnect.ready();
      status('已连接', 'active');
      apply();
      client.focus();
    });
    on('disconnect', (event) => {
      clientEnded = true;
      connected = false;
      status(event.detail.clean ? '已断开' : '连接中断', 'failed');
      reconnect.retry();
      $('vnc-auth').close();
      $('server-verify').close();
      apply();
    });
    on('securityfailure', (event) => {
      reconnect.stop();
      credentials = undefined;
      message(`VNC 认证失败：${event.detail.reason || event.detail.status}`);
    });
    on('credentialsrequired', (event) => {
      for (const name of ['username', 'password', 'target'])
        $(`vnc-${name}-label`).hidden = !event.detail.types.includes(name);
      $('vnc-username').value = credentials?.username || target?.username || '';
      $('vnc-password').value = '';
      $('vnc-target').value = '';
      $('vnc-auth').showModal();
      if (event.detail.types.includes('username') && !$('vnc-username').value)
        $('vnc-username').focus();
      else $('vnc-password').focus();
    });
    on('serververification', (event) => {
      const bytes = new Uint8Array(event.detail.publickey);
      $('server-fingerprint').textContent =
        `${event.detail.type}: ${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(':')}`;
      $('server-verify').showModal();
    });
    on('desktopname', (event) => {
      $('desktop-name').textContent = event.detail.name;
    });
    on('capabilities', () => {
      $('power').hidden = !client.capabilities.power;
    });
    on('bell', () => {
      if (!$('bell').checked) return;
      message('远端响铃');
    });
    on('clipboard', (event) => {
      if (!canControl()) return;
      clipboard.receive(event.detail.text);
    });
  } catch (error) {
    if (gen === generation) {
      status('连接失败', 'failed');
      message(error.message);
      if (error.status === 401 || error.status === 403) reconnect.stop();
      else reconnect.retry();
    }
  }
}
$('mode').onchange = () => {
  clipboard.reset();
  apply();
};
$('vnc-display').onchange = () => {
  if (!rfb) return;
  rfb.selectScreen($('vnc-display').value === 'all' ? null : $('vnc-display').value);
  apply();
};
for (const id of ['scaling', 'drag-viewport', 'dot-cursor', 'quality', 'compression'])
  $(id).onchange = apply;
$('fit').onclick = () => {
  $('scaling').value = $('scaling').value === 'fit' ? 'native' : 'fit';
  $('fit').setAttribute('aria-pressed', String($('scaling').value === 'fit'));
  apply();
};
$('settings').onclick = () => {
  $('settings-panel').hidden = !$('settings-panel').hidden;
};
$('settings-close').onclick = () => {
  $('settings-panel').hidden = true;
};
function switchTarget() {
  credentials = undefined;
  reconnect.stop();
  return connect();
}
$('target').onchange = switchTarget;
$('ctrl-alt-del').onclick = () => {
  if (canControl()) rfb.sendCtrlAltDel();
};
$('send-key').onclick = () => {
  if (!canControl()) return;
  const keys = {
    Escape: [0xff1b, 'Escape'],
    Tab: [0xff09, 'Tab'],
    Super: [0xffeb, 'MetaLeft'],
    CapsLock: [0xffe5, 'CapsLock'],
    NumLock: [0xff7f, 'NumLock'],
    F1: [0xffbe, 'F1'],
    F11: [0xffc8, 'F11'],
    F12: [0xffc9, 'F12'],
  };
  const [code, key] = keys[$('special-key').value];
  rfb.sendKey(code, key);
  rfb.focus();
};
$('screenshot').onclick = () => { if (connected) screenshot(rfb, 'vnc'); };
$('power-action').onclick = () => {
  if (!canControl() || !rfb.capabilities.power) return;
  const action = $('power-select').value;
  if (confirm(`确认执行远端${$('power-select').selectedOptions[0].textContent}？`)) rfb[action]();
};
$('vnc-auth-form').onsubmit = (event) => {
  event.preventDefault();
  if (rfb)
    rfb.sendCredentials(
      (credentials = {
        username: $('vnc-username').value,
        password: $('vnc-password').value,
        target: $('vnc-target').value,
      }),
    );
  $('vnc-password').value = '';
  $('vnc-auth').close();
};
const cancel = () => disconnect().catch((error) => message(error.message));
$('vnc-auth-cancel').onclick = cancel;
$('vnc-auth').addEventListener('cancel', cancel);
$('vnc-auth').addEventListener('close', () => {
  $('vnc-password').value = '';
});
$('server-accept').onclick = () => {
  rfb?.approveServer();
  $('server-verify').close();
};
$('server-reject').onclick = cancel;
$('server-verify').addEventListener('cancel', cancel);
window.addEventListener('blur', apply);
window.addEventListener('focus', () => {
  clipboard.wake();
  apply();
});
for (const event of ['fullscreenchange', 'focusin', 'focusout', 'visibilitychange'])
  document.addEventListener(event, updateKeyboardLock);
setInterval(() => clipboard.sync(), 750);
$('stage').addEventListener('pointerdown', () => clipboard.wake(), true);
$('stage').addEventListener(
  'keydown',
  (event) => {
    if (!canControl() || !(event.ctrlKey || event.metaKey)) return;
    if (event.code === 'KeyV' && !event.altKey) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) void clipboard.paste(pasteKeys);
    } else if (event.code === 'KeyC' || event.code === 'KeyX') clipboard.copiedRemote();
  },
  true,
);
$('stage').addEventListener(
  'paste',
  (event) => {
    if (!canControl()) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    void clipboard.paste(pasteKeys, event.clipboardData.getData('text/plain'));
  },
  true,
);
window.addEventListener('pagehide', () => {
  reconnect.stop();
  credentials = undefined;
  generation++;
  rfb?.disconnect();
});
const currentTarget = desktopTargets(disconnect, switchTarget);
