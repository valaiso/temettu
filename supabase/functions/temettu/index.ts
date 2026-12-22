// Temettü verisi (Supabase Edge Function, canlıdaki adı TEMETTU): tarayıcı Yahoo Finance'e doğrudan erişemediği (CORS)
// için arama ve temettü geçmişi bu fonksiyon üzerinden çekilir. Ödeme tarihleri stockanalysis.com'dan, bulunamazsa
// Yahoo'nun ex-tarihlerinden tahmin edilir.
//
//   GET ?q=coca                    -> hisse / ETF / fon arama (ABD + Borsa İstanbul)
//   GET ?symbols=KO,TUPRS.IS       -> her sembol için temettü geçmişi, sıradaki ex/ödeme tarihi, günlük kapanışlar ve
//                                     USD/TRY kuru. &from=YYYY-MM-DD verilirse kapanışlar, &fxFrom=YYYY-MM-DD verilirse
//                                     kur geçmişi o günden (birkaç gün öncesinden) başlar; verilmezse 10 yıllık gelir.
//   GET ?fxFrom=YYYY-MM-DD         -> yalnızca USD/TRY kuru ve o günden bu yana geçmişi
//   GET ?tcmb=2026-12-09,2026-10-16 -> o günlerin TCMB USD döviz alış kuru (o gün açıklanmadıysa önceki iş günününki)
//   GET ?ufe=1                     -> Yİ-ÜFE aylık değişimleri (%, TCMB; 2014 öncesi ÜFE)
//
// Yalnızca sitenin adresinden (ve yerelden) gelen isteklere yanıt verir: Origin başlığı olmayan ya da başka bir siteden
// gelen istek 403 alır. Bildirim betiği (scripts/temettu_push.py) sitenin adresini Origin olarak gönderir.
//
// Yayınlama: Supabase → Edge Functions → TEMETTU → Code: bu dosyanın tamamını yapıştır → Deploy.
// "Verify JWT" kapalı olsun (fonksiyon yalnızca herkese açık piyasa verisi okur). Küçük harfli "temettu" ayrı bir
// fonksiyon açar; site onu kullanmaz.
//
// Aynı dosya yerelde de çalışır: `node dev.mjs` bu dosyadaki handler'ı kullanır.

const ALLOWED_ORIGIN = "https://valaiso.github.io";
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36";
const SYMBOL_RE = /^[A-Z0-9][A-Z0-9.\-=^]{0,14}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_SYMBOLS = 40;
const MAX_TCMB_DATES = 40;
const DAY = 86400000, MIN = 60000, HOUR = 3600000;

const originOk = (origin) => !!origin && (origin === ALLOWED_ORIGIN || LOCAL_ORIGIN.test(origin));

function cors(origin) {
  return {
    "Access-Control-Allow-Origin": originOk(origin) ? origin : ALLOWED_ORIGIN,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Vary": "Origin",
  };
}

