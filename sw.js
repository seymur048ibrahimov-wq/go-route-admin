/* Go Route Admin — Service Worker
   1) Offline dəstəyi (PWABuilder və Play/TWA yoxlaması üçün)
   2) Firebase Cloud Messaging — tətbiq bağlı olanda push bildirişləri
   Bu fayl index.html ilə EYNİ qovluqda olmalıdır. */

const CACHE_PREFIX = 'go-route-admin-';
const CACHE = CACHE_PREFIX + 'v3';
const PRECACHE = [
  './',
  './index.html',
  './offline.html',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './maskable-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((c) => Promise.all(PRECACHE.map((u) => c.add(u).catch(() => null))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Yalnız öz saytımızın fayllarını idarə edirik. Firebase, xəritə, OSRM və s. birbaşa şəbəkədən gedir.
  if (url.origin !== self.location.origin) return;

  // Səhifə açılışı: əvvəl şəbəkə (həmişə ən son versiya), internet yoxdursa keş, o da yoxdursa offline.html
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
          return res;
        })
        .catch(() =>
          caches.match(req)
            .then((r) => r || caches.match('./index.html'))
            .then((r) => r || caches.match('./offline.html'))
        )
    );
    return;
  }

  // İkon, manifest və digər statik fayllar: keş, sonra şəbəkə
  event.respondWith(
    caches.match(req).then((cached) => cached || fetch(req).then((res) => {
      if (res && res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
      }
      return res;
    }))
  );
});

/* ---------- PUSH (FCM) ---------- */
// Bildirişi özümüz göstəririk. Firebase SDK-sı eyni ünvanda (github.io) istənilən səhifə, məsələn
// admin panel, ekranda açıq olanda bildirişi göstərmirdi.
self.addEventListener('push', (event) => {
  let p = {};
  try { p = event.data.json() || {}; } catch (e) {}
  const n = p.notification || {};
  const d = p.data || {};
  const title = n.title || d.title || '🔔 Go Route Admin';
  const options = {
    body: n.body || d.body || 'Yeni hadisə var — baxmaq üçün toxunun.',
    icon: n.icon || './icon-192.png',
    badge: './icon-96.png',
    tag: n.tag || d.orderId || 'goroute-order',
    renotify: true,
    requireInteraction: true,
    vibrate: [400, 150, 400, 150, 400],
    data: { url: (p.fcmOptions && p.fcmOptions.link) || d.url || './' }
  };
  event.waitUntil(Promise.all([
    self.registration.showNotification(title, options),
    self.clients.matchAll({ type: 'window' }).then((list) =>
      list.forEach((c) => c.postMessage({ type: 'goroute-push', title, body: options.body })))
  ]));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL((event.notification.data && event.notification.data.url) || './', self.registration.scope).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if (c.url.startsWith(self.registration.scope) && 'focus' in c) return c.focus();
      }
      return self.clients.openWindow(target);
    })
  );
});
