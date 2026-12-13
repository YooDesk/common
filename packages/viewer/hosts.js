import { $, capability, message } from './access.js';
import { sidebarLayout } from './sidebar.js';
import { hostCard } from './host-card.js';
export function renderHostCards(profiles, currentID, connect) {
  const filter = $('host-filter').value.toLowerCase();
  $('hosts').replaceChildren(
    ...profiles.items
      .filter((target) => `${target.label} ${target.host}`.toLowerCase().includes(filter))
      .map((target) =>
        hostCard(target, {
          protocol: capability,
          detail: capability === 'ssh'
            ? `${target.username}@${target.host}:${target.port}${target.jump_chain.length ? ` · ${target.jump_chain.length} 跳` : ''}`
            : `${target.host}:${target.port}`,
          current: target.target_id === currentID,
          connect: () => connect(target),
          edit: profiles.canManage ? () => profiles.open(target) : null,
          remove: profiles.canManage
            ? () => void profiles.remove(target).catch((error) => message(error.message))
            : null,
        }),
      ),
  );
}

// 与终端相同的主机维护入口；目标ID仍只引用服务端持久连接目录。
export function hostSidebar(profiles) {
  document.body.classList.add('native-hosts');
  const layout = sidebarLayout();
  $('hosts-title').textContent = `${capability.toUpperCase()} 主机`;
  function render() {
    renderHostCards(profiles, $('target').value, (target) => {
      if (target.target_id === $('target').value && $('status').dataset.state === 'active') {
        $('stage').querySelector('canvas')?.focus();
        return;
      }
      $('target').value = target.target_id;
      $('target').dispatchEvent(new Event('change'));
      render();
      if (innerWidth < 700) layout.collapse();
    });
  }
  new MutationObserver(render).observe($('target'), { childList: true });
  $('host-filter').oninput = render;
  render();
  return render;
}
