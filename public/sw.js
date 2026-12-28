/*
 * The installed dashboard app's service worker. DashboardLayout.astro registers
 * it with scope `/`; public pages and the Coach OS preview never do.
 *
 * Pages come from the network. Two things are cached:
 * - PRECACHE: the public /offline page and the app icon. A new worker re-fetches
 *   both on install, so a changed icon only needs a change to this file (#574).
 * - The last synced dashboard (#242): the newest /dashboard page that loaded,
 *   plus the build scripts and styles it used, so a client with no signal can
 *   still read the workout they last loaded. This is the only per-user entry.
 *   It is stored only when the response is the dashboard itself (a 200 carrying
 *   `data-signed-in-as`), so an Access redirect or login page never is. It is
 *   dropped when a dashboard page loads for someone else, and the layout
 *   deletes it on logout. /api and /cdn-cgi (signed media) are never cached.
 *   STAMP_CACHE records when each build file was last used, so stale ones can
 *   be pruned without rewriting the files themselves.
 *
 * Bump VERSION when PRECACHE, the /offline page, or the shape of the stored
 * dashboard changes; activate deletes every cache that isn't current. Any
 * change to this file installs a new worker, which takes over at once and makes
 * the open page show its "new version" banner.
 *
 * Each concern adds its own event listeners below; keep them independent.
 */
// v4 (#516): drops dashboards stored with bundles that queued saves without an owner.
const VERSION = 'v4';
const CACHE = `offline-${VERSION}`;
const OFFLINE_URL = '/offline';
const PRECACHE = [OFFLINE_URL, '/icons/icon-192.png'];
// DashboardLayout's logout handler deletes every cache named `dashboard-*`.
const DASHBOARD_CACHE = `dashboard-${VERSION}`;
const STAMP_CACHE = `dashboard-stamps-${VERSION}`;
const ANATOMY_CACHE = 'anatomy-assets-v1';
const ANATOMY_CONFIG_KEY = '/__anatomy-rig-config__';
const DASHBOARD_URL = '/dashboard';
const IDENTITY_HEADER = 'x-signed-in-as';
const STORED_AT_HEADER = 'x-stored-at';
let anatomyAssetBaseUrl = null;

function normalizeAnatomyAssetBaseUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const isHttps = parsed.protocol === 'https:';
    const isLoopback = parsed.protocol === 'http:'
      && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]');
    return isHttps || isLoopback ? parsed.href.replace(/\/+$/, '') : null;
  } catch {
    return null;
  }
}

async function resolveAnatomyAssetBaseUrl() {
  if (anatomyAssetBaseUrl) return anatomyAssetBaseUrl;
  try {
    const stored = await caches.match(ANATOMY_CONFIG_KEY, { cacheName: ANATOMY_CACHE });
    if (stored) {
      anatomyAssetBaseUrl = normalizeAnatomyAssetBaseUrl(await stored.text());
    }
  } catch {}
  return anatomyAssetBaseUrl;
}

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.type !== 'configure-anatomy-assets') return;
  const normalized = normalizeAnatomyAssetBaseUrl(data.assetBaseUrl);
  anatomyAssetBaseUrl = normalized;
  event.waitUntil?.((async () => {
    const cache = await caches.open(ANATOMY_CACHE);
    if (normalized) {
      await cache.put(ANATOMY_CONFIG_KEY, new Response(normalized, { headers: { 'content-type': 'text/plain' } }));
    } else {
      await cache.delete(ANATOMY_CONFIG_KEY);
    }
  })());
});

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(PRECACHE.map((url) => new Request(url, { cache: 'reload' }))))
      // The only page served from cache is a fallback after the network fails,
      // so a new worker is safe to start straight away. The page then shows its
      // banner to pick up the rest.
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      // Includes an older version's stored dashboard, so it can't outlive the bump.
      .then((keys) => Promise.all(keys.filter((key) => ![CACHE, DASHBOARD_CACHE, STAMP_CACHE, ANATOMY_CACHE].includes(key)).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

// Offline fallback: pages go to the network. When that fails, /dashboard gets
// its last synced copy and every other page (or a dashboard never synced) gets
// the cached /offline page. Cached files are served only offline.
function isAnatomyCandidatePath(pathname) {
  return pathname.endsWith('.glb')
    || /\/motions\/geometry-[a-f0-9]{64}\.bin$/.test(pathname)
    || pathname.endsWith('/muscle-mask.png')
    || /\/posters\/[^/]+\.webp$/.test(pathname)
    || pathname.endsWith('/motions/manifest.json');
}

function isNetworkFirstAnatomyAsset(url, baseUrl) {
  return url.pathname.endsWith('/manifest.json') || baseUrl.endsWith('/latest');
}

async function anatomyAsset(event, url) {
  const { request } = event;
  const baseUrl = await resolveAnatomyAssetBaseUrl();
  if (!baseUrl || !url.href.startsWith(`${baseUrl}/`)) {
    return fetch(request);
  }
  const cache = await caches.open(ANATOMY_CACHE);
  const networkFirst = isNetworkFirstAnatomyAsset(url, baseUrl);
  if (!networkFirst) {
    const cached = await cache.match(request, { ignoreVary: true });
    if (cached) return cached;
  }
  let response;
  try {
    response = await fetch(request);
  } catch (error) {
    if (networkFirst) {
      const cached = await cache.match(request, { ignoreVary: true });
      if (cached) return cached;
    }
    throw error;
  }
  if (response.ok && response.type !== 'opaque') {
    // Stream to the player while the offline copy is written. Storage quota
    // errors must not interrupt a successful download.
    event.waitUntil(cache.put(request, response.clone()).catch(() => {}));
  }
  return response;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) {
    if ((anatomyAssetBaseUrl && url.href.startsWith(`${anatomyAssetBaseUrl}/`))
      || (!anatomyAssetBaseUrl && isAnatomyCandidatePath(url.pathname))) {
      event.respondWith(anatomyAsset(event, url));
    }
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(page(event, url));
  } else if (PRECACHE.includes(url.pathname)) {
    event.respondWith(fetch(request).catch(() => cachedOrError(url.pathname)));
  } else if (isBuildFile(request, url)) {
    event.respondWith(buildFile(event));
  }
});

