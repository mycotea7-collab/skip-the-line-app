/* Build t181 (assets t181b). Network-first for HTML/JS/CSS so a phone or installed PWA
   never keeps an old driver screen. A copy of each page is kept only as an
   offline fallback (driver offline mode); icons may be cached too. API is
   always network. skipWaiting + clients.claim take over on this version. */
const CACHE = 'stl-t181b';
const APP_BUILD = 't181';

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;
  const name = url.pathname.split('/').pop() || '';
  const isPage = url.pathname === '/' || /\.(?:html?|js|css|webmanifest)$/i.test(url.pathname) || !name.includes('.');
  event.respondWith((async () => {
    try {
      const res = await fetch(event.request, { cache: isPage ? 'no-store' : 'default' });
      if (res && res.ok && res.type === 'basic') {
        // Pages too: always fetched fresh, the saved copy is only used when offline.
        const copy = res.clone();
        caches.open(CACHE).then((cache) => cache.put(event.request, copy)).catch(() => {});
      }
      return res;
    } catch (e) {
      const cached = (await caches.match(event.request)) || (isPage ? await caches.match(event.request, { ignoreSearch: true }) : null);
      return cached || new Response('Offline', { status: 503, statusText: 'Offline' });
    }
  })());
});
