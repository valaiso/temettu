/* Servis çalışanı: Temettü bildirimlerini gösterir (ETF temettüsünün ödeme günü, tahvil/eurobond kupon ve vade
   günü; scripts/temettu_push.py gönderir). Önbellek tutmaz, sitenin isteklerine karışmaz. */

const HOME = new URL('./', self.location).href; // https://valaiso.github.io/temettu/
const ICON = new URL('icon-192.png', HOME).href;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { body: event.data?.text() || '' }; }
  event.waitUntil(self.registration.showNotification(data.title || 'Temettü', {
    body: data.body || '',
    icon: ICON,
    badge: ICON,
    tag: data.tag || 'temettu',
    renotify: true,
    data: { url: new URL(data.url || './', HOME).href },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = event.notification.data?.url || HOME;
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
    const open = windows.find((client) => client.url.startsWith(HOME));
    return open ? open.focus() : self.clients.openWindow(url);
  }));
});