// Biçimleyici saat dilimi başına bir kez kurulur: 10 yıllık fiyat dizisinin her günü için yeniden kurmak saniyeler alıyordu.
const dateFmt = {};
function isoDate(ms, timeZone = "UTC") {
  dateFmt[timeZone] ||= new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  const parts = dateFmt[timeZone].formatToParts(new Date(ms));
  const v = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${v.year}-${v.month}-${v.day}`;
}
const shiftIso = (iso, days) => new Date(Date.parse(iso) + days * DAY).toISOString().slice(0, 10);

// Dış istek: yanıt gelmezse süre sonunda kesilir (site 30 saniye bekler).
const get = (url, headers = {}, ms = 12000, extra = {}) => fetch(url, { headers: { "User-Agent": UA, ...headers }, signal: AbortSignal.timeout(ms), ...extra });
async function getJson(url, headers = {}) {
  const res = await get(url, { "Accept": "application/json", ...headers });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}

// ---------- Bellek içi önbellek ----------
// Sunucu örneği sıcakken aynı veri yeniden Yahoo'dan, stockanalysis'ten ya da TCMB'den istenmez. Süresi dolan ya da
// sınır aşılınca en eski kayıt atılır. Aynı anda gelen aynı istek tek bir dış isteğe bağlanır.
const memo = new Map();  // semboller, kur, arama, Yİ-ÜFE
const daily = new Map(); // TCMB günlük kurları (küçük, çok sayıda)
const pending = new Map();
async function cached(store, max, key, ttl, fn) {
  const hit = store.get(key);
  if (hit && Date.now() < hit.until) { store.delete(key); store.set(key, hit); return hit.value; }
  if (pending.has(key)) return pending.get(key);
  const job = (async () => {
    try {
      const value = await fn();
      const life = typeof ttl === "function" ? ttl(value) : ttl;
      if (value != null && life > 0) {
        store.delete(key);
        store.set(key, { value, until: Date.now() + life });
        while (store.size > max) store.delete(store.keys().next().value);
      }
      return value;
    } finally {
      pending.delete(key);
    }
  })();
  pending.set(key, job);
  return job;
}
const remember = (key, ttl, fn) => cached(memo, 300, key, ttl, fn);

// ---------- Yahoo ----------
// quoteSummary (ödeme tarihi) çerez + crumb ister; bir kez alınıp bir süre saklanır.
let session = null;
async function yahooSession() {
  if (session && Date.now() - session.at < 30 * MIN) return session;
  const res = await get("https://fc.yahoo.com", {}, 8000, { redirect: "manual" });
  const raw = typeof res.headers.getSetCookie === "function"
    ? res.headers.getSetCookie()
    : (res.headers.get("set-cookie") || "").split(/,(?=\s*[A-Za-z0-9_]+=)/);
  const cookie = raw.map((c) => c.split(";")[0].trim()).filter(Boolean).join("; ");
  const crumbRes = await get("https://query1.finance.yahoo.com/v1/test/getcrumb", { "Cookie": cookie }, 8000);
  const crumb = (await crumbRes.text()).trim();
  if (!crumbRes.ok || !crumb || crumb.includes("<")) throw new Error("crumb alınamadı");
  session = { cookie, crumb, at: Date.now() };
  return session;
}

async function calendar(symbol) {
  try {
    const s = await yahooSession();
    const url = `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(symbol)}?modules=calendarEvents&crumb=${encodeURIComponent(s.crumb)}`;
    const data = await getJson(url, { Cookie: s.cookie });
    const c = data?.quoteSummary?.result?.[0]?.calendarEvents || {};
    const pay = c.dividendDate?.raw, ex = c.exDividendDate?.raw;
    return {
      nextPay: Number.isFinite(pay) ? isoDate(pay * 1000) : null,
      nextEx: Number.isFinite(ex) ? isoDate(ex * 1000) : null,
    };
  } catch {
    session = null;
    return { nextPay: null, nextEx: null };
  }
}

// stockanalysis.com: ex-tarihi + gerçek ödeme tarihi (açıklanmış gelecek temettü dahil). ABD hisse/ETF ve BIST.
// Aynı yanıttaki özet tablodan dağıtım oranı (payout ratio), kesintisiz artış yılı ve ödeme sıklığı da alınır.
async function stockAnalysis(symbol, market, type) {
  const code = symbol.replace(/\.IS$/, "").toLowerCase();
  const paths = market === "TR" ? [`a/IST-${code.toUpperCase()}`] : type === "ETF" ? [`e/${code}`, `s/${code}`] : [`s/${code}`, `e/${code}`];
  for (const p of paths) {
    try {
      const j = await getJson(`https://stockanalysis.com/api/symbol/${p}/dividend`);
      const hist = j?.data?.history;
      if (!Array.isArray(hist) || !hist.length) continue;
      const iso = (s) => (ISO_RE.test(s || "") ? s : null);
      const divs = hist
        .map((h) => ({ ex: iso(h.dt), amt: Number(String(h.amt).replace(/[^0-9.]/g, "")), pay: iso(h.pay) }))
        .filter((d) => d.ex && d.amt > 0)
        .sort((a, b) => a.ex.localeCompare(b.ex));
      if (!divs.length) continue;
      const t = j.data.infoTable || {};
      const val = (v) => (typeof v === "string" && v.trim() && !/^(n\/a|-)$/i.test(v.trim()) ? v.trim() : null);
      const info = { payoutRatio: val(t.payoutRatio), growthYears: val(t.years), frequency: val(t.frequency) };
      return { divs, info };
    } catch { /* sonraki yolu dene */ }
  }
  return null;
}

