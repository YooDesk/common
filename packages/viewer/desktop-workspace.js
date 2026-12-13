import { $, capability, product, status, message, initAccess, toggleFullscreen } from './access.js';
import { workspaceTabs } from './workspace.js';
import './start.js';

// 每个iframe对应一个独立原生viewer上下文，标签切换保留其WS、认证和重连状态。
const workspace = workspaceTabs(buildFrame, activate, closeFrame);
const { tabs, create, closeAll } = workspace;
function activate(tab) {
  $('files-toggle').disabled = $('screenshot').disabled = !tab?.ready || tab.state !== 'active';
  status(tab?.status || '从左侧选择主机开始连接', tab?.state || '');
  message(tab?.message || '');
  $('workspace-target').textContent = tab ? `${tab.target.host}:${tab.target.port}` : '';
  if (tab) {
    $('target').value = tab.target.target_id;
    tab.panel.contentWindow?.focus();
  }
}
async function closeFrame(tab) {
  if (tab.closing) return;
  tab.closing = true;
  const saves = [];
  tab.panel.contentDocument?.dispatchEvent(
    new CustomEvent(`${product}-stop-recording`, { detail: saves }),
  );
  await Promise.all(saves);
  workspace.detach(tab);
}
function buildFrame(target, id) {
  const tab = {
    id,
    target: { ...target },
    ready: false,
    status: '正在连接',
    state: 'connecting',
    message: '',
  };
  tab.panel = document.createElement('iframe');
  tab.panel.className = 'desktop-frame';
  tab.panel.id = `desktop-frame-${tab.id}`;
  tab.panel.dataset.tabId = String(tab.id);
  tab.panel.title = `${capability.toUpperCase()} · ${target.label}`;
  tab.panel.allow = 'clipboard-read; clipboard-write; fullscreen';
  const url = new URL(`/${product}/webclient/${capability}/`, location.origin);
  url.searchParams.set('viewer', '1');
  if (new URLSearchParams(location.search).get('gateway') === '1') url.searchParams.set('gateway', '1');
  url.searchParams.set('target', target.target_id);
  const resourceOwner = window[`${product}-resource-owner`];
  if (resourceOwner) url.searchParams.set('asset_owner', resourceOwner);
  tab.panel.src = url.href;
  tab.panel.onload = () => {
    if (!tabs.has(tab.id)) return;
    tab.ready = true;
    if (workspace.active === tab) $('files-toggle').disabled = tab.state !== 'active';
  };
  return tab;
}
window.addEventListener('message', (event) => {
  if (event.origin !== location.origin) return;
  const tab = [...tabs.values()].find((item) => item.panel.contentWindow === event.source);
  if (!tab) return;
  if (event.data?.type === `${product}.viewer-access-expired`) {
    document.dispatchEvent(new Event('access-expired'));
    return;
  }
  if (event.data?.type !== `${product}.viewer-state`) return;
  tab.status = String(event.data.status || '').slice(0, 160);
  tab.state = ['active', 'failed', 'connecting'].includes(event.data.state) ? event.data.state : '';
  tab.message = String(event.data.message || '').slice(0, 500);
  tab.button.dataset.state = tab.state;
  if (workspace.active === tab) {
    status(tab.status, tab.state);
    message(tab.message);
    $('files-toggle').disabled = $('screenshot').disabled = tab.state !== 'active';
  }
});
$('files-toggle').hidden = capability !== 'rdp';
$('files-toggle').onclick = () =>
  workspace.active?.panel.contentDocument?.getElementById('files-toggle')?.click();
$('screenshot').onclick = () => {
  const button = workspace.active?.panel.contentDocument?.getElementById('screenshot');
  if (!button || button.disabled) { message('尚未收到桌面画面，暂时无法截图'); return; }
  button.click();
};
$('fullscreen').onclick = toggleFullscreen;
window.addEventListener('pagehide', closeAll);
window.addEventListener('beforeunload', (event) => {
  if (
    [...tabs.values()].some((tab) => {
      const button = tab.panel.contentDocument?.querySelector('[data-recording]');
      return button && button.dataset.recording !== 'idle';
    })
  ) {
    event.preventDefault();
    event.returnValue = '';
  }
});
initAccess(
  async () => {
    const items = await workspace.refresh();
    if (capability === 'vnc' && !tabs.size && items.length) create(items[0]);
  },
  closeAll,
);
