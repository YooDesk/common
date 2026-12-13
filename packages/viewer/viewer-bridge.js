import { $, capability, initAccess, product, viewerQuery as query, status, toolbar } from './access.js';
import { connectionManager } from './connections.js';
import { hostSidebar } from './hosts.js';
export const embedded = query.get('viewer') === '1' && parent !== window;
export const requestedTarget = query.get('target');
if (embedded) {
  document.body.classList.add('embedded-viewer');
  const publish = () =>
    parent.postMessage(
      {
        type: `${product}.viewer-state`,
        status: $('status').textContent,
        state: $('status').dataset.state,
        message: $('message').textContent,
      },
      location.origin,
    );
  for (const id of ['status', 'message'])
    new MutationObserver(publish).observe($(id), {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
    });
  document.addEventListener('access-expired', () =>
    parent.postMessage({ type: `${product}.viewer-access-expired` }, location.origin),
  );
  publish();
}

export function desktopTargets(disconnect, openTarget) {
  const target = $('target');
  const rdp = capability === 'rdp';
  function render(items) {
    target.replaceChildren(...items.map((item) => new Option(item.label, item.target_id)));
    if (rdp) $('connect').disabled = items.length === 0;
  }
  const profiles = connectionManager(async (items, saved) => {
    const previous = target.value;
    render(items);
    if (saved) target.value = saved.target_id;
    else if (previous) {
      target.value = previous;
      if (target.selectedIndex < 0) {
        await disconnect();
        target.selectedIndex = -1;
        if (rdp) $('connect').hidden = true;
        status('连接已删除，请选择主机');
        return;
      }
    }
    if (saved || (!rdp && target.value !== previous)) await openTarget();
  });
  const find = (id = target.value) => profiles.items.find((item) => item.target_id === id);
  $('connection-new').onclick = () => profiles.open();
  $('connection-edit').onclick = () => profiles.open(find());
  hostSidebar(profiles);
  toolbar();
  initAccess(async () => {
    const items = await profiles.refresh();
    render(items);
    $('connection-new').hidden = !profiles.canManage;
    if (embedded && requestedTarget) {
      if (!find(requestedTarget)) return status('连接不存在或已删除', 'failed');
      target.value = requestedTarget;
    }
    if (rdp) {
      status('选择目标后点击连接');
      if (embedded && requestedTarget) openTarget();
    } else if (items.length) await openTarget();
    else status('没有配置 VNC 目标');
  }, disconnect);
  return find;
}
