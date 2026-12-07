// Minimal pass-through service worker for PWA standalone installation.
// Never caches authenticated API responses or tokens.
self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", () => {
  // Network-only: let browser handle requests directly on 127.0.0.1.
});
