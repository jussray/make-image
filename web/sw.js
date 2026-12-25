// Anonymous static assets only. No account, API, upload, image or user data is cached.
const BUILD = "__MAKEIMAGE_OFFLINE_BUILD__";
const validBuild = BUILD && /^[a-f0-9]{64}$/.test(BUILD.id || '') && Array.isArray(BUILD.contract) && BUILD.contract.length === 5;
const cacheName = validBuild ? 'makeimage-static-' + BUILD.id : '';
const address = p => new URL(p, self.registration.scope).href;
const allowed = new Map(validBuild ? BUILD.contract.map(asset => [address(asset.url), asset]) : []);
const digest = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), x => x.toString(16).padStart(2,'0')).join('');
let retired = false;
let population = null;
async function matches(response, url, item) {
  const type = (response?.headers.get('content-type') || '').split(';',1)[0].trim().toLowerCase();
  const types = item.type === 'javascript' ? ['text/javascript','application/javascript'] : [item.type];
  const privateResponse = (response?.headers.get('cache-control') || '').split(',')
    .some(directive => /^\s*(?:private|no-store)\s*(?:=|$)/i.test(directive));
  const privateVary = (response?.headers.get('vary') || '').split(',')
    .some(value => ['*','cookie','authorization'].includes(value.trim().toLowerCase()));
  return Boolean(response?.status === 200 && response.type === 'basic' && !response.redirected
    && response.url === url && types.includes(type) && !privateResponse && !privateVary
    && await digest(await response.clone().arrayBuffer()) === item.sha256);
}
async function fetchExact(url, item) {
  const response = await fetch(url, {method:'GET', credentials:'omit', redirect:'error', cache:'reload'});
  if (!await matches(response, url, item)) throw new Error('Offline shell bytes unavailable');
  return response;
}

async function populateExact() {
  if (!validBuild || retired) throw new Error('Offline build identity unavailable');
  // Never mix cached assets from different release builds, even when a
  // deployment changes while the five anonymous requests are in flight.
  const responses = await Promise.all([...allowed].map(async ([url, item]) => [url, await fetchExact(url, item)]));
  if (retired) throw new Error('Offline copy retired');
  const cache = await caches.open(cacheName);
  if (retired) throw new Error('Offline copy retired');
  await Promise.all(responses.map(([url, response]) => cache.put(url, response)));
}
function populate() {
  if (retired) return Promise.reject(new Error('Offline copy retired'));
  if (!population) population = populateExact().finally(() => { population = null; });
  return population;
}

async function complete() {
  if (!validBuild || retired) return false;
  for (const [url, item] of allowed) {
    const response = await caches.match(url, {cacheName});
    if (!await matches(response, url, item)) return false;
  }
  return !retired;
}

self.addEventListener('install', event => event.waitUntil(populate()));
// Wait for the usual service-worker lifecycle before switching versions.
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  if (!validBuild || retired || event.request.method !== 'GET' || event.request.headers.has('authorization')) return;
  const requestURL = new URL(event.request.url);
  const rootURL = new URL(address(''));
  // A same-document editor anchor may appear on a navigation reload. It is
  // not another HTTP resource. Never normalize a query or another path.
  if (event.request.mode === 'navigate' && requestURL.origin === rootURL.origin
    && requestURL.pathname === rootURL.pathname && !requestURL.search) requestURL.hash = '';
  const requested = requestURL.href;
  const key = requested === address('index.html') ? address('') : requested;
  if (!allowed.has(key)) return;
  event.respondWith((async () => {
    const item = allowed.get(key);
    const cached = await caches.match(key, {cacheName});
    if (await matches(cached, key, item)) return cached;
    // An evicted or damaged cache may still be served from the network, but
    // never mix files from a newer release into the old offline worker.
    return fetchExact(key, item);
  })());
});
self.addEventListener('message', event => {
  if (!event.ports[0] || !['makeimage-offline-status','makeimage-offline-prepare','makeimage-offline-retire'].includes(event.data)) return;
  if (event.data === 'makeimage-offline-retire') {
    // Quiesce this still-controlling worker before the opted-in cache is removed.
    // A prepare already in flight must finish (or fail) before removal begins.
    retired = true;
    event.waitUntil((async () => {
      await population?.catch(() => {});
      event.ports[0].postMessage({ready:true});
    })());
    return;
  }
  event.waitUntil((async () => {
    try {
      if (event.data === 'makeimage-offline-prepare' && !await complete()) await populate();
      event.ports[0].postMessage({ready: await complete()});
    } catch { event.ports[0].postMessage({ready:false}); }
  })());
});
