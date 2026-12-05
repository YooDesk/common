const scope = new URL(self.registration.scope);
const owners = new Map();
const waiters = new Map();
let sequence = 0;

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

function remove(owner) {
  const record = owners.get(owner);
  if (!record) return;
  owners.delete(owner);
  record.port.close();
  for (const pending of record.pending.values()) pending.reject(new Error('viewer resource owner closed'));
}

self.addEventListener('message', event => {
  const message = event.data;
  if (!message || !/^[0-9a-f-]{36}$/.test(message.owner || '') || !event.source?.id) return;
  event.waitUntil((async () => {
    const client = await self.clients.get(event.source.id);
    if (!client || client.frameType !== 'top-level' || !client.url.startsWith(scope.href)) return;
    const previous = owners.get(message.owner);
    if (previous && previous.client !== client.id) return;
    if (message.type === 'viewer.resource.close') { remove(message.owner); return; }
    if (message.type !== 'viewer.resource.bind' || !event.ports[0]) return;
    for (const [owner, record] of owners) if (!await self.clients.get(record.client)) remove(owner);
    if (!previous && owners.size >= 64) return;
    remove(message.owner);
    const record = {client: client.id, port: event.ports[0], pending: new Map()};
    record.port.onmessage = response => {
      const pending = record.pending.get(response.data?.id);
      if (!pending) return;
      record.pending.delete(response.data.id);
      if (response.data.error) pending.reject(new Error('viewer resource transport unavailable'));
      else pending.resolve(response.data);
    };
    owners.set(message.owner, record);
    record.port.postMessage({type: 'viewer.resource.bound', owner: message.owner});
    for (const ready of [...(waiters.get(message.owner) || [])]) ready();
  })());
});

async function findOwner(owner) {
  if (owners.has(owner)) return owners.get(owner);
  if (!waiters.has(owner) && waiters.size >= 64) throw new Error('viewer resource capacity exceeded');
  await new Promise((resolve, reject) => {
    const discover = !waiters.has(owner);
    const callbacks = waiters.get(owner) || new Set();
    if (callbacks.size >= 64) {reject(new Error('viewer resource capacity exceeded')); return;}
    waiters.set(owner, callbacks);
    const ready = () => {clearTimeout(timer); callbacks.delete(ready); if (!callbacks.size) waiters.delete(owner); resolve();};
    const timer = setTimeout(() => {
      callbacks.delete(ready);
      if (!callbacks.size) waiters.delete(owner);
      reject(new Error('viewer resource owner unavailable'));
    }, 5000);
    callbacks.add(ready);
    if (discover) self.clients.matchAll({type: 'window', includeUncontrolled: true}).then(clients => {
      for (const client of clients) {
        if (client.frameType === 'top-level' && client.url.startsWith(scope.href))
          client.postMessage({type: 'viewer.resource.discover', owner});
      }
    }).catch(reject);
  });
  return owners.get(owner);
}

async function read(record, request) {
  if (record.pending.size >= 64) throw new Error('viewer resource capacity exceeded');
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      record.pending.delete(id);
      reject(new Error('viewer resource request timed out'));
    }, 16000);
    record.pending.set(id, {
      resolve: value => {clearTimeout(timer); resolve(value);},
      reject: error => {clearTimeout(timer); reject(error);},
    });
    const headers = {};
    for (const name of ['accept', 'if-none-match', 'if-modified-since', 'range']) {
      const value = request.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    record.port.postMessage({type: 'viewer.resource.read', id, url: request.url, headers});
  });
}

async function handle(event, url) {
  let owner = event.request.mode === 'navigate' ? url.searchParams.get('asset_owner') : null;
  if (event.request.mode !== 'navigate') {
    const client = await self.clients.get(event.clientId);
    if (client) owner = new URL(client.url).searchParams.get('asset_owner');
    if (!owner) {
      for (const [candidate, record] of owners) if (record.client === event.clientId) {owner = candidate; break;}
    }
  }
  if (owner === null) return fetch(event.request);
  try {
    if (!/^[0-9a-f-]{36}$/.test(owner)) throw new Error('invalid resource owner');
    const record = await findOwner(owner);
    if (!record || !await self.clients.get(record.client)) throw new Error('viewer resource owner closed');
    const response = await read(record, event.request);
    if (response.native === true) {
      if (url.search || !['ironrdp_bg.wasm', 'ironrdp_bg.wasm.gz'].some(name => url.pathname === `${scope.pathname}assets/ironrdp/${name}`))
        throw new Error('unexpected native resource');
      return fetch(event.request);
    }
    return new Response([204, 205, 304].includes(response.status) ? null : response.body, {
      status: response.status, headers: response.headers,
    });
  } catch {
    return new Response('Viewer resource transport unavailable', {status: 502, headers: {'Cache-Control': 'no-store'}});
  }
}

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;
  const path = url.pathname.slice(scope.pathname.length);
  const asset = path.startsWith('assets/');
  const page = ['rdp/', 'vnc/'].includes(path) && url.searchParams.get('viewer') === '1' && url.searchParams.has('asset_owner');
  if (asset || page) event.respondWith(handle(event, url));
});
