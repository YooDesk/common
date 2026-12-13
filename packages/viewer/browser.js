export function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function screenshot(source, protocol) {
  source.toBlob((blob) => {
    if (!blob) return;
    const { productName, productId } = document.documentElement.dataset;
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    saveBlob(blob, `${productName || productId}-${protocol}-${timestamp}.png`);
  });
}

export function keyboardLock(viewport, controlling, report) {
  let version = 0;
  let tail = Promise.resolve();
  const wanted = () => document.fullscreenElement && controlling() && document.hasFocus() &&
    !document.hidden && viewport.contains(document.activeElement);
  return () => {
    if (!navigator.keyboard?.lock) return;
    const current = ++version;
    tail = tail.catch(() => {}).then(async () => {
      if (current !== version) return;
      if (!wanted()) return navigator.keyboard.unlock();
      try {
        await navigator.keyboard.lock();
        if (current !== version || !wanted()) navigator.keyboard.unlock();
      } catch (error) {
        if (current === version) report(error);
      }
    });
    return tail;
  };
}
