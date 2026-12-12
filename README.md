# Dividend Investing

ABD ve BIST hisse / ETF / fonlarının hangi ay ne kadar temettü ödeyeceğini gösteren kişisel sayfa.

- Arama kutusundan sembol bul (KO, SCHD, TUPRS…), adet ve ilk alış tarihini gir.
- Takvim: her ay hangi kalemin ödeme yaptığı ve net tutarı (stopaj düşülmüş).
- Kartlar: adet (tıklayıp değiştirilebilir), alınan temettü, yıllık beklenen ve verim.
- Grafikler: aylık alınan / beklenen temettü; birikimli getiri (yatırılan, değer, değer + temettü) ve temettü geliri, 1 hafta – başından beri.
- ABD temettüsü için yıllık vergi beyan sınırı kontrolü (`DECLARE_LIMITS`, GVK 86/1-d).

Stopaj her ödemenin tarihindeki yasal orana göre otomatik uygulanır (`app.js` içindeki `TAX_RULES` tablosu):
BIST %15 (22.12.2024 öncesi %10), BIST'teki GYO ve diğer yatırım ortaklıkları %0, ABD %20 (W-8BEN ile).

Adet değiştikçe o günün tarihiyle kaydedilir, böylece geçmiş günler bozulmaz. Veriler yalnızca tarayıcıda
(localStorage) tutulur; cihaz değiştirirken **Ayarlar → Yedeği indir / yükle** kullanılır.

## Veri kaynağı

Tarayıcı Yahoo / stockanalysis.com'a doğrudan erişemediği (CORS) için arada küçük bir Supabase Edge Function var:
[supabase/functions/temettu/index.ts](supabase/functions/temettu/index.ts)

- Arama: Yahoo Finance
- Temettü geçmişi + gerçek ödeme tarihleri: stockanalysis.com (ABD hisse/ETF ve BIST); bulunamazsa Yahoo
- USD/TRY kuru: Yahoo; vergi hesabında ve CSV dökümlerinde TCMB döviz alış (alınamazsa Yahoo kapanışı)
- Yİ-ÜFE (satış kazancında maliyet endekslemesi): TCMB

## Kurulum

1. **Fonksiyon:** canlıdaki fonksiyonun adı büyük harfle `TEMETTU`; site bu adrese istek atar. Küçük harfli `temettu`
   ayrı bir fonksiyon olur ve site onu kullanmaz. Güncellemek için: Supabase → Edge Functions → `TEMETTU` → *Code* →
   [`index.ts`](supabase/functions/temettu/index.ts) içeriğini yapıştır → *Deploy*. Ayarlarda **Verify JWT** kapalı kalmalı.
2. **Site:** GitHub'da yeni depo (ör. `temettu`) → depodaki dosyaları yükle
   → Settings → Pages → *Deploy from a branch* → `main` / `(root)`.
3. Adres `https://valaiso.github.io/temettu/` olur. Fonksiyon yalnızca `valaiso.github.io` ve localhost'tan gelen istekleri kabul eder
   (`Origin` başlığı olmayan istek 403 alır; bildirim betiği bu başlığı gönderir).
4. Her yayında `index.html` içindeki üç sürüm yazısı (`app-version`, `style.css?v=`, `app.js?v=`) birlikte artırılır.
   Chart.js ya da supabase-js sürümü değişirse `integrity` özeti de yenilenmeli, yoksa tarayıcı dosyayı çalıştırmaz.

## Telefon bildirimi

İş günleri 09:00'da (TR) o gün ödemesi olan kalemler telefona bildirilir:

- **ETF temettüsü:** ödeme günü; tutar ex-tarihten önceki gün elde tutulan adetle, stopaj düşülmüş (net).
- **Tahvil / eurobond** (Analiz'de dekontla eklenenler): kupon günü ve vade günü. Hafta sonuna düşen ödeme
  Pazartesi bildirilir; satılan tahvil satış gününden sonra bildirim üretmez.

Giriş yapınca üstte zil çıkar; dokununca o cihaz hesaba eklenir (iPhone'da önce *Ana Ekrana Ekle*, iOS 16.4+).
Gönderen: [`scripts/temettu_push.py`](scripts/temettu_push.py), [`.github/workflows/bildirim.yml`](.github/workflows/bildirim.yml).
Anahtar Analiz'in bildirim anahtarıyla aynıdır (yeni anahtar üretilmez). Kurulum (bir kez):

1. Supabase → SQL Editor: [`supabase/temettu_push_subscriptions.sql`](supabase/temettu_push_subscriptions.sql).
2. GitHub → bu depo → Settings → Secrets and variables → Actions → *New repository secret*:
   `VAPID_PRIVATE_KEY` (Analiz'deki `vapid-private-key.pem` dosyasının içeriği) ve `SUPABASE_SERVICE_ROLE_KEY`.
3. GitHub'ın zamanlayıcısı iş atladığı için: Supabase'deki GitHub anahtarına bu depoyu ekle ve
   [`supabase/temettu_bildirim_cron.sql`](supabase/temettu_bildirim_cron.sql) dosyasını çalıştır (adımlar dosyada).

Deneme: Actions → *Temettü bildirimi* → *Run workflow* (`mod: deneme`; `tarih` ile bir kupon günü önceden denenebilir).
Testler: `python -m unittest discover -s tests` (`pip install requests pywebpush`).

## Yerelde çalıştırma

```bash
node dev.mjs
```

http://localhost:8787 — aynı fonksiyon kodunu Node üzerinde çalıştırır (Node 23.6+).
