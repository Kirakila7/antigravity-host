// Only the public shell is available offline. Transcripts, pairing URLs and all API traffic stay network-only.
const cacheName = 'antigravity-host-shell-1.0.0';
const assets = ['/index.html', '/app.css', '/app.js', '/ui.js', '/palette.js', '/markdown.js', '/conversations.js',
  '/i18n.js', '/terminal.js', '/composer-context.js', '/snippets.js', '/done-view.js',
  '/inspector.js', '/files.js', '/composer.js', '/alerts.js', '/arena.js', '/telemetry.js',
  '/icons.svg', '/mark.svg', '/manifest.json', '/icon-192.png', '/icon-512.png'];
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
self.addEventListener('notificationclick', event => {
  const { sessionId, messageId } = event.notification.data || {};
  event.notification.close();
  if (!sessionId) return;
  event.waitUntil((async () => {
    const [client] = await self.clients.matchAll({ type: 'window' });
    if (client) {
      await client.focus();
      client.postMessage({ type: 'open-session', sessionId, messageId });
    } else await self.clients.openWindow('/?' + new URLSearchParams({ session: sessionId, turn: messageId }));
  })());
});
