// Ne met en cache que les fichiers de l'app. Les appels à l'IA ne passent jamais par ici.
const CACHE = 'journal-v1';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'core.js', 'manifest.webmanifest', 'icons/180.png', 'icons/192.png', 'icons/512.png'];
self.addEventListener('install', e => e.waitUntil(
  caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('journal-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim())));
const SHELL = new Set(FILES.map(f => new URL(f, self.registration.scope).href));
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || !SHELL.has(e.request.url)) return;
  e.respondWith(fetch(e.request).then(r => {
    if (r.ok) { const copy = r.clone(); e.waitUntil(caches.open(CACHE).then(c => c.put(e.request, copy))); }
    return r;
  }).catch(() => caches.match(e.request)));
});
