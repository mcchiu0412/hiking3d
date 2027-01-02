// Service worker: app shell + map tiles, so the app works without signal.
const SHELL = 'beta-shell-v10'; // the trial copy under /beta/ keeps its own store, apart from the released app's
const TILES = 'tiles-v1'; // must match TILE_CACHE in app.js
const SHELL_FILES = [
  './', 'index.html', 'style.css', 'app.js', 'team.js', 'trip.js', 'weather.js', 'manifest.webmanifest', 'peaks.json', 'huts.json',
  'vendor/maplibre-gl.js', 'vendor/maplibre-gl.css',
  'icons/yushan-180.png', 'icons/yushan-192.png', 'icons/yushan-512.png',
];
const TILE_HOSTS = ['tile.happyman.idv.tw', 'wmts.nlsc.gov.tw', 'a.tile.opentopomap.org', 's3.amazonaws.com'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL)
    .then((c) => c.addAll(SHELL_FILES.map((f) => new Request(f, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) {
      if (k.startsWith('beta-shell-') && k !== SHELL) await caches.delete(k); // only my own older stores: the released app's are not mine to clear
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (TILE_HOSTS.includes(url.hostname)) {
    // Tiles: cache first; anything fetched is kept for offline use.
    e.respondWith((async () => {
      const cache = await caches.open(TILES);
      const hit = await cache.match(req.url, { ignoreVary: true });
      if (hit) return hit;
      try {
        const res = await fetch(req);
        if (res.ok) cache.put(req.url, res.clone()).catch(() => {});
        return res;
      } catch (err) {
        return Response.error();
      }
    })());
    return;
  }

  if (url.origin === self.location.origin) {
    e.respondWith((async () => {
      const cache = await caches.open(SHELL);
      const key = url.origin + url.pathname; // saved without the ?v=… part, so there is one copy per file
      // The map library and icons never change: saved copy first.
      if (/\/(vendor|icons)\//.test(url.pathname)) {
        const hit = await cache.match(key);
        if (hit) return hit;
      }
      // Everything else: newest from the network when there is one (4 s limit), otherwise the saved copy.
      // The host's CDN keeps a file for up to 10 minutes, so the page itself is asked for with a throwaway
      // query; it then names app.js and style.css with their version, which the CDN treats as new files.
      const isPage = req.mode === 'navigate' || url.pathname.endsWith('/') || url.pathname.endsWith('/index.html');
      try {
        const res = await Promise.race([
          fetch(isPage ? key + '?_=' + Date.now() : req.url, { cache: 'no-store' }),
          new Promise((_, reject) => setTimeout(() => reject(new Error('slow')), 4000)),
        ]);
        if (res.ok) cache.put(key, res.clone()).catch(() => {});
        return res;
      } catch (err) {
        return (await cache.match(key)) || Response.error();
      }
    })());
  }
});