async function cachedOrError(path) {
  return (await caches.match(path, { cacheName: CACHE })) ?? Response.error();
}

const isDashboardHome = (url) => url.pathname === DASHBOARD_URL || url.pathname === `${DASHBOARD_URL}/`;
const isDashboardPage = (url) => isDashboardHome(url) || url.pathname.startsWith(`${DASHBOARD_URL}/`);

async function page(event, url) {
  try {
    const response = await fetch(event.request);
    if (isDashboardPage(url)) event.waitUntil(rememberDashboard(url, response.clone()).catch(() => {}));
    return response;
  } catch {
    return (isDashboardHome(url) && await lastSyncedDashboard()) || cachedOrError(OFFLINE_URL);
  }
}

// Who a dashboard page was rendered for, or null when the response is not the
// dashboard itself. Like apiFetch's SignedOutError check, an Access redirect
// (opaque, or followed to *.cloudflareaccess.com) is never the dashboard, and
// neither is a login page, which has no `data-signed-in-as`.
async function signedInPage(response) {
  const isPage = response.status === 200 && response.type === 'basic' && !response.redirected
    && response.headers.get('content-type')?.includes('text/html');
  if (!isPage) {
    await response.body?.cancel();
    return null;
  }
  const html = await response.text();
  const identity = /<body\b[^>]*?\sdata-signed-in-as="([^"]+)"/.exec(html)?.[1];
  return identity ? { identity, html } : null;
}

async function rememberDashboard(url, response) {
  const signedIn = await signedInPage(response);
  if (!signedIn) return;
  const cache = await caches.open(DASHBOARD_CACHE);
  const stored = await cache.match(DASHBOARD_URL);
  const sameClient = stored?.headers.get(IDENTITY_HEADER) === signedIn.identity;
  // Someone else signed in on this phone: their copy must not survive.
  if (stored && !sameClient) await cache.delete(DASHBOARD_URL);
  if (!isDashboardHome(url)) return;

  await cache.put(DASHBOARD_URL, new Response(signedIn.html, {
    headers: {
      'content-type': response.headers.get('content-type'),
      [IDENTITY_HEADER]: signedIn.identity,
      [STORED_AT_HEADER]: String(Date.now()),
    },
  }));
  // Build files are stamped again on every dashboard load, so anything stamped
  // before the previous load belongs to a deploy neither copy uses.
  const previousLoad = sameClient ? Number(stored.headers.get(STORED_AT_HEADER)) : 0;
  if (!previousLoad) return;
  const stamps = await caches.open(STAMP_CACHE);
  for (const request of await stamps.keys()) {
    const stamp = await stamps.match(request);
    if (Number(stamp?.headers.get(STORED_AT_HEADER)) < previousLoad) await Promise.all([cache.delete(request, { ignoreVary: true }), stamps.delete(request)]);
  }
}

// The stored dashboard, marked so the layout shows its "last synced" banner.
async function lastSyncedDashboard() {
  const stored = await caches.match(DASHBOARD_URL, { cacheName: DASHBOARD_CACHE });
  if (!stored) return null;
  const html = (await stored.text()).replace('<html', `<html data-last-synced="${Number(stored.headers.get(STORED_AT_HEADER))}"`);
  return new Response(html, { headers: { 'content-type': stored.headers.get('content-type') } });
}

// Same-origin scripts, styles, fonts, and images. These are the public build
// files the dashboard needs to run; /api (which includes signed /api/media
// URLs) and /cdn-cgi (signed stills) are per-user and never stored.
function isBuildFile(request, url) {
  return ['script', 'style', 'font', 'image'].includes(request.destination)
    && !url.pathname.startsWith('/api/') && !url.pathname.startsWith('/cdn-cgi/');
}

