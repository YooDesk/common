import { $, product } from './access.js';
const query = new URLSearchParams(window[`${product}-viewer`]?.query ?? location.search);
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
