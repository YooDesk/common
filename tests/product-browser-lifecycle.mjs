import { productID } from './product-id.mjs';
// Owns only sessions explicitly created by this isolated browser fixture.
export function productBrowserLifecycle({ maximumSessions = 8 } = {}) {
  if (!Number.isSafeInteger(maximumSessions) || maximumSessions < 1 || maximumSessions > 16)
    throw new Error('invalid product fixture session bound');
  const sessions = new Map();
  let page, context, origin, closing;
  const register = (id, csrf) => {
    if (
      closing ||
      typeof id !== 'string' ||
      !/^[A-Za-z0-9_-]{1,256}$/.test(id) ||
      typeof csrf !== 'string' ||
      !csrf ||
      csrf.length > 512
    )
      throw new Error('invalid product fixture session');
    if (!sessions.has(id) && sessions.size >= maximumSessions)
      throw new Error('product fixture session limit');
    sessions.set(id, csrf);
  };
  const forget = (id, all = false) => {
    if (all) sessions.clear();
    else sessions.delete(id);
  };
  const close = () => {
    if (closing) return closing;
    closing = (async () => {
      const result = { pageClosed: !page, released: 0, pending: 0 };
      let closeTimer;
      try {
        await Promise.race([
          page?.close({ runBeforeUnload: false }),
          new Promise((_, reject) => {
            closeTimer = setTimeout(() => reject(new Error('product page close deadline')), 2000);
          }),
        ]);
        result.pageClosed = true;
      } catch {
        /* Report incomplete teardown, never invent closure. */
      } finally {
        clearTimeout(closeTimer);
      }
      await Promise.all(
        [...sessions].map(async ([id, csrf]) => {
          let response;
          try {
            response = await context.request.delete(
              `${origin}/${productID}/api/v2/sessions/${encodeURIComponent(id)}/`,
              {
                timeout: 5000,
                // Chromium uses the isolated fixture SPKI allowlist; its Node
                // request client does not inherit that test-only trust setting.
                ignoreHTTPSErrors: true,
                maxRedirects: 0,
                headers: {
                  Origin: origin,
                  'X-CSRF-Token': csrf,
                  'X-Request-ID': globalThis.crypto.randomUUID(),
                },
              },
            );
            // This is logical API retirement, not a physical-close receipt.
            if (response.status() === 204 || response.status() === 404) {
              sessions.delete(id);
              result.released++;
            }
          } catch {
            /* Keep the obligation visible as pending. */
          } finally {
            await response?.dispose().catch(() => {});
          }
        }),
      );
      result.pending = sessions.size;
      return result;
    })();
    return closing;
  };
  return {
    register,
    forget,
    close,
    async attach(target, owner, entry) {
      const parsed = new URL(entry);
      if (parsed.origin !== entry || parsed.protocol !== 'https:')
        throw new Error('invalid product fixture origin');
      page = target;
      context = owner;
      origin = entry;
      await page.exposeFunction('registerProductSession', register);
      await page.exposeFunction('forgetProductSession', forget);
    },
    async wait(operation, milliseconds) {
      if (!Number.isSafeInteger(milliseconds) || milliseconds < 1 || milliseconds > 180000)
        throw new Error('invalid product evaluation budget');
      let timer;
      try {
        return await Promise.race([
          operation,
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              void close().catch(() => {});
              reject(new Error('product evaluation deadline'));
            }, milliseconds);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