// Yahoo grafiğinden günlük kapanışlar (bölünmeye göre düzeltilmiş, temettüye göre düzeltilmemiş).
function closes(chart, tz) {
  const ts = chart.timestamp || [];
  const cl = chart.indicators?.quote?.[0]?.close || [];
  const out = [];
  for (let i = 0; i < ts.length; i++) {
    const c = Number(cl[i]);
    if (!(c > 0)) continue;
    const d = isoDate(ts[i] * 1000, tz);
    const v = Math.round(c * 10000) / 10000;
    if (out.length && out[out.length - 1][0] === d) out[out.length - 1][1] = v; else out.push([d, v]);
  }
  return out;
}

async function symbolData(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=10y&interval=1d&events=div`;
  const chart = (await getJson(url))?.chart?.result?.[0];
  if (!chart) return null;
  const meta = chart.meta || {};
  const tz = meta.exchangeTimezoneName || "UTC";
  const px = closes(chart, tz);
  const market = symbol.endsWith(".IS") ? "TR" : "US";
  const type = String(meta.instrumentType || "EQUITY").toUpperCase();
  const base = {
    symbol,
    name: meta.longName || meta.shortName || symbol,
    currency: meta.currency || (market === "TR" ? "TRY" : "USD"),
    price: Number(meta.regularMarketPrice) || null,
    type,
    market,
    px, // günlük kapanış [[YYYY-MM-DD, fiyat], ...] (birikimli getiri grafiği için)
  };

  // Yahoo'nun 10 yıllık temettü listesi (yalnızca ex-tarihi ve tutar; ödeme günü yok).
  const yahooDivs = Object.values(chart.events?.dividends || {})
    .map((d) => ({ ex: isoDate(d.date * 1000, tz), amt: Number(d.amount), pay: null }))
    .filter((d) => d.amt > 0)
    .sort((a, b) => a.ex.localeCompare(b.ex));
  let lag = market === "TR" ? 2 : type === "ETF" ? 4 : 21;

  const sa = await stockAnalysis(symbol, market, type);
  if (sa) {
    // stockanalysis yalnızca son ~5 yılı verir ve sunucudan bakıldığında yeni açıklanan temettüde birkaç gün geride
    // kalabilir. Bu yüzden ondan eski ve yeni Yahoo temettüleri eklenir. En yenisinin ödeme günü Yahoo takviminden
    // alınır; bulunamazsa sitede piyasaya göre tipik gecikmeyle tahmin edilir.
    const gap = (a, b) => (Date.parse(b) - Date.parse(a)) / DAY;
    const first = sa.divs[0].ex, last = sa.divs[sa.divs.length - 1].ex;
    const older = yahooDivs.filter((d) => gap(d.ex, first) > 5);
    const newer = yahooDivs.filter((d) => gap(last, d.ex) > 5);
    const cal = newer.length ? await calendar(symbol) : { nextEx: null, nextPay: null };
    // Ödeme günü bilinmeyenlerde tahmin: bu kalemin son ödemelerindeki ex-tarihi → ödeme günü farkının ortancası.
    const lags = sa.divs.filter((d) => d.pay).slice(-8).map((d) => gap(d.ex, d.pay)).filter((n) => n >= 0 && n <= 75).sort((a, b) => a - b);
    if (lags.length >= 3) lag = Math.round(lags[lags.length >> 1]);
    return { ...base, divs: [...older, ...sa.divs, ...newer], info: sa.info, nextEx: cal.nextEx, nextPay: cal.nextPay, lag, source: "stockanalysis" };
  }

  // Yedek: Yahoo temettü geçmişi (yalnızca ex-tarihi). Ödeme günü sıradaki temettüden ya da
  // piyasaya göre tipik gecikmeden tahmin edilir.
  const cal = await calendar(symbol);
  const divs = yahooDivs;
  if (cal.nextPay && cal.nextEx) {
    const diff = Math.round((Date.parse(cal.nextPay) - Date.parse(cal.nextEx)) / DAY);
    if (diff >= 0 && diff <= 75) lag = diff;
  }
  return { ...base, divs, info: null, nextEx: cal.nextEx, nextPay: cal.nextPay, lag, source: "yahoo" };
}

// Güncel USD/TRY ve 10 yıllık günlük geçmiş (geçmiş değerleri o günün kuruyla çevirmek için).
async function usdTry() {
  try {
    const j = await getJson("https://query1.finance.yahoo.com/v8/finance/chart/USDTRY=X?range=10y&interval=1d");
    const chart = j?.chart?.result?.[0];
    // Günlük kayıtların saati Londra gece yarısıdır: UTC'ye göre okununca yaz saatinde bir önceki güne yazılıyordu.
    return { rate: Number(chart?.meta?.regularMarketPrice) || null, hist: chart ? closes(chart, chart.meta?.exchangeTimezoneName || "Europe/London") : [] };
  } catch { return { rate: null, hist: [] }; }
}

const US_EXCHANGES = new Set(["NYQ", "NMS", "NGM", "NCM", "PCX", "ASE", "BTS", "NAS", "NYS", "PNK", "OQB", "OQX", "CBO"]);

async function search(q) {
  const run = async (term) => {
    const url = `https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(term)}&quotesCount=12&newsCount=0&listsCount=0&enableFuzzyQuery=true`;
    const j = await getJson(url);
    return (j.quotes || [])
      .filter((x) => ["EQUITY", "ETF", "MUTUALFUND"].includes(x.quoteType))
      .filter((x) => x.symbol?.endsWith(".IS") || (!x.symbol?.includes(".") && (US_EXCHANGES.has(x.exchange) || x.quoteType === "MUTUALFUND")))
      .map((x) => ({
        symbol: x.symbol,
        name: x.longname || x.shortname || x.symbol,
        type: x.quoteType,
        market: x.symbol.endsWith(".IS") ? "TR" : "US",
        exchange: x.exchDisp || x.exchange,
      }));
  };
  let results = await run(q);
  // BIST kodu yazıldıysa (ör. "TUPRS") .IS ile de dene.
  if (/^[A-Za-z0-9]{3,6}$/.test(q) && !results.some((r) => r.symbol === `${q.toUpperCase()}.IS`)) {
    try { results = [...results, ...(await run(`${q.toUpperCase()}.IS`))]; } catch { /* yok say */ }
  }
  const seen = new Set();
  return results.filter((r) => !seen.has(r.symbol) && seen.add(r.symbol)).slice(0, 10);
}

// ---------- TCMB ----------
// Yurt dışı temettü ve kuponun, alış/satış bedelinin TL karşılığı için o günün TCMB döviz alış kuru kullanılır.
// Kurlar her iş günü 15:30'da açıklanır; hafta sonu, tatil ya da 15:30 öncesi için dosya yoktur (404) ve önceki iş
// gününün kuru alınır. Geçmiş günlerin sonucu değişmediği için sunucu açık kaldıkça saklanır.
const TCMB_XML = (iso) => { const [y, m, d] = iso.split("-"); return `https://www.tcmb.gov.tr/kurlar/${y}${m}/${d}${m}${y}.xml`; };
async function tcmbDay(iso) {
  const res = await get(TCMB_XML(iso), {}, 20000); // TCMB bağlantısı zaman zaman ~10 saniyede kurulur
  if (res.status === 404) return 0; // o gün kur açıklanmadı
  if (!res.ok) throw new Error(`TCMB ${res.status}`);
  const usd = (await res.text()).match(/CurrencyCode="USD"[\s\S]*?<ForexBuying>\s*([\d.]+)\s*<\/ForexBuying>/)?.[1];
  if (!usd) throw new Error("TCMB dosyası okunamadı");
  return Number(usd);
}
async function tcmbRate(iso) {
  const todayTr = isoDate(Date.now(), "Europe/Istanbul");
  const start = iso > todayTr ? todayTr : iso;
  for (let k = 0; k < 12; k++) {
    const d = shiftIso(start, -k);
    const usd = await cached(daily, 3000, `tcmb:${d}`, (v) => (v > 0 || d < todayTr ? Infinity : 20 * MIN), () => tcmbDay(d));
    if (usd > 0) return [usd, d];
  }
  return null;
}
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]).catch(() => null); }
  }));
  return out;
}

