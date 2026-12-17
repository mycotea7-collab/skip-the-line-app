/* Build t186. Network-first for HTML/JS/CSS so a phone or installed PWA
   never keeps an old driver screen. A copy of each page is kept only as an
   offline fallback (driver offline mode); icons and the self-hosted map
   library may be cached too. API is always network. skipWaiting +
   clients.claim take over on this version.
   t186: a jammed connection (request hangs) falls back to the saved copy after
   a few seconds, and the driver login link /d?token=... and the home-screen
   start page / open the saved driver screen offline. */
const CACHE = 'stl-t186';
const APP_BUILD = 't186';
// Page / file loads wait at most this long for the network before using the saved copy.
const NET_TIMEOUT_MS = 5000;
const DRIVER_PAGE = '/driver.html';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(['/vendor/leaflet/leaflet.js', '/vendor/leaflet/leaflet.css']).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Fetch with a time limit. On timeout the request is aborted and the promise rejects.
function fetchWithTimeout(request, init, ms) {
  if (typeof AbortController === 'undefined') return fetch(request, init);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return fetch(request, { ...init, signal: ctrl.signal }).finally(() => clearTimeout(timer));
}

async function savedDriverPage() {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(DRIVER_PAGE, { ignoreSearch: true });
  if (hit) return hit;
  // Any saved copy of the driver page opened with a token.
  const keys = await cache.keys();
  const k = keys.find((r) => new URL(r.url).pathname === DRIVER_PAGE);
  return k ? cache.match(k) : null;
}

// The home-screen start page belongs to whoever signed in on this phone last:
// if a driver login was saved (saved by the driver page as a small marker), the
// driver screen opens; otherwise the customer home page is used as before.
async function driverLoginSaved() {
  try { return Boolean(await (await caches.open(CACHE)).match('/__stl_driver_login')); } catch { return false; }
}

async function offlineFallback(request, url, isPage) {
  const isNav = request.mode === 'navigate';
  if (isNav && (url.pathname === '/d' || url.pathname === '/driver' || url.pathname === DRIVER_PAGE)) {
    const d = await savedDriverPage();
    if (d) return d;
  }
  if (isNav && url.pathname === '/' && (await driverLoginSaved())) {
    const d = await savedDriverPage();
    if (d) return d;
  }
  const cached = (await caches.match(request)) || (isPage ? await caches.match(request, { ignoreSearch: true }) : null);
  return cached || new Response('Offline', { status: 503, statusText: 'Offline' });
}

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;
  if (url.pathname === '/__stl_driver_login') return; // marker lives only in the cache
  const name = url.pathname.split('/').pop() || '';
  const isPage = url.pathname === '/' || /\.(?:html?|js|css|webmanifest)$/i.test(url.pathname) || !name.includes('.');
  event.respondWith((async () => {
    try {
      const res = await fetchWithTimeout(event.request, { cache: isPage ? 'no-store' : 'default' }, NET_TIMEOUT_MS);
      // Gateway errors (restart / deploy) on a page load: use the saved copy if there is one.
      if (res && [502, 503, 504].includes(res.status) && event.request.mode === 'navigate') {
        const saved = await offlineFallback(event.request, url, isPage);
        if (saved && saved.status !== 503) return saved;
      }
      if (res && res.ok && res.type === 'basic') {
        // Pages too: always fetched fresh, the saved copy is only used when offline.
        const copy = res.clone();
        // A followed redirect (/d?token=... -> driver page) cannot be replayed for a
        // navigation, so it is not saved under its own URL; the driver page itself is
        // saved by the page (cacheForOffline).
        if (!res.redirected) caches.open(CACHE).then((cache) => cache.put(event.request, copy)).catch(() => {});
      }
      return res;
    } catch (e) {
      return offlineFallback(event.request, url, isPage);
    }
  })());
});
