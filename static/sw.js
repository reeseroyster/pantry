// Minimal service worker so Pantry installs cleanly as a PWA.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
