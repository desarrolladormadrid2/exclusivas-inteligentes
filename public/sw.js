const CACHE_NAME = "exclusivas-unified-pwa-v1";
const SHELL = ["/pwa", "/cliente", "/manifest.webmanifest", "/pwa-icon.svg"];
const LEGACY_CACHES = ["exclusivas-pwa-shell-v3", "exclusivas-cliente-pwa-shell-v3"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => LEGACY_CACHES.includes(key)).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;
  if (request.mode !== "navigate") return;
  event.respondWith(fetch(request).catch(async () => {
    const cache = await caches.open(CACHE_NAME);
    return await cache.match(url.pathname) || await cache.match("/pwa");
  }));
});
