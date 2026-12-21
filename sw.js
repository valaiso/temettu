/* Servis çalışanı. İki işi var:
   1) Temettü bildirimlerini gösterir (ETF temettüsünün ödeme günü, tahvil/eurobond kupon ve vade günü; scripts/temettu_push.py gönderir).
   2) Siteyi internet yokken de açar: sayfa dosyaları önce ağdan istenir, alınamazsa son kayıtlı kopya verilir.
   Veri istekleri (Supabase), hisse logoları ve yerel /api hiç saklanmaz ve bu dosyadan geçmez. */

const HOME = new URL('./', self.location).href; // https://valaiso.github.io/temettu/
const ICON = new URL('icon-192.png', HOME).href;

// ---------- Çevrimdışı açılış ----------
const CACHE = 'temettu-site-v1'; // saklama biçimi değişirse artırılır; eski kayıtlar silinir
const NAV_TIMEOUT = 4000;        // ağ bu sürede yanıt vermezse sayfa kayıtlı kopyadan açılır (indirme arkada sürer)
const CDN = ['https://cdnjs.cloudflare.com/ajax/libs/Chart.js/', 'https://cdn.jsdelivr.net/npm/@supabase/']; // sürümü sabit, içeriği değişmez
const FONTS = ['https://fonts.googleapis.com/', 'https://fonts.gstatic.com/'];
const startsWithAny = (url, list) => list.some((p) => url.startsWith(p));

// Kaydeder; aynı dosyanın eski sürümlerini (?v=…) siler, böylece her yayında kayıt büyümez.
async function put(key, res) {
  const cache = await caches.open(CACHE);
  await cache.put(key, res);
  const url = new URL(typeof key === 'string' ? key : key.url);
  if (!url.searchParams.has('v')) return;
  for (const k of await cache.keys()) {
    const u = new URL(k.url);
    if (u.origin === url.origin && u.pathname === url.pathname && u.search !== url.search) await cache.delete(k);
  }
}

// İlk kurulumda sayfa ve kullandığı dosyalar kaydedilir (adları index.html'den okunur, burada liste tutulmaz).
async function precache() {
  const res = await fetch(HOME, { cache: 'no-cache' });
  if (!res.ok) return;
  const html = await res.clone().text();
  await put(HOME, res);
  const urls = [...html.matchAll(/(?:href|src)="([^"#]+)"/g)].map((m) => new URL(m[1], HOME).href)
    .filter((u) => u !== HOME && (u.startsWith(HOME) || startsWithAny(u, CDN)));
  await Promise.all([...new Set(urls)].map(async (u) => {
    try { const r = await fetch(u, { mode: 'cors' }); if (r.ok) await put(u, r); } catch { /* sonraki açılışta kaydedilir */ }
  }));
}

async function networkFirst(event, key, timeout) {
  const net = fetch(event.request).then((res) => {
    if (res.ok && res.type === 'basic') event.waitUntil(put(key, res.clone()).catch(() => {}));
    return res;
  });
  // Yeni sayfa kaydedilip yeni app.js/style.css henüz indirilmemişse bir önceki sürümü verilir (?v= yok sayılır).
  const saved = async () => { const c = await caches.open(CACHE); return (await c.match(key)) || c.match(key, { ignoreSearch: true }); };
  if (timeout) {
    event.waitUntil(net.catch(() => {}));
    const first = await Promise.race([net.catch(() => null), new Promise((ok) => setTimeout(ok, timeout, null))]);
    return first || (await saved()) || net;
  }
  try { return await net; } catch (e) { const hit = await saved(); if (hit) return hit; throw e; }
}
// Sürümlü dosya (app.js?v=…, style.css?v=…) yayından sonra değişmez: tam o sürümün kayıtlı kopyası varsa o verilir. Ağ yavaşken
// kayıtlı eski sayfa açılırsa kendi sürümüyle çalışır; GitHub Pages ?v='yi yok saydığı için ağdan en yeni app.js gelirdi ve eski
// sayfayla uyuşmayıp açılışı bozabilirdi. Yerel geliştirmede dosyalar sürüm artırılmadan değiştiği için her zaman ağdan.
const DEV = ['localhost', '127.0.0.1'].includes(self.location.hostname);
async function versioned(event) {
  const hit = await (await caches.open(CACHE)).match(event.request);
  return hit || networkFirst(event, event.request.url);
}
async function cacheFirst(event) {
  const hit = await (await caches.open(CACHE)).match(event.request);
  if (hit) return hit;
  const res = await fetch(event.request);
  if (res.ok) event.waitUntil(put(event.request, res.clone()).catch(() => {}));
  return res;
}
async function staleWhileRevalidate(event) {
  const hit = await (await caches.open(CACHE)).match(event.request);
  const net = fetch(event.request).then((res) => {
    if (res.ok || res.type === 'opaque') event.waitUntil(put(event.request, res.clone()).catch(() => {}));
    return res;
  });
  if (!hit) return net;
  event.waitUntil(net.catch(() => {}));
  return hit;
}

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(precache().catch(() => {})); // ağ hatası kurulumu (ve bildirimleri) engellemesin
});
self.addEventListener('activate', (event) => event.waitUntil((async () => {
  for (const name of await caches.keys()) if (name.startsWith('temettu-') && name !== CACHE) await caches.delete(name);
  await self.clients.claim();
})()));

self.addEventListener('fetch', (event) => {
  const req = event.request;
  // no-store: sitenin yeni sürüm denetimi; her zaman doğrudan ağa gider.
  if (req.method !== 'GET' || req.cache === 'no-store' || req.headers.has('range')) return;
  if (req.url.startsWith(HOME)) {
    const url = new URL(req.url);
    if (url.pathname.endsWith('/api')) return; // yerel geliştirme sunucusunun veri adresi
    if (req.mode === 'navigate') event.respondWith(networkFirst(event, url.pathname === new URL(HOME).pathname ? HOME : req.url, NAV_TIMEOUT));
    else event.respondWith(!DEV && url.searchParams.has('v') ? versioned(event) : networkFirst(event, req.url));
  } else if (startsWithAny(req.url, CDN)) event.respondWith(cacheFirst(event));
  else if (startsWithAny(req.url, FONTS)) event.respondWith(staleWhileRevalidate(event));
});

// ---------- Bildirimler ----------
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
