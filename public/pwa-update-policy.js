// Legacy clients migrate once; clients with the update button wait for a click.
self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    if (!self.registration.active) return;
    try {
      const cache = await caches.open('mynotion-update-policy-v1');
      const ready = await cache.match(new URL('__prompt_ready__', self.registration.scope).href);
      if (!ready) await self.skipWaiting();
    } catch {
      // Storage failures must not force an update over an active editor.
    }
  })());
});
