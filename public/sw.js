// Minimal service worker so browsers treat the dashboard as an installable app.
// It caches nothing: the dashboard always talks live to the server.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
