// Minimal service worker: it's what lets phones install the board as an app.
// It caches nothing. Every page and API call goes to the network as before, so the
// board never shows stale numbers and nothing private is stored on the phone.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {});
