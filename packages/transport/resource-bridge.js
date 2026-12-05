const installed = new WeakMap();
const preparing = new WeakMap();
const MAX_BYTES = 16 << 20;

function byProduct(cache, context) {
  if (!cache.has(context)) cache.set(context, new Map());
  return cache.get(context);
}

export function resourceURL(input, origin, prefix) {
  const url = new URL(input, origin);
  if (url.origin !== origin || url.username || url.password || url.hash ||
      !url.pathname.startsWith(prefix)) throw new Error('resource outside viewer scope');
  const path = url.pathname.slice(prefix.length);
  if (!path.startsWith('assets/') &&
      !(['rdp/', 'vnc/'].includes(path) && url.searchParams.get('viewer') === '1'))
    throw new Error('not a viewer resource');
  url.searchParams.delete('asset_owner');
  return url;
}

export function relayDecoder(url, path, prefix) {
  return path !== 'stun' && !url.search && ['ironrdp_bg.wasm', 'ironrdp_bg.wasm.gz'].some(
    name => url.pathname === `${prefix}assets/ironrdp/${name}`,
  );
}

export function installResourceBridge(transport, context = window) {
  if (transport.state.path !== 'stun') return Promise.resolve();
  const products = byProduct(installed, context);
  if (products.has(transport.productID)) return products.get(transport.productID);
  const pending = start(transport, context);
  products.set(transport.productID, pending);
  return pending;
}

async function start(transport, context) {
  if (context.parent !== context || !context.navigator.serviceWorker) return;
  const origin = context.location.origin;
  const prefix = `/${transport.productID}/webclient/`;
  const ownerKey = `${transport.productID}-resource-owner`;
  const service = context.navigator.serviceWorker;
  const fetchResource = context.fetch.bind(context);
  const owner = context.crypto.randomUUID();
  let closed = false;
  let port;
  await prepareResourceBridge(transport.productID, context);
  if (!service.controller) {
    await new Promise((resolve, reject) => {
      const changed = () => {
        if (!service.controller) return;
        clearTimeout(timer);
        service.removeEventListener('controllerchange', changed);
        resolve();
      };
      const timer = setTimeout(() => {
        service.removeEventListener('controllerchange', changed);
        reject(new Error('resource worker did not take control'));
      }, 5000);
      service.addEventListener('controllerchange', changed);
      changed();
    });
  }
  async function serve(event, replyPort) {
    const message = event.data;
    if (!message || message.type !== 'viewer.resource.read' || !Number.isSafeInteger(message.id)) return;
    try {
      if (closed) throw new Error('viewer resource owner closed');
      const url = resourceURL(message.url, origin, prefix);
      if (relayDecoder(url, transport.state.path, prefix)) {
        replyPort.postMessage({id: message.id, native: true});
        return;
      }
      const headers = {};
      for (const name of ['accept', 'if-none-match', 'if-modified-since', 'range']) {
        if (typeof message.headers?.[name] === 'string') headers[name] = message.headers[name];
      }
      const response = await fetchResource(url.href, {
        credentials: 'same-origin', redirect: 'error', headers, signal: AbortSignal.timeout(15000),
      });
      const body = await response.arrayBuffer();
      if (closed || body.byteLength > MAX_BYTES) throw new Error('viewer resource unavailable');
      const output = [];
      for (const name of ['content-type', 'content-security-policy', 'cache-control', 'etag',
        'last-modified', 'content-range', 'accept-ranges', 'referrer-policy', 'x-content-type-options']) {
        const value = response.headers.get(name);
        if (value !== null) output.push([name, value]);
      }
      replyPort.postMessage({id: message.id, status: response.status, headers: output, body}, [body]);
    } catch {
      if (!closed) replyPort.postMessage({id: message.id, error: 'viewer resource transport unavailable'});
    }
  }
  function bind() {
    if (closed || !service.controller) return Promise.resolve();
    port?.close();
    const channel = new context.MessageChannel();
    port = channel.port1;
    const replyPort = port;
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('resource worker binding timed out')), 5000);
      replyPort.onmessage = event => {
        if (event.data?.type === 'viewer.resource.bound' && event.data.owner === owner) {
          clearTimeout(timer);
          resolve();
        } else void serve(event, replyPort);
      };
    });
    service.controller.postMessage({type: 'viewer.resource.bind', owner}, [channel.port2]);
    return ready;
  }
  const changed = () => {void bind().catch(() => {});};
  const discover = (event) => {
    if (event.source === service.controller && event.data?.type === 'viewer.resource.discover' &&
        event.data.owner === owner) changed();
  };
  const close = () => {
    closed = true;
    service.controller?.postMessage({type: 'viewer.resource.close', owner});
    service.removeEventListener('message', discover);
    service.removeEventListener('controllerchange', changed);
    port?.close();
    if (context[ownerKey] === owner) delete context[ownerKey];
  };
  service.addEventListener('message', discover);
  service.addEventListener('controllerchange', changed);
  context.addEventListener('pagehide', close, {once: true});
  await bind();
  if (!closed) context[ownerKey] = owner;
}

export function prepareResourceBridge(productID, context = window) {
  if (context.parent !== context || !context.navigator.serviceWorker) return Promise.resolve();
  const products = byProduct(preparing, context);
  if (!products.has(productID)) {
    const service = context.navigator.serviceWorker;
    const prefix = `/${productID}/webclient/`;
    const ready = service.register(`${prefix}transport-worker.js`, {
      scope: prefix, updateViaCache: 'none',
    }).then(async registration => {
      const worker = registration.installing || registration.waiting;
      if (worker && worker.state !== 'activated') {
        await new Promise((resolve, reject) => {
          const changed = () => {
            if (!['activated', 'redundant'].includes(worker.state)) return;
            clearTimeout(timer);
            worker.removeEventListener('statechange', changed);
            if (worker.state === 'activated') resolve();
            else reject(new Error('resource worker activation failed'));
          };
          const timer = setTimeout(() => {
            worker.removeEventListener('statechange', changed);
            reject(new Error('resource worker activation timed out'));
          }, 10000);
          worker.addEventListener('statechange', changed);
          changed();
        });
      }
      return service.ready;
    });
    products.set(productID, ready);
  }
  return products.get(productID);
}
