# Temettü Takvimi

ABD ve BIST hisse, ETF ve fonlarının temettüsünü, tahvil ve eurobond kuponlarını ay ay net gelir, getiri ve vergi özetiyle
gösteren site (telefona kurulabilir). Vanilla JS + Supabase; derleme adımı ve paket bağımlılığı yok.
Yayın: https://valaiso.github.io/temettu/ (GitHub Pages, `main` / kök). Depo herkese açık.

## Yapı

| Yol | Ne |
|---|---|
| `index.html` | Sayfa iskeleti, sürüm etiketi, CDN betikleri (SRI `integrity` ile) |
| `app.js` | **Bütün istemci mantığı tek dosyada** (~2.500 satır, ~170 KB). Haritası aşağıda; baştan sona okuma |
| `style.css` | Stiller; kırılımlar 1100 / 860 (altında iki yarıyıllık takvim) / 640 / 380 px, aydınlık tema sondaki `[data-theme="light"]` bloğunda |
| `sw.js` | Çevrimdışı açılış ve push bildirimi |
| `dev.mjs` | Yerel sunucu; `/api` isteğini Edge Function koduna verir |
| `kap.json` | BIST kodu → KAP şirket sayfası bağlantısı. Temettü verisi değildir; yeni halka arz için elle güncellenir |
| `supabase/functions/temettu/index.ts` | Veri vekili (Edge Function) |
| `supabase/*.sql` | `temettu_state`, `temettu_push_subscriptions` tabloları (RLS'li) ve bildirim zamanlayıcısı |
| `scripts/temettu_push.py` | Günün temettü ve kupon/vade bildirimini telefona gönderir |
| `.github/workflows/bildirim.yml` | Tek iş akışı: hafta içi bildirim. Site yayını ya da veri güncellemesi yapmaz |
| `tests/` | `test_app_midas.py` (`app.js` fonksiyonlarını Node'da koşturur), `test_temettu_push.py` |
| `.claude/skills/temettu-yayin/` | Yayın öncesi kontrol, sürüm artırma, canlı doğrulama ve sahte Midas denemesi. Depoda değil, yalnızca bu bilgisayarda |
| `.claude/wt-fix/` | **Eski bir git worktree kopyası.** Aramalara katma, orada düzenleme yapma |
| `.claude/tasarim/` | Eski tasarım taslakları; uygulamaya bağlı değil |

## app.js haritası

Dosya `// ---------- Başlık ----------` yorumlarıyla bölünmüştür. Önce ilgili başlığı ya da fonksiyon adını ara, yalnızca orayı oku.

| Bölüm | İçinde |
|---|---|
| Depolama | `store`, `state`, `cache`, `save`, `saveCache` (localStorage `temettu.state`, `temettu.cache`) |
| Tarih yardımcıları, Biçimlendirme | `today`, `addDays`, `money`, `parseNum`, `toCur`; `ICONS`, `icon` |
| Veri | `api`, `apiBucket`, `applyFx`, `refresh` |
| Hesap | `TAX_RULES`, `taxRate`, `qtyAt`, `events`, `markSpecials`, `received`, `costBasis`, `lastCycle`, `projection`, `annualPerShare` |
| Görünüm | `render` (takvim, özet, kartlar), `renderLater`; özet kutularının süsleri: `WAVE`, `miniBars`, `sparkline` |
| Grafik sekmelerinin parçaları | `TYPES`, `typeOf`, `byType`, `holdingRows`, `kpiTiles`, `legendItems`; `renderMix` (Dağılım), `renderPortfolio` (Portföy). Tür renkleri `THEMES.*.types` içinde |
| Logolar, Tasarım | `BAD_LOGO`, `logoUrls`, `avatar`; `THEMES`, `applyTheme` |
| Grafikler | `drawChart` (`tune`: sekmeye özel ayar), `renderMonthly` (`chartYear`), `barTotals`, `growthSeries`, `twrIndex`, `LINE_NAMES`, `renderGrowth` |
| Vergi beyan sınırları, TCMB kuru, Yİ-ÜFE | `DECLARE_LIMITS`, `BOND_LIMITS`, `TAX_NOTICE`; `tcmbAt`, `ensureTcmb`; `UFE_LAST`, `UFE_MONTHLY`, `ufeRatio`. Vergi sayfası da burada: `saleTaxPreview`, `usTaxYear`, `ebTaxYear`, `renderTax`, `rulesSection` ("Sınır ve beyan bilgileri", yalnızca PC'de görünür), `downloadTaxCsv` |
| Etkileşim | `selectTab`, `showAddForm`, `setQty`, `commitSince`, arama ve dinleyiciler |
| Kalem ayrıntısı | `openDetail`, `detailBody`, `linkKap`; ardından Ayarlar (JSON yedek al/yükle) |
| Bulut eşitleme | `syncState`, `push`, `pull`, `schedulePush`, `sendChanges`, `sameData` |
| Midas ETF'leri | `pullMidas`, `heldFrom`, `poolCost`, `midasTrades`, `midasRecord` |
| Tahvil / eurobond | `couponDates`, `bondFlows`, `bondYield`, `applyBonds`, `bondProjection`, `logFromTrades` |
| Bildirimler (Web Push) | `enablePush`, `disablePush`, `paintPush`; en sonda açılış ve `checkVersion` |

Kalem şeması: `{symbol, name, market, type, log: [{d, q}]}`. Midas'tan gelende `src: 'midas'` ve `trades`; tahvilde `src: 'analiz'`, `bond`
ve `BOND:<id>` sembolü.

## Veri akışı

- **Fiyat ve temettü:** tarayıcı → Edge Function → Yahoo (arama, fiyat, USD/TRY), stockanalysis.com (temettü, ödeme günü), TCMB (kur, Yİ-ÜFE).
  Veritabanına yazılmaz; anlık çekilir, tarayıcıda önbelleğe alınır.
- **Portföy:** localStorage + Supabase `temettu_state`. README'deki "veriler yalnızca tarayıcıda" cümlesi eskidir.
- **Analiz projesiyle bağ:** aynı Supabase projesi ve aynı hesap. Midas işlemleri ve tahviller Analiz'in `portfolio_state` tablosundan
  **yalnızca okunur** (`pullMidas`). Zamanlayıcının kullandığı `ops.github_dispatch` de Analiz deposundaki `supabase/github-cron.sql`'den gelir.

## Komutlar

```
node dev.mjs                              # http://localhost:8787 (Node 23.6+; .claude/launch.json: temettu-takvimi)
python -m unittest discover -s tests      # testler; requests ve pywebpush gerekir, Node yoksa app.js testleri atlanır
```

Bildirim denemesi: GitHub Actions → "Temettü bildirimi" → Run workflow (`mod`: deneme).

## Yayın

- **`main`'e push = canlı yayın.**
- Her yayında `index.html`'de **üç yer birlikte** artırılır: `meta app-version`, `style.css?v=`, `app.js?v=` (biçim `YYYY-AA-GG.N`).
  Açık sayfa yeni sürümü `checkVersion` ile görüp kendini yeniler; artırılmazsa telefonda eski sürüm kalır.
- `sw.js`'teki `CACHE` adı her yayında değişmez, yalnızca saklama biçimi değişince.
- **Edge Function ve SQL push ile yayınlanmaz.** Kullanıcı Supabase panelinden elle yapıştırır: Edge Functions → **TEMETTU** → Code → Deploy.
  Ad büyük harflidir; küçük harfli `temettu` ayrı bir fonksiyon açar. "Verify JWT" kapalı kalmalı.

## Kritik kurallar

- **Canlı sitede yalnızca oku.** Oturum açıkken `save()` çağırma, localStorage'ı silme, kalem ekleme: boş ya da deneme portföy buluta yazılıp
  gerçek kayıtları ezebilir. Denemeyi giriş yapılmamış yerel sunucuda, uydurma veriyle yap.
- **Eşitleme mantığı** (`syncState`): boş cihaz dolu bulutu ezmez, iki taraf da değiştiyse kullanıcıya sorulur. Bu korumayı gevşetme.
- **Testler `app.js`'i regex ile keser:** `function ad(` satır başında başlamalı, `}` satır başında bitmeli; sabitler tek satırlık `const ad = …;`
  olmalı. Test edilen bir fonksiyona yeni bağımlılık ekleyince testteki listeyi de (`RECORD_FNS` vb.) güncelle.
- **`temettu_push.py`, `app.js`'in hesabını kopyalar** (`TAX_RULES`, `events`, `markSpecials`, `qtyAt`, `couponDates`, `bondFlows`).
  Birini değiştirince öbürünü de değiştir; eşlik testi (`TestSameAsSite`) yalnızca bir kısmını yakalar.
- `temettu-yayin` skill'indeki `yayin.py`, bu kopyalanan fonksiyonları ve yılla eskiyen sabitleri adıyla arar; ad değişirse `TWINS` listesini güncelle.
- Edge Function, `Origin`'i site ya da localhost olmayan isteği 403 ile reddeder.
- KAP'tan veri çekilmez, yalnızca bağlantı verilir (KAP dışarıdan isteği reddediyor).
- Actions çıktısı herkese açıktır: betik çıktısına tutar, sembol, ISIN ya da kullanıcı bilgisi yazma. Testlerde uydurma veri kullan.
- Chart.js ya da supabase-js sürümü değişirse `integrity` değeri de yenilenir.
- **Yılla eskiyen sabitler:** `DECLARE_LIMITS`, `BOND_LIMITS` (her yıl yeni satır), `TAX_NOTICE` (o satırla birlikte: tebliğin yılı, seri nosu, bağlantısı),
  `TL_GOV_BOND_ZERO.until` (2026-12-31) ve `BOND_ZERO_DECREE` (süreyi uzatan son karar), `UFE_LAST` / `UFE_MONTHLY`.

## Secret adları

GitHub: `SUPABASE_SERVICE_ROLE_KEY`, `VAPID_PRIVATE_KEY`. Supabase kasası: `github_dispatch_token`. `app.js`'teki `SB_KEY` ve
`VAPID_PUBLIC_KEY` herkese açık türdendir.

## Üslup

- Arayüz, yorumlar ve commit mesajları Türkçe; tanımlayıcılar İngilizce. Yayın commit'i "; sürüm YYYY-AA-GG.N" ile biter.
- `app.js`: `'use strict'`, 2 boşluk, tek tırnak. Yorumlar "neden"i anlatır.
- Dolar tahvilleri için arayüzde "Eurobond" denir. Kullanıcıyla Türkçe konuş.

## Bu notu güncel tut

Dosya yapısı, bir kural ya da komut değişince aynı işte bu dosyayı da düzelt. Not ile kod uyuşmazsa koda güven ve notu düzelt.
Buraya portföy bilgisi ya da günlük rakam yazma.
