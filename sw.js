const SHELL_CACHE = 'uknpdpd-shell-v11';
const ACTIVE_BATCH_CACHE = 'uknpdpd-active-batch';

const SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.json',
  './icon.svg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== SHELL_CACHE && k !== ACTIVE_BATCH_CACHE)
          .map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Fitur Materi: FULL ONLINE (network-only, 0 byte cache di penyimpanan HP)
  if (url.pathname.includes('/data/materi/')) {
    event.respondWith(fetch(event.request));
    return;
  }

  // Chunk soal dikelola manual oleh app.js (on-demand + hapus batch lama)
  if (url.pathname.includes('/data/chunks/')) {
    event.respondWith(
      caches.open(ACTIVE_BATCH_CACHE).then((cache) =>
        cache.match(event.request).then((cached) => cached || fetch(event.request))
      )
    );
    return;
  }

  // Manifest: network-first agar selalu dapat daftar stase/batch terbaru, fallback ke cache
  if (url.pathname.endsWith('/data/manifest.json')) {
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          const clone = res.clone();
          caches.open(SHELL_CACHE).then((cache) => cache.put(event.request, clone));
          return res;
        })
        .catch(() => caches.match(event.request))
    );
    return;
  }

  // App shell: network-first, fallback ke cache
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (event.request.method === 'GET' && url.origin === self.location.origin) {
          const clone = res.clone();
          caches.open(SHELL_CACHE).then((cache) => cache.put(event.request, clone));
        }
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});
