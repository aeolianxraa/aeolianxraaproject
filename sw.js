const SHELL_CACHE = 'uknpdpd-shell-v42';
const ACTIVE_BATCH_CACHE = 'uknpdpd-active-batch';

const SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './firebase-config.js',
  './sync-logic.js',
  './firebase-client.js',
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
  // Jangan pernah mencegat request non-GET atau cross-origin (Firebase Auth/Firestore/CDN/Audius)
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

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

  // Manifest: network-first (no-store) agar selalu dapat jumlah soal & stase terbaru saat online
  if (url.pathname.endsWith('/data/manifest.json')) {
    event.respondWith(
      fetch(event.request, { cache: 'no-store' })
        .then((res) => {
          if (res && res.ok) {
            const clone = res.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put('./data/manifest.json', clone));
          }
          return res;
        })
        .catch(() => caches.match('./data/manifest.json', { ignoreSearch: true }))
    );
    return;
  }

  // App shell: network-first, fallback ke cache
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res && res.status === 200) {
          const clone = res.clone();
          caches.open(SHELL_CACHE).then((cache) => cache.put(event.request, clone));
        }
        return res;
      })
      .catch(() => caches.match(event.request, { ignoreSearch: true }))
  );
});
