// Only the public shell is available offline. Transcripts, pairing URLs and all API traffic stay network-only.
const cacheName = 'antigravity-host-shell-0.3.0';
const assets = ['/index.html', '/app.css', '/app.js', '/ui.js', '/palette.js', '/markdown.js', '/conversations.js',
  '/inspector.js', '/arena.js', '/telemetry.js', '/icons.svg', '/mark.svg', '/manifest.json', '/icon-192.png', '/icon-512.png'];
self.addEventListener('install', event => {
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(assets)));
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('antigravity-host-shell-') && key !== cacheName) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', event => {
  const req = event.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  const entry = url.pathname === '/' ? '/index.html' : url.pathname;
  if (!assets.includes(entry)) return;
  event.respondWith(fetch(req).catch(async () => (await caches.open(cacheName)).match(entry)));
});