// Yİ-ÜFE aylık değişimleri: TCMB'nin üretici fiyatları tablosu (Ay-Yıl | yıllık ÜFE | yıllık Yİ-ÜFE | aylık ÜFE | aylık Yİ-ÜFE).
// 2014 öncesinde Yİ-ÜFE sütunu boş; o aylar için aynı serinin devamı olan ÜFE (2003=100) kullanılır.
const UFE_PAGE = "https://www.tcmb.gov.tr/wps/wcm/connect/TR/TCMB+TR/Main+Menu/Istatistikler/Enflasyon+Verileri/Uretici+Fiyatlari";
async function ufeMonthly() {
  const res = await get(UFE_PAGE, { "Accept": "text/html" }, 20000);
  if (!res.ok) throw new Error(`TCMB ${res.status}`);
  const html = await res.text();
  const out = {};
  for (const row of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
    const c = [...row[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g)].map((x) => x[1].replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").trim());
    const k = c[0]?.match(/^(\d{2})-(\d{4})$/);
    if (!k || c.length < 5) continue;
    const v = Number((c[4] || c[3]).replace(",", "."));
    if ((c[4] || c[3]) && Number.isFinite(v)) out[`${k[2]}-${k[1]}`] = v;
  }
  if (Object.keys(out).length < 12) throw new Error("Yİ-ÜFE tablosu okunamadı");
  return out;
}

export async function handler(req) {
  const origin = req.headers.get("Origin");
  const headers = { ...cors(origin), "Content-Type": "application/json; charset=utf-8" };
  const json = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), { status, headers: { ...headers, ...extra } });
  if (!originOk(origin)) return json({ ok: false, error: "bu adresten erişim yok" }, 403);
  if (req.method === "OPTIONS") return new Response("ok", { headers });
  if (req.method !== "GET") return json({ ok: false, error: "yalnızca GET" }, 405);
  const p = new URL(req.url).searchParams;
  const dateParam = (k) => (ISO_RE.test(p.get(k) || "") ? p.get(k) : null);
  try {
    const q = (p.get("q") || "").trim();
    if (q) {
      if (q.length > 40) return json({ ok: false, error: "arama çok uzun" }, 400);
      const results = await remember(`q:${q.toLowerCase()}`, HOUR, () => search(q));
      return json({ ok: true, results }, 200, { "Cache-Control": "public, max-age=3600" });
    }

    if (p.has("tcmb")) {
      const dates = [...new Set(p.get("tcmb").split(",").map((s) => s.trim()).filter((s) => ISO_RE.test(s)))].slice(0, MAX_TCMB_DATES);
      if (!dates.length) return json({ ok: false, error: "tcmb için tarih gerekli" }, 400);
      const rates = await mapLimit(dates, 4, tcmbRate);
      const tcmb = Object.fromEntries(dates.map((d, i) => [d, rates[i]]).filter(([, r]) => r));
      if (!Object.keys(tcmb).length) return json({ ok: false, error: "TCMB kuru alınamadı" }, 502);
      return json({ ok: true, tcmb }, 200, { "Cache-Control": "public, max-age=3600" });
    }

    if (p.has("ufe")) {
      const ufe = await remember("ufe", 12 * HOUR, ufeMonthly);
      return json({ ok: true, ufe }, 200, { "Cache-Control": "public, max-age=43200" });
    }

    const symbols = [...new Set((p.get("symbols") || "").split(",")
      .map((s) => s.trim().toUpperCase()).filter((s) => SYMBOL_RE.test(s)))].slice(0, MAX_SYMBOLS);
    const from = dateParam("from"), fxFrom = dateParam("fxFrom");
    if (!symbols.length && !fxFrom) return json({ ok: false, error: "q, symbols, tcmb ya da ufe gerekli" }, 400);
    const [entries, fx] = await Promise.all([
      Promise.all(symbols.map(async (s) => [s, await remember(`sym:${s}`, 15 * MIN, () => symbolData(s)).catch(() => null)])),
      remember("fx", (v) => (v.rate ? 15 * MIN : 0), usdTry),
    ]);
    // Kapanışlar ve kur geçmişi istenen günün biraz öncesinden başlar (hafta sonu ve tatilde o güne bir önceki kapanış gerekir).
    const pxFrom = from && shiftIso(from, -10), histFrom = fxFrom && shiftIso(fxFrom, -10);
    const data = Object.fromEntries(entries.filter(([, d]) => d)
      .map(([s, d]) => [s, pxFrom ? { ...d, px: d.px.filter((x) => x[0] >= pxFrom) } : d]));
    const hist = histFrom ? fx.hist.filter((x) => x[0] >= histFrom) : fx.hist;
    return json({ ok: true, from, fxFrom, fx: { USDTRY: fx.rate, USDTRY_HIST: hist }, data }, 200, { "Cache-Control": "public, max-age=1800" });
  } catch (e) {
    return json({ ok: false, error: String(e?.message || e) }, 502);
  }
}

// Supabase (Deno) üzerinde sunucuyu başlat; Node'dan içe aktarıldığında yalnızca handler kullanılır.
if (typeof globalThis.Deno !== "undefined") globalThis.Deno.serve(handler);