async function buildFile(event) {
  // Look up the page while the file downloads; only /dashboard's files are kept.
  const forDashboard = loadedByDashboard(event.clientId);
  let response;
  try {
    response = await fetch(event.request);
  } catch (error) {
    const stored = await caches.match(event.request, { cacheName: DASHBOARD_CACHE, ignoreVary: true });
    if (stored) return stored;
    throw error;
  }
  // Clone only what is stored: an unread clone keeps the worker busy, which
  // can hold a new worker in waiting.
  if (response.ok && response.type === 'basic' && !response.redirected && await forDashboard) {
    event.waitUntil(rememberBuildFile(event.request, response.clone()).catch(() => {}));
  }
  return response;
}

async function loadedByDashboard(clientId) {
  const client = clientId ? await self.clients.get(clientId).catch(() => null) : null;
  return Boolean(client && isDashboardHome(new URL(client.url)));
}

// Stamps the file as used by this load, then stores it. Hashed /_astro/ files
// never change, so one already stored is not written again.
async function rememberBuildFile(request, response) {
  await (await caches.open(STAMP_CACHE)).put(request, new Response(null, { headers: { [STORED_AT_HEADER]: String(Date.now()) } }));
  const cache = await caches.open(DASHBOARD_CACHE);
  const { pathname } = new URL(request.url);
  if ((pathname.startsWith('/_astro/') || pathname.startsWith('/_coach/')) && await cache.match(request, { ignoreVary: true })) {
    // Not awaited: a cancelled clone settles only once the page has read its copy.
    void response.body?.cancel();
    return;
  }
  const body = await response.arrayBuffer();
  await cache.put(request, new Response(body, { status: response.status, headers: response.headers }));
}

// Push notifications (#199). The Worker sends only a fixed title and a
// dashboard path (src/lib/pushNotifications.ts); tapping the notification opens
// that path in the app. Nothing here touches the cache, so VERSION stays put.
const PUSH_FALLBACK = { title: 'Coach OS', url: '/dashboard' };

// Only same-origin dashboard pages can be opened from a notification.
function pushTarget(url) {
  try {
    const target = new URL(url, self.location.origin);
    if (target.origin === self.location.origin && (target.pathname === '/dashboard' || target.pathname.startsWith('/dashboard/'))) return target.href;
  } catch {}
  return new URL(PUSH_FALLBACK.url, self.location.origin).href;
}

self.addEventListener('push', (event) => {
  let payload = {};
  try { payload = event.data?.json() ?? {}; } catch {}
  const title = typeof payload.title === 'string' && payload.title ? payload.title : PUSH_FALLBACK.title;
  const url = pushTarget(typeof payload.url === 'string' ? payload.url : PUSH_FALLBACK.url);
  // The tag matches the page, so a second message replaces the first instead of
  // stacking. `renotify: true` ensures Android/Chrome still chimes and vibrates
  // when a new push replaces an undismissed one (e.g. a workout reminder
  // replacing an earlier "Coach updated your plan" on `/dashboard`). The query
  // counts: the weekly check-in (/dashboard/messages?compose=1, #409) must not
  // replace a "New message from Coach".
  const { pathname, search } = new URL(url);
  event.waitUntil(self.registration.showNotification(title, { icon: '/icons/icon-192.png', tag: pathname + search, renotify: true, data: { url } }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = pushTarget(event.notification.data?.url);
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = windows.find((client) => client.url === url) ?? windows.find((client) => new URL(client.url).origin === self.location.origin);
    if (open) {
      // The workout page picks today and reads the plan only when it loads, so
      // an open copy may show another day or an old plan: load it afresh (#406).
      const fresh = open.url === url && new URL(url).pathname !== '/dashboard';
      // A page focused as it is cannot tell that the push brought news, so tell
      // it; Messages refreshes its inbox on this (#524 L7).
      if (fresh) open.postMessage({ type: 'notification-refresh' });
      const shown = fresh ? open : await open.navigate(url).catch(() => null);
      if (shown) return shown.focus();
    }
    return self.clients.openWindow(url);
  })());
});

// The push service replaced or expired this device's subscription. Store the
// new one and drop the old row so pushes keep arriving without the client
// turning notifications on again. A failure here leaves the old row for the
// Worker to prune when the push service answers 404 or 410.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    const post = (path, body) => fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const old = event.oldSubscription;
    let next = event.newSubscription;
    if (!next && old?.options?.applicationServerKey) {
      next = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: old.options.applicationServerKey }).catch(() => null);
    }
    if (next) await post('/api/push/subscribe', next.toJSON()).catch(() => {});
    if (old && old.endpoint !== next?.endpoint) await post('/api/push/unsubscribe', { endpoint: old.endpoint }).catch(() => {});
  })());
});
