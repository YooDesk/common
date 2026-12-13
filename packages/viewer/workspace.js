import { $, capability, message } from './access.js';
import { connectionManager } from './connections.js';
import { renderHostCards } from './hosts.js';
import { sidebarLayout } from './sidebar.js';

export function workspaceTabs(build, activate, close) {
  const tabs = new Map(), layout = sidebarLayout();
  const desktop = capability !== 'ssh';
  let nextId = 0, active = null;

  const profiles = connectionManager(async (items, saved) => {
    if (!desktop) renderHosts();
    const retained = new Set(items.map((item) => item.target_id));
    for (const tab of [...tabs.values()]) {
      if (!retained.has(tab.target.target_id)) await close(tab);
    }
    if (desktop) renderHosts();
    if (saved) create(saved);
  });
  function renderHosts() {
    if (desktop) {
      $('target').replaceChildren(
        ...profiles.items.map((target) => new Option(target.label, target.target_id)),
      );
      if (active) $('target').value = active.target.target_id;
      else $('target').selectedIndex = -1;
    }
    renderHostCards(profiles, active?.target.target_id, create);
  }
  $('host-filter').oninput = renderHosts;
  $('connection-new').onclick = $('connection-new-tab').onclick = () => profiles.open();
  $('new-tab').onclick = () => {
    if (!desktop) return profiles.open();
    layout.collapse(false);
    $('host-filter').focus();
  };
  async function refresh() {
    const items = await profiles.refresh();
    if (desktop) $('hosts-title').textContent = `${capability.toUpperCase()} 主机`;
    else $('new-tab').disabled = !profiles.canManage;
    $('connection-new').hidden = $('connection-new-tab').hidden = !profiles.canManage;
    renderHosts();
    return items;
  }
  async function closeAll() {
    for (const tab of [...tabs.values()]) await close(tab);
  }

  function select(tab) {
    active = tab;
    for (const item of tabs.values()) {
      item.panel.hidden = item !== tab;
      item.button.setAttribute('aria-selected', String(item === tab));
      item.button.tabIndex = !desktop || item === tab ? 0 : -1;
    }
    $('empty-session').hidden = !!tab;
    activate(tab);
    if (desktop) renderHosts();
  }

  function detach(tab) {
    tabs.delete(tab.id);
    tab.panel.remove();
    tab.button.remove();
    if (active === tab) select([...tabs.values()].at(-1) || null);
  }

  function create(target) {
    const existing = [...tabs.values()].find((tab) => tab.target.target_id === target.target_id);
    if (existing) return select(existing);
    if (tabs.size >= 8) {
      message(desktop ? '最多同时打开 8 个会话，请先关闭不需要的标签' : '最多同时打开 8 个标签');
      return;
    }
    const tab = build(target, ++nextId);
    const button = document.createElement('div'),
      name = document.createElement('span'),
      dismiss = document.createElement('button');
    tab.button = button;
    button.className = desktop ? 'desktop-tab' : 'ssh-tab';
    button.setAttribute('role', 'tab');
    name.textContent = target.label;
    dismiss.textContent = '×';
    dismiss.type = 'button';
    dismiss.setAttribute('aria-label', `关闭 ${target.label}`);
    button.onclick = () => select(tab);
    dismiss.onclick = (event) => {
      event.stopPropagation();
      close(tab);
    };
    if (desktop) {
      button.id = `desktop-tab-${tab.id}`;
      button.setAttribute('aria-label', target.label);
      button.setAttribute('aria-controls', tab.panel.id);
      button.title = `${target.label}\n${target.host}:${target.port}`;
      const dot = document.createElement('span');
      dot.className = 'tab-status';
      button.append(dot);
      name.className = 'tab-name';
      dismiss.className = 'tab-close';
      button.onauxclick = (event) => {
        if (event.button !== 1) return;
        event.preventDefault();
        close(tab);
      };
    }
    button.onkeydown = (event) => {
      if (!desktop) {
        if (event.key === 'Enter') select(tab);
        return;
      }
      if (event.target !== button) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        select(tab);
      } else if (event.key === 'Delete') {
        event.preventDefault();
        if (!event.repeat) {
          close(tab);
          active?.button.focus();
        }
      }
    };
    button.append(name, dismiss);
    tabs.set(tab.id, tab);
    $('tabs').append(button);
    if (desktop) $('desktop-content').append(tab.panel);
    select(tab);
    tab.connect?.();
    if (innerWidth < (desktop ? 700 : 600)) layout.collapse();
  }
  return {
    tabs, create, select, detach, refresh, closeAll,
    get active() {
      return active;
    },
  };
}
