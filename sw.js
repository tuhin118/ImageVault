const CACHE_PREFIX = 'imagevault-';
const CACHE_NAME = 'imagevault-shell-v1.1.0';

const CORE_SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './icons/icon.svg',
  './css/tokens.css',
  './css/base.css',
  './css/components.css',
  './css/animations.css',
  './js/app.js',
  './js/cloud-admin.js',
  './js/db.js',
  './js/image-processor.js',
  './js/storage-stats.js',
  './js/settings.js',
  './js/ui.js'
];

const OPTIONAL_ICON_ASSETS = [
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(CORE_SHELL_ASSETS);
    await Promise.allSettled(
      OPTIONAL_ICON_ASSETS.map(async (url) => {
        const response = await fetch(url, { cache: 'no-cache' });
        if (response.ok) {
          await cache.put(url, response);
        }
      })
    );
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
        .map((oldKey) => caches.delete(oldKey))
    );
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Never cache dynamic backend /api/*, /a/* share pages, or /media/* assets in App Shell
  const apiBasePath = new URL('./api/', self.location.href).pathname;
  const shareBasePath = new URL('./a/', self.location.href).pathname;
  const mediaBasePath = new URL('./media/', self.location.href).pathname;
  if (
    url.pathname.startsWith(apiBasePath)
    || url.pathname.startsWith(shareBasePath)
    || url.pathname.startsWith(mediaBasePath)
  ) {
    return;
  }

  // Navigation requests: Network-first with cached App Shell fallback for offline support
  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const networkResponse = await fetch(request);
        if (networkResponse && networkResponse.ok) {
          const cache = await caches.open(CACHE_NAME);
          cache.put('./index.html', networkResponse.clone());
        }
        return networkResponse;
      } catch {
        const cachedIndex = await caches.match('./index.html');
        return cachedIndex || Response.error();
      }
    })());
    return;
  }

  // Static App Shell assets: Cache-first for instant mobile startup
  event.respondWith((async () => {
    const cached = await caches.match(request);
    if (cached) return cached;

    try {
      const networkResponse = await fetch(request);
      if (networkResponse && networkResponse.ok && networkResponse.type === 'basic') {
        const cache = await caches.open(CACHE_NAME);
        cache.put(request, networkResponse.clone());
      }
      return networkResponse;
    } catch {
      return Response.error();
    }
  })());
});
