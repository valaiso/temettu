'use strict';

// Yerelde (node dev.mjs) /api, GitHub Pages'te Supabase fonksiyonu kullanılır.
const API = ['localhost', '127.0.0.1'].includes(location.hostname)
  ? '/api'
  : 'https://jqmfvinbzgqyitqquzdc.supabase.co/functions/v1/TEMETTU';

const MONTHS = ['Oca', 'Şub', 'Mar', 'Nis', 'May', 'Haz', 'Tem', 'Ağu', 'Eyl', 'Eki', 'Kas', 'Ara'];
const MONTHS_FULL = ['Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran', 'Temmuz', 'Ağustos', 'Eylül', 'Ekim', 'Kasım', 'Aralık'];
let calSel = 0; // telefon takviminde seçili ay (0: içinde bulunulan ay)
const COLORS = ['#5badff', '#fa8288', '#ffaf69', '#56d9bf', '#ad94ff', '#75d1fa', '#f19cd5', '#b3d97c', '#8fa8ff', '#e8a58c', '#7ddc94', '#d9a6ff'];
const DAY = 86400000;
const CACHE_TTL = 15 * 60 * 1000; // fiyatlar gün içinde değiştiği için veriler 15 dakikadan eskiyse yeniden çekilir

// ---------- Depolama ----------
const store = {
  get(key, fallback) { try { const v = JSON.parse(localStorage.getItem(key)); return v ?? fallback; } catch { return fallback; } },
  // Yazılabildiyse true; depolama doluysa ya da özel pencerede false.
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; } },
  remove(key) { try { localStorage.removeItem(key); } catch { /* yok say */ } },
};
const state = Object.assign(
  { holdings: [], cur: 'USD', filter: 'ALL', growthMode: 'value', range: '1Y', chartTab: 'monthly', theme: 'dark' },
  store.get('temettu.state', {}),
);
delete state.chart;
delete state.tax; // eski sürümdeki elle girilen stopaj ayarı artık kullanılmıyor
const loadedAt = state.updatedAt || 0; // sayfa açıldığında bu cihazdaki kaydın zamanı (syncedAt'i henüz olmayan eski kayıtta kullanılır)
const cache = Object.assign({ data: {}, fx: null, fxHist: [], at: 0, tcmb: {} }, store.get('temettu.cache', {}));
// Portföy kaydı her şeyden önce gelir: depolama doluysa sunucudan yeniden alınabilen önbellek silinip yeniden denenir.
function saveState() {
  if (store.set('temettu.state', state)) return;
  store.remove('temettu.cache');
  if (!store.set('temettu.state', state)) setStatus('Tarayıcı depolaması dolu: değişiklik bu cihaza kaydedilemedi.');
}
// dataChanged: hisse/adet değiştiyse true (buluta gönderilir); yalnızca görünüm tercihi değiştiyse false.
function save(dataChanged = true) {
  if (dataChanged) state.updatedAt = Math.max(Date.now(), (state.updatedAt || 0) + 1); // öteki cihazın saati ilerideyse de her değişiklik öncekinden yenidir
  saveState();
  if (dataChanged) schedulePush();
}
// Önbelleğin kaydedilen kopyası küçük tutulur: tahvil verisi (her açılışta yeniden hesaplanır) ve portföyde olmayıp
// 24 saattir bakılmayan semboller yazılmaz. Yer yetmezse önce portföy dışındakiler, sonra fiyat geçmişleri bırakılır
// (bir sonraki açılışta yeniden çekilir). Bellekteki önbellek olduğu gibi kalır (Midas eşitlemesi tür bilgisini oradan okur).
function saveCache() {
  const held = new Set(state.holdings.map((h) => h.symbol)), now = Date.now(), t = today();
  const entries = Object.entries(cache.data).filter(([s]) => !s.startsWith('BOND:'));
  // Bugünün TCMB kuru 15:30'da açıklandığından bugüne ait sonuç kalıcı yazılmaz.
  const tcmb = Object.fromEntries(Object.entries(cache.tcmb || {}).filter(([d]) => d < t));
  const write = (keep, slim = false) => store.set('temettu.cache', {
    ...cache, tcmb, fxHist: slim ? [] : cache.fxHist, fxFrom: slim ? '9999' : cache.fxFrom,
    data: Object.fromEntries(entries.filter(keep).map(([s, d]) => [s, slim ? { ...d, px: undefined, fetchedAt: 0 } : d])),
  });
  if (write(([s, d]) => held.has(s) || now - (d.fetchedAt || 0) < DAY)) return;
  if (write(([s]) => held.has(s))) return;
  if (!write(([s]) => held.has(s), true)) store.remove('temettu.cache');
}

// ---------- Tarih yardımcıları (ISO YYYY-MM-DD, UTC hesap) ----------
const today = () => new Date().toLocaleDateString('en-CA');
const addDays = (iso, n) => new Date(Date.parse(iso) + n * DAY).toISOString().slice(0, 10);
const addYears = (iso, n) => { const [y, m, d] = iso.split('-').map(Number); return new Date(Date.UTC(y + n, m - 1, d)).toISOString().slice(0, 10); };
const monthKey = (iso) => iso.slice(0, 7);
const addMonths = (key, n) => { const [y, m] = key.split('-').map(Number); const d = new Date(Date.UTC(y, m - 1 + n, 1)); return d.toISOString().slice(0, 7); };
const trDate = (iso) => new Date(iso + 'T00:00:00').toLocaleDateString('tr-TR', { day: 'numeric', month: 'short', year: 'numeric' });
const EX_RULE = 'Temettü hakkı için ex-tarihten önceki işlem günü kapanışında hisseye sahip olmalısınız.';

// ---------- Biçimlendirme ----------
const fmtCache = {};
function money(v, cur, digits = 2) {
  if (!Number.isFinite(v)) return '—';
  const k = cur + digits;
  fmtCache[k] ||= new Intl.NumberFormat('tr-TR', { style: 'currency', currency: cur, minimumFractionDigits: digits, maximumFractionDigits: digits });
  return fmtCache[k].format(v);
}
const qtyFmt = new Intl.NumberFormat('tr-TR', { maximumFractionDigits: 6 });
const BOND_UNIT = 1000; // kartta ve takvimde 1 adet tahvil = 1.000 nominal
// Kartta kısa adet: 1 ve üstü en çok 2 ondalık (3,555483 → 3,56); küçük kesirli adet 2 anlamlı basamak (0,008949 → 0,0089).
const qtyShortFmt = new Intl.NumberFormat('tr-TR', { maximumFractionDigits: 2 });
const qtySmallFmt = new Intl.NumberFormat('tr-TR', { maximumSignificantDigits: 2 });
const qtyShort = (v) => (v > 0 && v < 1 ? qtySmallFmt : qtyShortFmt).format(v);
const short = (sym) => (sym.startsWith('BOND:') ? state.holdings.find((h) => h.symbol === sym)?.label || 'TAHVİL' : sym.replace(/\.IS$/, ''));
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// "2,5" → 2,5 · "1.500" → 1500 · "1.234,5" → 1234,5 · "0.125" ve "2.5" → ondalık (kesirli ABD hisseleri için).
function parseNum(s) {
  let v = String(s).trim().replace(/\s/g, '');
  if (v.includes(',')) v = v.replace(/\./g, '').replace(',', '.');
  else if (/^[1-9]\d{0,2}(\.\d{3})+$/.test(v)) v = v.replace(/\./g, '');
  return v ? Number(v) : NaN;
}

// Çizgi ikonlar (Lucide, ISC lisansı): özet kutuları, takvim başlığı ve vergi bölümleri.
const ICONS = {
  wallet: '<path d="M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1"/><path d="M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4"/>',
  calendar: '<path d="M8 2v3M16 2v3M3 9h18M8 13h.01M12 13h.01M16 13h.01M8 17h.01M12 17h.01M16 17h.01"/><rect x="3" y="3" width="18" height="18" rx="2"/>',
  got: '<path d="M17 7 7 17M17 17H7V7"/>',
  layers: '<path d="M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z"/><path d="M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12"/><path d="M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17"/>',
  user: '<circle cx="12" cy="8" r="5"/><path d="M20 21a8 8 0 0 0-16 0"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
  us: '<path d="M10 18v-7M14 18v-7M18 18v-7M6 18v-7M3 22h18"/><path d="M11.119 2.205a2 2 0 0 1 1.762 0l7.84 3.846A.5.5 0 0 1 20.5 7h-17a.5.5 0 0 1-.22-.949z"/>',
  eb: '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20M2 12h20"/>',
  sale: '<path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"/><path d="M14 2v5a1 1 0 0 0 1 1h5M10 9H8M16 13H8M16 17H8"/>',
  hist: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5M12 7v5l4 2"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  open: '<path d="M7 7h10v10M7 17 17 7"/>',
};
const icon = (name, cls = '') => `<svg class="ic${cls ? ` ${cls}` : ''}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

function toCur(value, from, to = state.cur) {
  if (from === to) return value;
  const fx = cache.fx || cache.fxHist?.at(-1)?.[1]; // güncel kur yoksa geçmişteki son kur
  if (!fx) return NaN;
  if (from === 'USD' && to === 'TRY') return value * fx;
  if (from === 'TRY' && to === 'USD') return value / fx;
  return NaN;
}

// ---------- Veri ----------
// Sunucu 30 saniyede yanıt vermezse istek kesilir; böylece takılan bir istek sonraki yenilemeleri kilitlemez.
const API_TIMEOUT = 30000;
async function api(params, fresh = false) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), API_TIMEOUT);
  try {
    const res = await fetch(`${API}?${new URLSearchParams(params)}`, { cache: fresh ? 'reload' : 'default', signal: ctrl.signal });
    let j;
    try { j = await res.json(); } catch { throw new Error(`sunucu yanıtı okunamadı (HTTP ${res.status})`); }
    if (!j.ok) throw new Error(j.error || `sunucu hatası (HTTP ${res.status})`);
    return j;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`sunucu ${API_TIMEOUT / 1000} saniyede yanıt vermedi`);
    if (e instanceof TypeError) throw new Error('bağlantı kurulamadı');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// Fiyat ve kur geçmişi yalnızca gereken günden itibaren istenir (veri ve depolama küçük kalsın): bir kalemin kapanışları
// ilk alış gününden, USD/TRY geçmişi portföydeki en eski ilk alış gününden. Sunucu istenen günü yanıtta geri yazar;
// yazmıyorsa (eski sürüm) 10 yıllık tam geçmiş gelmiştir ('0000').
const pxNeed = (sym) => state.holdings.find((h) => h.symbol === sym)?.log?.[0]?.d || today();
const fxNeed = () => state.holdings.map((h) => h.log?.[0]?.d).filter(Boolean).sort()[0] || today();
function applyFx(j) {
  if (j.fx?.USDTRY) { cache.fx = j.fx.USDTRY; cache.fxAt = Date.now(); }
  if (j.fx?.USDTRY_HIST?.length) { cache.fxHist = j.fx.USDTRY_HIST; cache.fxFrom = j.fxFrom || '0000'; }
}
const apiBucket = () => ({ v: 3, t: Math.floor(Date.now() / CACHE_TTL) }); // v: yanıt biçimi; t: HTTP önbelleği en çok 15 dk

let refreshing = false;
const loading = new Set(); // verisi şu an istenen semboller: bu sırada "veri yok"/"güncellenemedi" uyarısı gösterilmez
async function refresh(symbols = state.holdings.filter((h) => !h.bond).map((h) => h.symbol), force = false) {
  symbols = symbols.filter((s) => !s.startsWith('BOND:'));
  const stale = (s) => { const d = cache.data[s]; return !d || !d.px || Date.now() - (d.fetchedAt || 0) > CACHE_TTL || (d.pxFrom || '0000') > pxNeed(s); };
  const need = force ? symbols : symbols.filter(stale);
  // Kur ayrıca istenir: hiç yoksa (ör. yalnızca tahvil var), eskidiyse ya da ilk alış tarihi geriye alındı ve geçmiş yetmiyorsa.
  const fxShort = !cache.fx || !cache.fxHist?.length || Date.now() - (cache.fxAt || 0) > CACHE_TTL || (cache.fxFrom || '0000') > fxNeed();
  if (!need.length && !fxShort) { symbols.forEach((s) => loading.delete(s)); return; }
  need.forEach((s) => loading.add(s));
  if (refreshing) { setTimeout(() => refresh(symbols, force), 1500); return; } // süren yenileme bitince tekrar dene
  refreshing = true;
  setStatus('Veriler güncelleniyor…');
  try {
    const from = need.map(pxNeed).sort()[0];
    const j = await api({ ...(need.length ? { symbols: need.join(','), from } : {}), fxFrom: fxNeed(), ...apiBucket() }, force);
    const now = Date.now();
    for (const [s, d] of Object.entries(j.data || {})) cache.data[s] = { ...d, fetchedAt: now, pxFrom: j.from || '0000' };
    applyFx(j);
    cache.at = now;
    saveCache();
    const missing = need.filter((s) => !j.data?.[s]);
    setStatus(`Güncellendi: ${new Date().toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' })}` +
      (cache.fx ? ` · USD/TRY ${cache.fx.toFixed(2).replace('.', ',')}` : '') +
      (missing.length ? ` · veri bulunamadı: ${missing.join(', ')}` : ''));
  } catch (e) {
    setStatus(`Veri alınamadı (${e.message}). Kayıtlı veriler gösteriliyor.`);
  }
  refreshing = false;
  need.forEach((s) => loading.delete(s));
  render();
}

function setStatus(text) { document.getElementById('status').textContent = text; }

// ---------- Hesap ----------
// Stopaj oranları ödeme tarihine göre otomatik uygulanır. Mevzuat değişirse yalnızca bu tablo güncellenir.
//  - BIST: 9286 sayılı Cumhurbaşkanı Kararı (RG 22.12.2024) ile %10 → %15.
//  - BIST yatırım ortaklıkları (GYO, GSYO, menkul kıymet YO): %0.
//  - ABD: Türkiye–ABD çifte vergilendirme anlaşması, W-8BEN veren bireysel yatırımcı için %20.
const TAX_RULES = {
  TR: [{ from: '0000-01-01', rate: 10 }, { from: '2024-12-22', rate: 15 }],
  US: [{ from: '0000-01-01', rate: 20 }],
};
const INVESTMENT_TRUST = /yat[iı]r[iı]m\s+ortakl[iı][gğ][iı]|\bG(YO|SYO)\b/i;
function isInvestmentTrust(h) {
  return h.market === 'TR' && (INVESTMENT_TRUST.test(cache.data[h.symbol]?.name || h.name || '') || /GYO$/.test(short(h.symbol)));
}
// TL Devlet tahvili, Hazine bonosu ve Hazine kira sertifikası (geçici 67): stopaj alış tarihine göre belirlenir.
// 22.12.2021 – 31.12.2026 arasında alınanlarda %0 (son uzatma: 11444 sayılı Cumhurbaşkanı Kararı, RG 20.06.2026); süre yeniden
// uzatılırsa "until" ve altındaki karar bilgisi güncellenir. Bu aralığın dışında alınanlarda %10. Eurobond kuponundan Türkiye'de stopaj kesilmez.
// Şirketlerin TL tahvillerinde oran bilinmediği için stopaj uygulanmaz.
const TL_GOV_BOND_ZERO = { from: '2021-12-22', until: '2026-12-31' };
const BOND_ZERO_DECREE = { no: 11444, date: '2026-06-20', url: 'https://www.resmigazete.gov.tr/eskiler/2026/06/20260620-4.pdf' };
function bondTaxRate(b) {
  if (bondTaxClass(b) !== 'tl' || !(/^TR[TD]/i.test(b.isin || '') || /hazine|devlet/i.test(b.name || ''))) return 0;
  return b.buyDate >= TL_GOV_BOND_ZERO.from && b.buyDate <= TL_GOV_BOND_ZERO.until ? 0 : 10;
}
function taxRate(h, iso = today()) {
  if (h.bond) return bondTaxRate(h.bond);
  if (isInvestmentTrust(h)) return 0;
  let rate = 0;
  for (const r of TAX_RULES[h.market] || []) if (iso >= r.from) rate = r.rate;
  return rate;
}
const net = (h, iso) => 1 - taxRate(h, iso) / 100;
const curOf = (h) => cache.data[h.symbol]?.currency || (h.market === 'TR' ? 'TRY' : 'USD');

function qtyAt(h, iso) {
  let q = 0;
  for (const e of h.log) { if (e.d <= iso) q = e.q; else break; }
  return q;
}

// Her temettü: ex-tarihi, hisse başı tutar ve (tahmini) ödeme tarihi.
function events(h) {
  const info = cache.data[h.symbol];
  if (!info) return [];
  // Kupon planı. Dekonttaki tutar (Analiz'deki gibi) hesaba geçen, stopaj kesilmiş tutardır: her yerde stopaj düşüldüğü için
  // burada brüte çevrilir (stopajlı TL tahvilde kesinti iki kez düşülmesin).
  if (h.bond) return info.divs.map((d) => ({ ex: d.ex, amt: d.actual ? d.amt / net(h, d.pay) : d.amt, pay: d.pay, payKnown: true, actual: d.actual }));
  const list = info.divs.map((d) => {
    const pay = d.pay || (info.nextPay && info.nextEx === d.ex ? info.nextPay : null);
    return { ex: d.ex, amt: d.amt, pay: pay || addDays(d.ex, info.lag), payKnown: !!pay };
  });
  markSpecials(list);
  // Açıklanmış ama grafikte henüz görünmeyen bir sonraki temettü (tutar = son olağan tutar, tahmini).
  const last = list.at(-1);
  if (info.nextEx && last && info.nextEx > last.ex && Date.parse(info.nextEx) - Date.parse(last.ex) > 20 * DAY) {
    const amt = ([...list].reverse().find((e) => !e.special) || last).amt;
    list.push({ ex: info.nextEx, amt, pay: info.nextPay || addDays(info.nextEx, info.lag), payKnown: !!info.nextPay, estAmt: true });
  }
  return list;
}

// Tek seferlik (ekstra) temettü: düzenli ödeyen bir kalemde, çevresindeki ödemelerin medyanının 2,5 katını aşan tutar
// (ör. COST'un özel temettüleri). Yılda 1-2 kez ödeyenlerde (çoğu BIST hissesi) tutar zaten değişken olduğundan bakılmaz.
function markSpecials(list) {
  for (const e of list) {
    const t = Date.parse(e.ex);
    const around = list.filter((x) => Math.abs(Date.parse(x.ex) - t) <= 400 * DAY).map((x) => x.amt).sort((a, b) => a - b);
    if (around.length >= 6) e.special = e.amt > around[around.length >> 1] * 2.5;
  }
}

// Ödemesi gerçekleşmiş ve ex-tarihinden önce elde tutulan hisseler için alınan net temettüler.
function received(h, until = today()) {
  const out = [];
  for (const e of events(h)) {
    if (e.pay > until) continue;
    const held = qtyAt(h, addDays(e.ex, -1));
    if (held > 0) out.push({ pay: e.pay, value: held * e.amt * net(h, e.pay) });
  }
  return out;
}
// Elde kalan adedin alış maliyeti (kalemin kendi para biriminde), ortalama maliyet yöntemiyle: satışta ortalama maliyet düşülür.
// Midas'tan gelenlerde gerçek alış fiyatı ve komisyon, elle girilenlerde adet artışları o günün kapanışıyla. Tahvilde ödenen tutar.
function costBasis(h) {
  if (h.bond) return h.bond.paid > 0 ? h.bond.paid : null;
  const px = cache.data[h.symbol]?.px;
  const ops = h.trades?.length ? h.trades.map((tr) => ({ q: tr.q, n: tr.q * tr.p + (tr.f || 0) }))
    : h.log.map((e, i, a) => { const q = e.q - (a[i - 1]?.q || 0); return { q, n: q > 0 ? q * (lastAt(px, e.d) || NaN) : 0 }; });
  let qty = 0, cost = 0;
  for (const o of ops) {
    if (o.q > 0) { qty += o.q; cost += o.n; } else if (o.q < 0 && qty > 0) { const sell = Math.min(qty, -o.q); cost -= (cost * sell) / qty; qty -= sell; }
  }
  return qty > 1e-9 && cost > 0 ? cost : null;
}

// Alınan temettülerin seçili para birimindeki toplamı; her ödeme kendi günündeki USD/TRY kuruyla çevrilir.
const receivedIn = (h, from = '0000') => received(h).reduce((s, r) => (r.pay >= from ? s + convAt(r.value, curOf(h), r.pay) : s), 0);

// Düzenli (aylık/çeyreklik) ödeyen ABD hisselerinde gelecek ödemeler en son tutarla tahmin edilir (temettü artışları
// yansır). ETF ve fonlarda tutar her ödemede değiştiği (çeyrek sonu ödemeleri büyük olabildiği) için, BIST'te ise tutarlar
// yıldan yıla çok değiştiği ve taksitler eşit olmadığı için geçen yılın aynı dönemdeki tutarları kullanılır.
const isFund = (h) => ['ETF', 'MUTUALFUND'].includes(String(cache.data[h.symbol]?.type || h.type || '').toUpperCase());
const isRegular = (h, n) => h.market !== 'TR' && n >= 3 && !isFund(h);

// BIST'te yılda kaç ödeme yapıldığı (son 3 takvim yılının ortancası). Ödeme günleri yıldan yıla birkaç hafta
// kaydığından 350 günlük pencere bazen fazladan bir ödeme yakalar; bu sayı onu engeller. Taksit sayısını yeni artıran
// şirketlerde ortanca geride kaldığı için lastCycle son iki yılın gerçek ödeme sayısına da bakar.
function paysPerYear(evs, iso) {
  const y = Number(iso.slice(0, 4));
  const key = `ppy${y}`;
  if (evs[key] !== undefined) return evs[key];
  const counts = [y - 3, y - 2, y - 1].map((yr) => evs.filter((e) => !e.special && e.ex.startsWith(String(yr))).length)
    .filter((n) => n > 0).sort((a, b) => a - b);
  return (evs[key] = counts.length ? counts[counts.length >> 1] : 0);
}
// Son bir yıllık döngünün olağan temettüleri (iso tarihine kadar ex-tarihi gelmiş olanlar).
function lastCycle(h, evs, iso, yearOf = iso) {
  const normal = evs.filter((e) => !e.special && e.ex <= iso);
  const last = normal.at(-1);
  if (!last) return [];
  // Bir yıl sonrasına yakın (ödeme aralığının yarısından az) yeni bir ödemesi olan eski kayıt aynı dönemin geçen yılkidir: atılır.
  const dropRepeats = (list, most) => {
    const gaps = list.slice(1).map((e, i) => daysBetween(list[i].ex, e.ex)).sort((a, b) => a - b);
    const tol = Math.min(most, (gaps[gaps.length >> 1] || 2 * most) / 2);
    return list.filter((e, i) => !list.slice(i + 1).some((f) => Math.abs(daysBetween(addYears(e.ex, 1), f.ex)) < tol));
  };
  const inYear = (yr) => normal.filter((e) => e.ex.startsWith(String(yr))).length, lastYr = Number(last.ex.slice(0, 4));
  const k = h.market === 'TR' ? Math.max(paysPerYear(evs, yearOf), inYear(lastYr), inYear(lastYr - 1)) : 0;
  // BIST: son k ödeme. Günü bir yıldan 60 günden fazla geçtiği halde yinelenmeyen taksit artık beklenmez.
  if (k) {
    // Taksitler birbirine yakınsa (ör. Mart ve Nisan) tolerans da daralır: Nisan taksiti geçen yılın Mart'ı sanılmaz.
    const near = Math.min(...normal.slice(-2 * k).map((e, i, a) => (i ? daysBetween(a[i - 1].ex, e.ex) : Infinity)));
    return dropRepeats(normal.slice(-k).filter((e) => e.ex > addDays(last.ex, -540)), Math.min(60, near / 2)).filter((e) => e === last || addDays(addYears(e.ex, 1), 60) >= yearOf);
  }
  // ABD: son 350 gün. Ex-tarihi bu yıl geçen yılkinden 15 günden fazla erkene kaydıysa geçen yılın aynı ödemesi de pencereye
  // girer (çeyreklikte 5 ödeme). Sonuç yalnızca kaçıncı ödemeye kadar bakıldığına bağlıdır: grafik her gün için sorduğundan saklanır.
  const key = `lc${normal.length}`;
  return (evs[key] ||= dropRepeats(normal.filter((e) => e.ex > addDays(last.ex, -350)), 45));
}

// Önümüzdeki 12 ay: son bir yıllık temettü döngüsü ileri taşınır. Tek seferlik temettüler yalnızca açıklanmışsa gösterilir,
// gelecek yıla kopyalanmaz. Ex-tarihi geçmiş ama henüz ödenmemiş temettüde ex-tarihinden önceki adet geçerlidir.
// Dönen her kayıtta cash = adet × hisse başı brüt tutar (aynı yılın aynı ayına düşen iki ödeme toplanır; bu ayın kalan ödemesi
// ile gelecek yılın aynı ayındaki ödeme ayrı kayıttır, takvimde aynı hücrede gösterilir).
function projection(h) {
  if (h.bond) return bondProjection(h);
  const evs = events(h);
  if (!evs.length) return [];
  const t = today();
  const last = evs.at(-1);
  if (last.ex < addDays(t, -400)) return []; // bir yılı aşkın süredir temettü yok
  const normal = lastCycle(h, evs, '9999-12-31', t); // açıklanmış gelecek temettüler dahil
  const cycle = [...normal, ...evs.filter((e) => e.special && e.pay > t)];
  const regular = isRegular(h, normal.length);
  const latestReal = [...normal].reverse().find((e) => !e.estAmt) || normal.at(-1);
  const qNow = qtyAt(h, t);
  const byMonth = new Map();
  for (const e of cycle) {
    let pay = e.pay, shifted = false;
    while (pay <= t) { pay = addYears(pay, 1); shifted = true; }
    if (shifted && e.special) continue;
    const amt = shifted && regular && latestReal ? latestReal.amt : e.amt;
    const q = !shifted && e.ex <= t ? qtyAt(h, addDays(e.ex, -1)) : qNow;
    const m = monthKey(pay);
    const rec = { pay, ex: shifted ? null : e.ex, amt, q, cash: q * amt, specialCash: e.special ? q * amt : 0, est: shifted || !!e.estAmt || !e.payKnown, special: !!e.special };
    const prev = byMonth.get(m);
    if (prev) Object.assign(prev, { amt: prev.amt + amt, cash: prev.cash + rec.cash, specialCash: prev.specialCash + rec.specialCash, est: prev.est || rec.est, special: prev.special || rec.special });
    else byMonth.set(m, rec);
  }
  return [...byMonth.values()].sort((a, b) => a.pay.localeCompare(b.pay));
}

// O gün bilinen son bir yıllık temettü döngüsünden hisse başı yıllık olağan temettü (projection ile aynı mantık,
// böylece grafiğin bugünkü değeri "Yıllık beklenen" ile örtüşür ve ex-tarihi kaymaları sıçrama yapmaz).
function annualPerShare(evs, iso, h) {
  if (h?.bond) return evs.filter((e) => e.pay > iso && e.pay <= addYears(iso, 1)).reduce((s, e) => s + e.amt, 0); // önümüzdeki bir yılın kuponları
  const cyc = lastCycle(h, evs, iso);
  const last = cyc.at(-1);
  if (!last || last.ex < addDays(iso, -400)) return 0;
  return isRegular(h, cyc.length) ? last.amt * cyc.length : cyc.reduce((s, e) => s + e.amt, 0);
}

const visible = () => state.holdings.filter((h) => state.filter === 'ALL' || (h.bond ? (h.bond.currency === 'TRY' ? 'TR' : 'US') : h.market) === state.filter);

// ---------- Görünüm ----------
// Kartta adet ya da ilk alış tarihi yazılırken (kutu odaktayken) sayfa yeniden çizilmez; yoksa arka plandaki fiyat yenilemesi yazılanı silerdi.
// Çizim kutudan çıkınca yapılır (kartların focusout dinleyicisi).
let renderLater = false;
function render() {
  const a = document.activeElement;
  if (((a?.dataset?.act === 'qty' && !a.readOnly) || a?.dataset?.act === 'since') && a.closest?.('#cards')) { renderLater = true; return; }
  renderLater = false;
  syncBondData();
  const hs = visible();
  const t = today();
  const nowMonth = new Date().getMonth() + 1;

  for (const id of ['filter', 'cur']) {
    const v = { filter: state.filter, cur: state.cur }[id];
    document.querySelectorAll(`#${id} button`).forEach((b) => b.classList.toggle('on', b.dataset.v === v));
  }

  const proj = new Map(hs.map((h) => [h.symbol, projection(h)]));
  // Midas'ta tamamen satılmış (bugün adedi 0) ve bekleyen ödemesi kalmamış ETF takvimde ve kartlarda gösterilmez; Midas
  // kartı salt okunur olduğundan kullanıcı onu silemez. Geçmişi (alınan temettü, getiri, satış vergisi) hesapta kalır.
  const closed = (h) => h.src === 'midas' && !(qtyAt(h, t) > 0) && !proj.get(h.symbol).some((p) => p.cash > 0);
  const shown = hs.filter((h) => !closed(h));
  const filled = new Set();
  hs.forEach((h) => qtyAt(h, t) > 0 && proj.get(h.symbol).forEach((p) => filled.add(Number(p.pay.slice(5, 7)))));
  // Veriler 1 saatten uzun süredir güncellenemediyse (ağ, Yahoo veya sunucu sorunu) bunu üstte açıkça göster.
  const oldest = Math.min(...hs.filter((h) => !h.bond && !loading.has(h.symbol)).map((h) => cache.data[h.symbol]?.fetchedAt || 0));
  const staleMin = hs.length ? Math.round((Date.now() - oldest) / 60000) : 0;
  const stale = staleMin > 60 && !refreshing
    ? ` · <span class="stale">⚠ Veriler ${oldest ? (staleMin < 1440 ? `${Math.round(staleMin / 60)} saattir` : `${Math.round(staleMin / 1440)} gündür`) : 'henüz'} güncellenemedi</span>` : '';
  document.getElementById('subtitle').innerHTML = `${shown.length} kalem · 12 ayın ${filled.size}'${suffix(filled.size)} dolu${stale}`;

  // Takvim
  const cal = document.getElementById('cal');
  let html = `<div class="h first">HİSSE</div>` + MONTHS.map((m, i) => `<div class="h${i + 1 === nowMonth ? ' now' : ''}">${m}</div>`).join('');
  const totals = new Array(13).fill(0);
  const byMonth = Array.from({ length: 13 }, () => []); // telefon görünümü için ay ay liste
  if (!shown.length) html += `<div class="emptyrow">Yukarıdaki arama kutusundan hisse, ETF veya fon ekleyin.</div>`;
  for (const h of shown) {
    const color = colorOf(h);
    const cur = curOf(h);
    const q = qtyAt(h, t);
    const byM = new Map();
    for (const p of proj.get(h.symbol)) { const m = Number(p.pay.slice(5, 7)); (byM.get(m) || byM.set(m, []).get(m)).push(p); }
    html += `<div class="name" style="--c:${color}" data-detail="${esc(h.symbol)}" role="button" tabindex="0" title="${esc(short(h.symbol))} ayrıntıları">${avatar(h.symbol, color)}${esc(short(h.symbol))}</div>`;
    for (let m = 1; m <= 12; m++) {
      const ps = byM.get(m);
      const cls = `cell${m === nowMonth ? ' now' : ''}`;
      if (!ps) { html += `<div class="${cls}"><span class="tiny"></span></div>`; continue; }
      let cellVal = 0;
      const tips = ps.map((p) => {
        const raw = p.cash * net(h, p.pay);
        const val = toCur(raw, cur); // takvimdeki her tutar seçili para biriminde
        totals[m] += val; cellVal += val;
        const exAhead = p.ex && p.ex > t ? p.ex : null; // hak için gün henüz geçmedi
        const kap = p.est && h.market === 'TR';         // BIST tutarı genel kurulda / KAP'ta kesinleşir
        byMonth[m].push({ sym: short(h.symbol), full: h.symbol, color, val, raw, cur, est: p.est, pay: p.pay, exAhead, kap });
        return h.bond
          ? `<b>${esc(short(h.symbol))}</b> · ${MONTHS[m - 1]}<br>Kupon: ${trDate(p.pay)}<br>${qtyFmt.format(p.q / BOND_UNIT)} adet${taxRate(h, p.pay) ? `, %${taxRate(h, p.pay)} stopaj sonrası` : ''}: <b>${money(val, state.cur)}</b>`
          : `<b>${esc(short(h.symbol))}</b> · ${MONTHS[m - 1]}<br>Ödeme: ${p.est ? '~' : ''}${trDate(p.pay)}${p.ex ? `<br>Ex-tarih: ${trDate(p.ex)}` : ''}${exAhead ? `<br><small>${EX_RULE}</small>` : ''}<br>Hisse başı: ${money(toCur(p.amt, cur), state.cur, 4)}${p.special ? ' (tek seferlik ekstra temettü dahil)' : ''}<br>Net (${qtyFmt.format(p.q)} adet, %${taxRate(h, p.pay)} stopaj): <b>${money(val, state.cur)}</b>${p.est ? `<br><i>tahmini${kap ? ' · KAP\'ta açıklanınca kesinleşir' : ''}</i>` : ''}`;
      });
      // Dolu kutu: açıklanmış ödeme; kesik çizgili: tahmini. Dört haneli tutarda (toplamlarda da) kuruş yazılmaz, sığmaz; tamamı ipucundadır.
      html += `<div class="${cls}"><span class="pay${ps.every((p) => p.est) ? ' est' : ''}" style="--c:${color}" data-tip="${esc(tips.join('<br><br>'))}">${money(cellVal, state.cur, cellVal >= 1000 ? 0 : 2)}</span></div>`;
    }
  }
  if (shown.length) {
    html += `<div class="tot first">TOPLAM</div>` + totals.slice(1).map((v, i) => `<div class="tot${i + 1 === nowMonth ? ' now' : ''}">${v ? money(v, state.cur, v >= 1000 ? 0 : 2) : ''}</div>`).join('');
  }
  cal.innerHTML = html;

  // Telefon: yıl iki yarıya bölünür (Oca–Haz üstte, Tem–Ara altta); her ay bir sütun,
  // içinde o ay ödeme yapan hisseler. Bir aya dokununca altta ödeme tarihleri açılır.
  const calm = document.getElementById('calm');
  if (!shown.length) {
    calm.innerHTML = '<div class="calm-empty">Yukarıdaki arama kutusundan hisse, ETF veya fon ekleyin.</div>';
  } else {
    if (!calSel) calSel = nowMonth;
    const half = (from, title) => {
      const ms = [0, 1, 2, 3, 4, 5].map((k) => from + k);
      const sum = ms.reduce((s, m) => s + totals[m], 0);
      return `<div class="hy">
        <div class="hy-top"><span class="hy-title">${title}</span><span class="hy-sum">${sum ? money(sum, state.cur) : '—'}</span></div>
        <div class="hy-grid">
          ${ms.map((m) => {
            const list = byMonth[m].sort((a, b) => a.pay.localeCompare(b.pay));
            return `<button class="hy-col${m === nowMonth ? ' now' : ''}${m === calSel ? ' sel' : ''}${list.length ? '' : ' empty'}" data-m="${m}">
              <span class="hy-m">${MONTHS[m - 1]}</span>
              <span class="hy-evs">${list.length ? list.map((x) => `<span class="ev${x.est ? ' est' : ''}" style="--c:${x.color}"><b>${esc(x.sym)}</b><small>${money(x.val, state.cur, x.val >= 100 ? 0 : 2)}</small></span>`).join('') : '<span class="ev-none"></span>'}</span>
              <span class="hy-t">${list.length ? money(totals[m], state.cur, totals[m] >= 100 ? 0 : 2) : ''}</span>
            </button>`;
          }).join('')}
        </div>
      </div>`;
    };
    const sel = byMonth[calSel].sort((a, b) => a.pay.localeCompare(b.pay));
    calm.innerHTML = half(1, '1. Yarıyıl · Ocak – Haziran') + half(7, '2. Yarıyıl · Temmuz – Aralık') +
      `<div class="hy-detail">
        <div class="hy-dh"><span>${MONTHS_FULL[calSel - 1]}</span><b>${sel.length ? money(totals[calSel], state.cur) : 'Ödeme yok'}</b></div>
        ${sel.map((x) => {
          const info = [x.exAhead && `Ex-tarih ${trDate(x.exAhead)}`, x.kap && 'KAP\'ta açıklanınca kesinleşir'].filter(Boolean).join(' · ');
          return `<div class="hy-row" data-detail="${esc(x.full)}" role="button" tabindex="0">${avatar(x.full, x.color)}<b>${esc(x.sym)}</b>
          <span>${x.est ? '~' : ''}${trDate(x.pay)}</span><em>${money(x.val, state.cur)}</em>${info ? `<small class="hy-info">${info}</small>` : ''}</div>`;
        }).join('')}
        ${sel.some((x) => x.exAhead) ? `<p class="hy-foot">${EX_RULE}</p>` : ''}
      </div>`;
  }

  // Özet
  const yearStart = `${t.slice(0, 4)}-01-01`;
  let annual = 0, thisYear = 0, total = 0;
  const annualBy = {}; // para birimine göre (seçili para biriminde)
  for (const h of hs) {
    const cur = curOf(h);
    for (const p of proj.get(h.symbol)) { const v = toCur(p.cash * net(h, p.pay), cur); annual += v; annualBy[cur] = (annualBy[cur] || 0) + v; }
    total += receivedIn(h);
    thisYear += receivedIn(h, yearStart);
  }
  // Dolar ve TL kalemler birlikteyse yıllık beklenen bugünkü kura bağlıdır: hangi payın çevrildiği söylenir.
  const other = state.cur === 'USD' ? 'TRY' : 'USD', fxNow = cache.fx || cache.fxHist?.at(-1)?.[1];
  // Yuvarlanınca %100 çıksa da öteki para biriminde kalem varken %99 yazılır (yoksa "%100'ü TL" yanıltır).
  const share = annual > 0 ? (annualBy[other] || 0) / annual : 0, sharePct = Math.min(Math.round(share * 100), share < 1 ? 99 : 100);
  const curNote = Number.isFinite(share) && share >= 0.005 && fxNow
    ? `<p class="stat-note">${icon('info')}<span>Yıllık beklenenin %${sharePct}'${possSuffix(sharePct)} ${other === 'TRY' ? 'TL' : 'dolar'} kalemlerden; ${state.cur === 'USD' ? 'dolar' : 'TL'} karşılığı bugünkü kurla (1 $ = ${money(fxNow, 'TRY')}) hesaplandı, kur yükseldikçe ${state.cur === 'USD' ? 'azalır' : 'artar'}.</span></p>` : '';
  const grew = receivedByMonth(hs, t);
  document.getElementById('stats').innerHTML = [
    ['wallet', 'Yıllık beklenen (net)', annual, WAVE], ['calendar', 'Aylık ortalama', annual / 12, miniBars(totals.slice(1))],
    ['got', `${t.slice(0, 4)} alınan`, thisYear, sparkline(grew.year, 'y')], ['layers', 'Toplam alınan', total, sparkline(grew.all, 'a')],
  ].map(([ic, k, v, art]) => `<div class="panel stat"><div class="k">${icon(ic)}${k}</div><div class="v${v ? '' : ' zero'}">${money(v, state.cur)}</div>${art}</div>`).join('') + curNote;

  // Kartlar
  document.getElementById('cards').innerHTML = shown.map((h) => {
    const cur = curOf(h), info = cache.data[h.symbol], q = qtyAt(h, t);
    const got = receivedIn(h);
    const yrRaw = proj.get(h.symbol).reduce((s, p) => s + p.cash * net(h, p.pay), 0);
    const yr = toCur(yrRaw, cur);
    // Stopaj sonrası verim, kendi para biriminde; tek seferlik ekstra temettü verimi şişirmesin diye hariç tutulur.
    const extraRaw = proj.get(h.symbol).reduce((s, p) => s + p.specialCash * net(h, p.pay), 0);
    const yieldPct = info?.price && yrRaw - extraRaw > 0 && q > 0 ? ((yrRaw - extraRaw) / (q * info.price)) * 100 : null;
    const pays = info?.divs?.length > 0;
    const mid = h.src === 'midas', bd = h.bond, fixed = mid || bd;
    const bEnd = bd && bondEnd(bd), bEnded = bd && bEnd <= t;
    // Maliyete göre verim: yıllık beklenen net temettü (ekstralar hariç) ÷ elde kalan adedin alış maliyeti.
    const basis = q > 0 && !bEnded ? costBasis(h) : null;
    const yocPct = basis && yrRaw - extraRaw > 0 ? ((yrRaw - extraRaw) / basis) * 100 : null;
    const yoc = yocPct ? ` · <span title="Yıllık beklenen net ${bd ? 'kupon' : 'temettü'} ÷ ${bd ? 'tahvile ödenen tutar' : 'elde kalan adedin alış maliyeti'}">maliyete göre %${yocPct.toFixed(2).replace('.', ',')}</span>` : '';
    // Adet kısa yazılır (tam hali üzerine gelince ve düzenlerken görünür); yanında bugünkü değeri seçili para biriminde.
    // Tahvilde adet = nominal ÷ 1.000 (dekonttaki 1.000 nominal → 1 adet); tam nominal üzerine gelince görünür.
    const qShown = (bd && bEnded ? bd.nominal : q) / (bd ? BOND_UNIT : 1), qShort = qtyShort(qShown);
    const qFull = bd ? `${qtyFmt.format(qShown)} adet = ${qtyFmt.format(qShown * BOND_UNIT)} nominal` : qtyFmt.format(qShown);
    const qW = `calc(${Math.max(2, qShort.length)}ch + 16px)`;
    const px = info?.price || info?.px?.at(-1)?.[1], worth = q > 0 && px > 0 && !bEnded ? toCur(q * px, cur) : 0;
    return `<div class="panel card${fixed ? '' : ' mine'}" data-sym="${esc(h.symbol)}">
      ${fixed ? '' : '<button class="x" data-act="remove" title="Kaldır">×</button>'}
      <div class="hd" data-detail="${esc(h.symbol)}" role="button" tabindex="0" title="${esc(short(h.symbol))} ayrıntıları"><span class="badge${short(h.symbol).length >= 5 ? ' long' : ''}" style="background:${colorOf(h)};--c:${colorOf(h)}">${esc(short(h.symbol).slice(0, 5))}${logoImg(h.symbol)}</span>
        <div style="min-width:0"><div class="tk">${esc(short(h.symbol))}${mid ? ` <span class="chip" title="${h.posOnly ? 'Adet ve ortalama maliyet Midas pozisyonlarından gelir' : 'Adetler ve alış fiyatları Analiz sitesindeki Midas işlemlerinden gelir'}">Midas</span>` : ''}${bd ? ` <span class="chip" title="Analiz sitesine yapıştırılan banka dekontlarından gelir">${bd.currency === 'TRY' ? 'Tahvil' : 'Eurobond'}</span>` : ''}</div><div class="nm">${esc(info?.name || h.name || '')}</div></div>${icon('open', 'go')}</div>
      <div class="row">
        <div><div class="k">Adet</div><div class="qty"><input value="${qShort}" data-full="${qFull}" style="width:${qW}" inputmode="decimal" data-act="qty" aria-label="${esc(h.symbol)} adet" title="${qFull}${mid ? ' · Midas işlemlerinden' : bd ? ' · banka dekontundan' : ''}"${fixed ? ' readonly' : ''}>
          <svg viewBox="0 0 24 24" fill="none" stroke="${q > 0 ? 'var(--green)' : 'var(--faint)'}" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="m8 12.5 2.6 2.5L16 9.5"/></svg>${worth > 0 ? `<span class="qty-v" title="Bugünkü değer">${money(worth, state.cur)}</span>` : ''}</div></div>
        <div class="r"><div class="k">${bd ? 'Alınan kupon' : 'Alınan temettü'}</div><div class="v gold${got ? '' : ' zero'}">${money(got, state.cur)}</div></div>
      </div>
      <div class="ft"><span>${bd ? `${bEnded ? '' : `12 ayda kupon ${money(yr, state.cur)}${yoc} · `}Vade ${trDate(bd.maturity)}` : !info || pays ? `Yıllık ${money(yr, state.cur)}${extraRaw > 0 ? ' (ekstra temettü dahil)' : ''}${yieldPct ? ` · net verim %${yieldPct.toFixed(2).replace('.', ',')}` : ''}${yoc} · Stopaj %${taxRate(h)}` : 'Temettü dağıtmıyor'}</span>
        ${bd ? `<span>Alış ${trDate(bd.buyDate)}</span>` : mid && !h.posOnly ? `<span title="Midas işlemlerinden">İlk alış ${trDate(heldFrom(h)?.d || t)}</span>` : `<label title="İlk alış tarihi">İlk alış <input type="date" value="${heldFrom(h)?.d || h.log[0]?.d || t}" max="${t}" data-act="since"></label>`}</div>
      ${mid && h.midasUnits != null ? `<div class="err">Midas'ta ${qtyFmt.format(h.midasUnits)} adet görünüyor, işlemlerden ${qtyFmt.format(q)} adet çıkıyor. Analiz'de Midas işlemlerini yeniden okutun.</div>` : ''}
      ${bd ? (bEnded ? `<p class="note">${bEnd < bd.maturity ? 'Satıldı' : 'Vadesi doldu'} (${trDate(bEnd)}); anapara geri ödendi.</p>` : '')
        : !info ? (loading.has(h.symbol) ? '<p class="note">Veriler yükleniyor…</p>' : '<div class="err">Veri yok; Ayarlar → Verileri yenile.</div>')
        : pays && !proj.get(h.symbol).length ? `<div class="err">Son temettü ${trDate(info.divs.at(-1).ex)}; son bir yılda dağıtım yok.</div>` : ''}
    </div>`;
  }).join('');

  renderChart(hs);
  renderMix(hs, proj, t);
  renderPortfolio(hs, proj, t);
  renderTax();
  applyTab();
  applyTheme();
}

// ---------- Özet kutularının süsleri ----------
// Yalnızca görsel (ekran okuyucudan gizli): altın dalga, 12 ayın çubukları ve alınan temettünün birikim çizgisi.
const WAVE = `<svg class="wave" viewBox="0 0 450 150" preserveAspectRatio="none" fill="none" aria-hidden="true">${Array.from({ length: 38 }, (_, i) =>
  `<path d="M-10 ${(152 + i * 1.8).toFixed(1)} C130 ${(100 - i * 3.6).toFixed(1)} 202 ${(220 + i * 2.2).toFixed(1)} 310 ${(72 + i * 2.6).toFixed(1)} S460 ${(44 - i * 2.9).toFixed(1)} 510 ${35 + i * 2}" stroke="currentColor" stroke-width=".75"/>`).join('')}</svg>`;
function miniBars(vals) {
  const max = Math.max(...vals);
  return max > 0 ? `<div class="minibars" aria-hidden="true">${vals.map((v) => `<i style="height:${Math.max(4, (v / max) * 100).toFixed(1)}%"></i>`).join('')}</div>` : '';
}
function sparkline(vals, id) {
  const max = Math.max(...vals);
  if (vals.length < 2 || !(max > 0)) return '';
  const path = 'M' + vals.map((v, i) => `${((i * 110) / (vals.length - 1)).toFixed(1)},${(36 - (32 * v) / max).toFixed(1)}`).join(' L');
  return `<svg class="spark" viewBox="0 0 110 40" preserveAspectRatio="none" aria-hidden="true"><defs><linearGradient id="spark-${id}" x1="0" x2="0" y1="0" y2="1"><stop stop-color="currentColor" stop-opacity=".28"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/></linearGradient></defs>
    <path d="${path} V40 H0 Z" fill="url(#spark-${id})"/><path d="${path}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg>`;
}
// Ay sonlarına göre birikimli alınan temettü: bu yıl (Ocak'tan bu aya) ve ilk ödemeden bugüne.
function receivedByMonth(hs, t) {
  const by = {};
  for (const h of hs) for (const r of received(h)) by[monthKey(r.pay)] = (by[monthKey(r.pay)] || 0) + (convAt(r.value, curOf(h), r.pay) || 0);
  const run = (from) => { const out = []; let sum = 0; for (let k = from; k <= monthKey(t); k = addMonths(k, 1)) out.push(sum += by[k] || 0); return out; };
  const first = Object.keys(by).sort()[0];
  return { year: run(`${t.slice(0, 4)}-01`), all: first ? run(first) : [] };
}

// Grafik notu: tek kısa cümle; ayrıntı "Nasıl hesaplanır?" ile açılır. Açık/kapalı durumu yenilemelerde korunur.
const howOpen = new Set();
function setNote(id, short, long = '') {
  const el = document.getElementById(id);
  if (!el) return;
  el.innerHTML = `<p class="note">${short}</p>` + (long
    ? `<details class="how" data-k="${id}"${howOpen.has(id) ? ' open' : ''}><summary>Nasıl hesaplanır?</summary><p class="note">${long}</p></details>` : '');
}
document.addEventListener('toggle', (e) => {
  const d = e.target;
  if (d instanceof HTMLDetailsElement && d.matches('.how') && d.dataset.k) (d.open ? howOpen.add(d.dataset.k) : howOpen.delete(d.dataset.k));
}, true);

// ---------- Grafik sekmelerinin parçaları ----------
// Türlerin sırası ve rengi sabittir (THEMES.types); tutar değişince renk yer değiştirmez.
const TYPES = [['us', 'ABD hisse'], ['etf', 'ETF'], ['tr', 'BIST'], ['eb', 'Eurobond'], ['tl', 'Tahvil']];
const typeOf = (h) => (h.bond ? (h.bond.currency === 'TRY' ? 'tl' : 'eb') : h.market === 'TR' ? 'tr' : isFund(h) ? 'etf' : 'us');
const pctText = (v, d = 1) => `%${v.toFixed(d).replace('.', ',')}`;
// Pay: sıfır olmayan "%0", tam olmayan "%100" yazılmaz.
const shareText = (v, d = 0) => {
  const step = d ? 0.1 : 1, r = Number(v.toFixed(d));
  return v > 0 && r < step ? `&lt;${pctText(step, d)}` : v < 100 && r >= 100 ? `&gt;${pctText(100 - step, d)}` : pctText(v, d);
};
const signText = (v, f) => (v >= 0 ? '+' : '−') + f(Math.abs(v));
const money0 = (v) => money(v, state.cur, Math.abs(v) >= 1000 ? 0 : 2); // binden büyük tutarda kuruş yazılmaz
const put = (id, html) => { const el = document.getElementById(id); if (el) el.innerHTML = html; }; // eski kayıtlı sayfada kutu olmayabilir
const kpiTiles = (list) => list.map(([k, v, note, cls = '']) => `<div class="kpi"><span>${k}</span><b${cls && ` class="${cls}"`}>${v}</b><small>${note}</small></div>`).join('');
const legendItems = (list) => list.map(([color, name, val]) => `<span><i style="background:${color}"></i>${name}${val ? ` <b>${val}</b>` : ''}</span>`).join('');

// Dağılım ve Portföy sekmelerinin ortak satırları: değer, maliyet ve yıllık beklenen net gelir seçili para biriminde.
function holdingRows(hs, proj, t) {
  return hs.map((h) => {
    const c = curOf(h), info = cache.data[h.symbol], held = qtyAt(h, t), sum = (f) => proj.get(h.symbol).reduce((s, p) => s + f(p) * net(h, p.pay), 0);
    const price = info?.price || info?.px?.at(-1)?.[1] || 0, raw = sum((p) => p.cash), cost = costBasis(h);
    return { full: h.symbol, sym: short(h.symbol), name: info?.name || h.name || '', color: colorOf(h), type: typeOf(h), mutual: isFund(h) && String(info?.type || h.type).toUpperCase() !== 'ETF',
      cur: c, raw, q: h.bond ? held / BOND_UNIT : held, inc: toCur(raw, c), v: toCur(held * price, c), cost: cost ? toCur(cost, c) : null,
      yield: held * price > 0 ? ((raw - sum((p) => p.specialCash)) / (held * price)) * 100 : 0 }; // karttaki net verimle aynı: ekstra temettü hariç
  });
}
function byType(rows, key) {
  const total = rows.reduce((s, r) => s + r[key], 0);
  return TYPES.map(([type, name]) => {
    const own = rows.filter((r) => r.type === type), v = own.reduce((s, r) => s + r[key], 0);
    return { name: type === 'etf' && own.some((r) => r.mutual) ? 'ETF ve fon' : name, color: theme().types[type], v, pct: total ? (v / total) * 100 : 0 };
  }).filter((x) => x.v > 0);
}

// Yıllık beklenen net temettü gelirinin dağılımı: üstte türler, altta en çok getirenden en aza kalemler.
function renderMix(hs, proj, t) {
  const rows = holdingRows(hs, proj, t).filter((r) => r.raw > 0).sort((a, b) => b.inc - a.inc);
  if (rows.some((r) => !Number.isFinite(r.inc))) { // kur alınamadıysa yanlış oran göstermek yerine uyar
    return put('mix', '<p class="note">USD/TRY kuru alınamadığı için dolar ve TL kalemler birlikte oranlanamıyor. Ayarlar → Verileri yenile.</p>');
  }
  if (!rows.length) return put('mix', '<p class="note">Temettü ödeyen bir kalem eklendiğinde dağılım burada görünür.</p>');
  const total = rows.reduce((s, r) => s + r.inc, 0), pct = (v) => (v / total) * 100, types = byType(rows, 'inc');
  const top3 = Math.min(99, Math.round(pct(rows.slice(0, 3).reduce((s, r) => s + r.inc, 0)))), sfx = possSuffix(top3);
  const head = rows.length > 3 ? `İlk 3 kalem gelirin %${top3}'${sfx}n${sfx.at(-1)} getiriyor` : `En çok getiren: ${esc(rows[0].sym)}`;
  const one = Math.min(rows.length > 1 ? 99 : 100, Math.round(pct(rows[0].inc))), fx = cache.fx || cache.fxHist?.at(-1)?.[1];
  put('mix', `<div class="ch-top"><h3 class="tab-h">Yıllık gelir ${money(total, state.cur)}<small>${head}</small></h3><div class="leg">${legendItems(types.map((x) => [x.color, x.name, shareText(x.pct)]))}</div></div>
    <div class="typebar" aria-hidden="true">${types.map((x) => `<i style="width:${x.pct}%;background:${x.color}"></i>`).join('')}</div>
    <ul class="rank">${rows.map((r) => `<li title="${esc(r.name)}">${avatar(r.full, r.color)}<b>${esc(r.sym)}</b><span class="bar"><i style="width:${(r.inc / rows[0].inc) * 100}%"></i></span><span>${money0(r.inc)}</span><b>${shareText(pct(r.inc), 1)}</b></li>`).join('')}</ul>
    <div class="notes" id="mixNote"></div>`);
  setNote('mixNote',
    `${rows.length > 1 && one >= 40 ? `Gelirinizin %${one}'${possSuffix(one)} tek bir kalemden (${esc(rows[0].sym)}) geliyor. ` : ''}Mevcut adetlerle önümüzdeki 12 ayın beklenen net temettüsü ve kuponu.`,
    rows.some((r) => r.cur !== state.cur) && fx ? `Oranlar için tüm tutarlar güncel kurla (1 $ = ${money(fx, 'TRY')}) ${state.cur === 'USD' ? 'dolara' : 'TL\'ye'} çevrilir.` : '');
}

// Portföyün bugünkü değeri: türlere göre halka, yanında her kalemin değeri, payı, kâr/zararı ve verimi.
function renderPortfolio(hs, proj, t) {
  const rows = holdingRows(hs, proj, t).filter((r) => r.v > 0 || Number.isNaN(r.v)).sort((a, b) => b.v - a.v);
  const box = document.getElementById('pfBox');
  const clear = (msg) => { if (box) box.hidden = true; setNote('pfNote', msg); charts.pfChart?.destroy(); delete charts.pfChart; };
  if (rows.some((r) => !Number.isFinite(r.v))) return clear('USD/TRY kuru alınamadığı için dolar ve TL kalemler birlikte gösterilemiyor. Ayarlar → Verileri yenile.');
  if (!rows.length) return clear('Adet girilmiş bir kalem eklendiğinde portföy dağılımı burada görünür.');
  if (box) box.hidden = false;
  const sum = (list, k) => list.reduce((s, r) => s + r[k], 0), known = rows.filter((r) => r.cost), missing = rows.filter((r) => !r.cost);
  const total = sum(rows, 'v'), cost = sum(known, 'cost'), gain = sum(known, 'v') - cost, types = byType(rows, 'v');
  const gainCell = (d, base) => `<span class="${d >= 0 ? 'up' : 'down'}">${signText(d, money0)}</span><small>${signText((d / base) * 100, pctText)}</small>`;
  put('pfCenter', `<b>${money0(total)}</b>${known.length ? `<span class="${gain >= 0 ? 'up' : 'down'}">${signText(gain, money0)}</span>` : ''}`);
  put('pfLeg', legendItems(types.map((x) => [x.color, x.name, shareText(x.pct)])));
  put('pfList', `<thead><tr><th>Kalem</th><th>Değer</th><th class="pc">Pay</th><th>Kâr / zarar</th><th>Verim</th></tr></thead>
    <tbody>${rows.map((r) => `<tr><td title="${esc(r.name)}"><div class="it">${avatar(r.full, r.color)}<span><b>${esc(r.sym)}</b><small>${qtyShort(r.q)} adet</small></span></div></td><td>${money0(r.v)}</td>
      <td class="pc"><span class="pbar"><i style="width:${(r.v / rows[0].v) * 100}%"></i></span><span class="pn">${shareText((r.v / total) * 100, 1)}</span></td><td>${r.cost ? gainCell(r.v - r.cost, r.cost) : '—'}</td><td><b>${r.yield > 0 ? pctText(r.yield) : '—'}</b></td></tr>`).join('')}</tbody>
    ${rows.length > 1 ? `<tfoot><tr><td>Toplam<small>${rows.length} kalem</small></td><td>${money0(total)}</td><td class="pc"></td><td>${known.length ? gainCell(gain, cost) : '—'}</td><td><b>${pctText(rows.reduce((s, r) => s + r.yield * r.v, 0) / total)}</b></td></tr></tfoot>` : ''}`);
  setNote('pfNote', `Kâr / zarar, elde duran kalemlerin fiyat farkıdır. Satılanlar, alınan temettüler ve kur farkı Getiri sekmesindeki toplama girer.${rows.some((r) => r.type === 'tl' || r.type === 'eb') ? ' Tahvilin değeri, alıştaki getiriyle işlemiş tutardır; piyasa fiyatı değildir.' : ''}${missing.length ? ` Alış fiyatı bilinmeyen: ${missing.map((r) => esc(r.sym)).join(', ')}.` : ''}`,
    'Değer: bugünkü adet × son fiyat. Kâr / zarar: bugünkü değer − elde kalan adedin alış maliyeti (Midas\'tan gelenlerde gerçek alış fiyatı ve komisyon, elle girilenlerde alış gününün kapanışı, ' +
      'tahvilde ödenen tutar). Her kalem kendi para biriminde hesaplanır, güncel kurla çevrilir. ' +
      'Verim: önümüzdeki 12 ayın net temettüsü veya kuponu ÷ bugünkü değer (ekstra temettüler hariç).');
  charts.pfChart?.destroy(); delete charts.pfChart;
  if (typeof Chart === 'undefined') return;
  charts.pfChart = new Chart(document.getElementById('pfChart'), {
    type: 'doughnut',
    data: { labels: types.map((x) => x.name), datasets: [{ data: types.map((x) => x.v), backgroundColor: types.map((x) => x.color), borderColor: theme().ring, borderWidth: types.length > 1 ? 2 : 0, hoverOffset: 4 }] },
    options: {
      responsive: true, maintainAspectRatio: false, animation: false, cutout: '78%',
      plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => ` ${money(c.parsed, state.cur)} · ${pctText((c.parsed / total) * 100)}` } } },
    },
  });
}

// "12 ayın 4'ü / 6'sı / 12'si dolu"
const suffix = (n) => ({ 0: 'ı', 1: 'i', 2: 'si', 3: 'ü', 4: 'ü', 5: 'i', 6: 'sı', 7: 'si', 8: 'i', 9: 'u', 10: 'u', 11: 'i', 12: 'si' })[n];
// "%66'sı", "%34'ü", "%40'ı": 1–100 arası sayının okunuşunun son sesine göre iyelik eki.
function possSuffix(n) {
  if (n === 100) return 'ü';
  const ones = n % 10, tens = Math.floor(n / 10) % 10;
  return ones ? ['', 'i', 'si', 'ü', 'ü', 'i', 'sı', 'si', 'i', 'u'][ones] : ['', 'u', 'si', 'u', 'ı', 'si', 'ı', 'i', 'i', 'ı'][tens];
}
// Yıla bulunma eki: okunuşun son kelimesine göre ("2025'te", "2026'da", "2027'de", "2030'da", "2040'ta").
function yearIn(y) {
  const n = Number(y), ones = n % 10, tens = Math.floor(n / 10) % 10;
  const sfx = ones ? ['', 'de', 'de', 'te', 'te', 'te', 'da', 'de', 'de', 'da'][ones]
    : tens ? ['', 'da', 'de', 'da', 'ta', 'de', 'ta', 'te', 'de', 'da'][tens] : 'de'; // yüz, bin → de
  return `${y}'${sfx}`;
}
// Yıla yönelme eki ("2026'ya", "2027'ye", "2028'e", "2029'a", "2030'a").
function yearTo(y) {
  const n = Number(y), ones = n % 10, tens = Math.floor(n / 10) % 10;
  const sfx = ones ? ['', 'e', 'ye', 'e', 'e', 'e', 'ya', 'ye', 'e', 'a'][ones]
    : tens ? ['', 'a', 'ye', 'a', 'a', 'ye', 'a', 'e', 'e', 'a'][tens] : 'e'; // yüz, bin → e
  return `${y}'${sfx}`;
}
function colorOf(h) { return COLORS[state.holdings.indexOf(h) % COLORS.length]; }

// ---------- Logolar ----------
// Önce Parqet (kare, zeminli logolar; ABD ve BIST'in .IS sembolleri), yoksa Financial Modeling Prep (şeffaf, beyaz zemin ister).
// İkisinde de yoksa ya da logo yanlışsa kalemin renginde harf rozeti kalır. Yüklenemeyen adres bu oturumda bir daha denenmez.
const PARQET = (s) => `https://assets.parqet.com/logos/symbol/${encodeURIComponent(s)}?format=png&size=96`;
const FMP = (s) => `https://financialmodelingprep.com/image-stock/${encodeURIComponent(s)}.png`;
// Elle kontrol edilip yanlış bulunanlar (fabrika fotoğrafı, bozuk/kırpık görüntü, başka şirketin logosu).
// Yeni bir yanlış logo görülürse sembolü ilgili listeye eklemek yeterli.
const BAD_LOGO = {
  parqet: new Set(['EREGL.IS', 'TOASO.IS', 'PGSUS.IS', 'YKBNK.IS', 'CCOLA.IS', 'ALARK.IS']),
  fmp: new Set(['EREGL.IS', 'TOASO.IS', 'PGSUS.IS', 'YKBNK.IS', 'CCOLA.IS', 'ALARK.IS', 'XLE', 'JEPI', 'IVV']),
};
const logoName = (sym) => cache.data[sym]?.name || state.holdings.find((h) => h.symbol === sym)?.name || lastResults.find((r) => r.symbol === sym)?.name || '';
function logoUrls(sym) {
  if (sym.startsWith('BOND:')) return [];
  // SPDR fonlarında (SPY, XLK, XLE, SDY, GLD…) Parqet yöneticinin (State Street) logosunu verir; bilinen SPDR logosu kullanılır.
  if (/\bSPDR\b/i.test(logoName(sym)) || sym === 'SPY') return [{ url: FMP('SPY'), alt: true }];
  return [
    !BAD_LOGO.parqet.has(sym) && { url: PARQET(sym), alt: false },
    !BAD_LOGO.fmp.has(sym) && { url: FMP(sym), alt: true },
  ].filter(Boolean);
}
const logoBad = new Set();
function logoImg(sym) {
  const src = logoUrls(sym).find((s) => !logoBad.has(s.url));
  return src ? `<img class="lg${src.alt ? ' alt' : ''}" src="${src.url}" alt="" decoding="async" data-sym="${esc(sym)}">` : '';
}
document.addEventListener('error', (e) => {
  const img = e.target;
  if (!(img instanceof HTMLImageElement) || !img.classList.contains('lg')) return;
  logoBad.add(img.getAttribute('src'));
  const next = logoUrls(img.dataset.sym).find((s) => !logoBad.has(s.url));
  if (next) { img.classList.toggle('alt', next.alt); img.src = next.url; } else img.remove();
}, true);
// Küçük yuvarlak logo (çevresinde kalemin rengi); logo yoksa baş harf.
const avatar = (sym, color = '') => `<span class="av" aria-hidden="true"${color ? ` style="--c:${color}"` : ''}>${esc(short(sym).slice(0, 1))}${logoImg(sym)}</span>`;

// ---------- Tasarım ----------
// Klasik (koyu) ve Aydınlık. Tercih yalnızca bu cihazda saklanır, buluta gitmez; index.html'deki küçük betik aynı kaydı
// sayfa boyanmadan önce okur (açılışta koyu ekran yanıp sönmesin). Grafik renkleri ve notlarda geçen renk adları temaya göre.
const THEMES = {
  dark: { meta: '#0c1019', text: '#f6f7fa', legend: '#c9d0dc', tick: '#a0abbe', grid: 'rgba(255,255,255,.06)', line: '#28303e', ring: '#141a26', extra: '#83bafa',
    acc: '245,199,107', accName: 'Altın', good: '127,209,139', bad: '240,138,108', second: '127,209,139', secondName: 'Yeşil', inv: '160,171,190', prev: '#4a5568',
    types: { us: '#56a0f2', etf: '#22b07f', tr: '#e07b39', eb: '#8a55dc', tl: '#c0507f' } }, // renk körlüğünde de ayrışan, ölçülmüş renkler
  light: { meta: '#f6f6f3', text: '#111827', legend: '#374151', tick: '#5f6672', grid: 'rgba(17,24,39,.07)', line: '#e7e5df', ring: '#ffffff', extra: '#3b82f6',
    acc: '15,118,110', accName: 'Yeşil', good: '15,118,110', bad: '194,65,12', second: '37,99,235', secondName: 'Mavi', inv: '107,114,128', prev: '#c3c7cf',
    types: { us: '#2e8ae6', etf: '#1f9d78', tr: '#c2621a', eb: '#5b32b8', tl: '#8a3a68' } },
};
const themeName = () => (state.theme === 'light' ? 'light' : 'dark');
const theme = () => THEMES[themeName()];
function applyTheme() {
  const name = themeName();
  document.documentElement.dataset.theme = name;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEMES[name].meta);
  document.querySelectorAll('#theme button').forEach((b) => b.classList.toggle('on', b.dataset.v === name));
}

// ---------- Grafikler ----------
const charts = {};
// fmt(değer, ondalık): eksen ve ipucundaki sayının yazımı (varsayılan: para; yüzde grafiğinde %).
function drawChart(id, config, cur, fmt = (v, d) => money(v, cur, d)) {
  config.options = {
    responsive: true, maintainAspectRatio: false, animation: false,
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { display: !config.bare, labels: { color: theme().legend, boxWidth: 12, usePointStyle: true } }, // bare: kalem ayrıntısındaki küçük grafik
      tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${fmt(c.parsed.y, 2)}` } },
    },
    scales: {
      x: { stacked: config.type === 'bar', ticks: { color: theme().tick, maxRotation: 0, autoSkip: true, maxTicksLimit: config.bare ? 12 : innerWidth < 640 ? 5 : 10 }, grid: { display: false } },
      y: { stacked: config.type === 'bar', beginAtZero: config.type === 'bar', ticks: { color: theme().tick, callback: (v) => fmt(v, Math.abs(v) >= 100 ? 0 : 2) }, grid: { color: theme().grid } },
    },
  };
  config.tune?.(config.options); // sekmeye özel ayar
  if (charts[id]) charts[id].destroy();
  charts[id] = new Chart(document.getElementById(id), config);
}

function renderChart(hs) {
  if (typeof Chart === 'undefined') { setNote('chartNote', 'Grafik kütüphanesi yüklenemedi.'); return; }
  renderMonthly(hs);
  renderGrowth(hs);
}

// Seçilen yılın 12 ayı: alınan (dolu) ve beklenen (soluk) gelir, yanında önceki yılın aynı ayı. Yıl seçimi kaydedilmez, açılışta bu yıl gelir.
let chartYear = null;
function renderMonthly(hs) {
  const t = today(), nowYear = Number(t.slice(0, 4)), end = addMonths(monthKey(t), 11), got = {}, exp = {}; // beklenen 12 ay için hesaplanır
  const wrap = document.getElementById('chart').parentElement;
  wrap.hidden = !hs.length;
  if (!hs.length) {
    for (const id of ['chartYear', 'chartKpis', 'chartLeg']) put(id, '');
    charts.chart?.destroy(); delete charts.chart;
    return setNote('chartNote', 'Grafik için en az bir kalem ekleyin.');
  }
  let noFx = false; // kur yoksa çevrilemeyen ödeme toplama girmez, notta söylenir
  const add = (to, pay, v) => { if (Number.isFinite(v)) to[monthKey(pay)] = (to[monthKey(pay)] || 0) + v; else noFx = true; };
  for (const h of hs) {
    const c = curOf(h);
    for (const r of received(h)) add(got, r.pay, convAt(r.value, c, r.pay));
    for (const p of projection(h)) if (p.pay > t && monthKey(p.pay) <= end) add(exp, p.pay, toCur(p.cash * net(h, p.pay), c));
  }
  const first = Math.min(nowYear, ...Object.keys(got).map((k) => Number(k.slice(0, 4)))), last = Number(end.slice(0, 4));
  const paid = [got, exp].some((o) => Object.keys(o).some((k) => k.startsWith(nowYear) && o[k] > 0)); // bu yıl hiç ödeme yoksa (yeni portföy) gelecek yılla açılır
  const y = chartYear >= first && chartYear <= last ? chartYear : paid ? nowYear : last;
  put('chartYear', Array.from({ length: last - first + 1 }, (_, i) => `<button data-v="${first + i}"${first + i === y ? ' class="on"' : ''}>${first + i}</button>`).join(''));
  const keys = (yr) => MONTHS.map((_, i) => `${yr}-${String(i + 1).padStart(2, '0')}`), sum = (a) => a.reduce((s, v) => s + v, 0);
  const g = keys(y).map((k) => got[k] || 0), e = keys(y).map((k) => exp[k] || 0), tot = g.map((v, i) => v + e[i]), prev = keys(y - 1).map((k) => (got[k] || 0) + (exp[k] || 0));
  const total = sum(tot), before = sum(prev), left = sum(e), best = tot.indexOf(Math.max(...tot)), whole = keys(y)[11] <= end;
  // Ortalama, kalemlerin elde olduğu ve hesaplanabilen aylara bölünür (ilk alıştan önceki aylar ortalamayı düşürmesin).
  const start = monthKey(hs.map((h) => h.log[0]?.d).filter(Boolean).sort()[0] || t), span = keys(y).filter((k) => k >= start && k <= end).length || 1, avg = total / span;
  const upTo = `${MONTHS_FULL[Number(end.slice(5)) - 1]} ayına kadar`, change = before > 0 ? (total / before - 1) * 100 : 0;
  put('chartKpis', kpiTiles([
    [`${y} toplamı`, money0(total), !left ? 'alınan' : !whole ? `beklenen, ${upTo}` : sum(g) > 0 ? 'alınan + beklenen' : 'beklenen'],
    ...[
      whole && before > 0 && ['Önceki yıla göre', signText(change, (v) => pctText(v, 0)), `${y - 1}: ${money0(before)}`, change >= 0 ? 'up' : 'down'],
      y === nowYear && ['Kalan beklenen', money0(left), 'yıl sonuna kadar'],
      ['Aylık ortalama', money0(avg), span < 12 ? `${span} aya bölünür` : '12 aya bölünür'],
      ['Ödeme olan ay', String(tot.filter((v) => v > 0).length), `${span} ay içinde`],
    ].filter(Boolean).slice(0, 2),
    ['En yüksek ay', total > 0 ? MONTHS_FULL[best] : '—', total > 0 ? money0(tot[best]) : 'ödeme yok'],
  ]));
  const T = theme(), acc = `rgb(${T.acc})`, soft = `rgba(${T.acc},.38)`, gap = (v) => ({ top: 0, left: 0, right: 0, bottom: v ? 2 : 0 });
  put('chartLeg', legendItems([sum(g) > 0 && [acc, 'Alınan'], left > 0 && [soft, 'Beklenen'], before > 0 && [T.prev, String(y - 1)]].filter(Boolean)) + '<span id="chartUnit"></span>');
  const thick = (stack, width) => (stack === 'p' ? Math.min(16, width / 60) : Math.min(30, width / 27)), W = wrap.clientWidth;
  const round = { topLeft: 4, topRight: 4 }, bar = (label, data, backgroundColor, stack, more) => ({ label, data: data.map((v) => v || null), backgroundColor, stack, borderColor: 'transparent', borderSkipped: false, borderRadius: round, barThickness: thick(stack, W), ...more });
  const now = y === nowYear ? Number(t.slice(5, 7)) - 1 : -1, small = (ch) => ch.chart.width < 560;
  drawChart('chart', {
    type: 'bar',
    plugins: [barTotals(tot, avg)],
    data: {
      labels: MONTHS,
      datasets: [
        ...(before > 0 ? [bar(String(y - 1), prev, T.prev, 'p', { borderWidth: { top: 0, left: 0, right: 2, bottom: 0 } })] : []),
        bar('Alınan', g, acc, 's', { borderWidth: 0, borderRadius: (c) => (e[c.dataIndex] > 0 ? 0 : round) }),
        bar('Beklenen', e, soft, 's', { borderWidth: (c) => gap(g[c.dataIndex] > 0) }),
      ],
    },
    tune: (o) => {
      o.onResize = (ch, { width }) => ch.data.datasets.forEach((d) => { d.barThickness = thick(d.stack, width); });
      o.layout = { padding: { top: 26 } };
      Object.assign(o.scales.y, { display: false, max: Math.max(...tot, ...prev) || 1 }); // en uzun çubuk alanı doldurur
      o.scales.x.border = { color: T.line };
      o.scales.x.ticks = { autoSkip: false, maxRotation: 0, color: (c) => (c.index === now ? acc : T.tick), font: (c) => ({ size: small(c) ? 10.5 : 12, weight: c.index === now ? 700 : 500 }) };
      o.plugins.legend.display = false;
      Object.assign(o.plugins.tooltip, { filter: (c) => c.parsed.y > 0, itemSort: (a, b) => b.dataset.stack.localeCompare(a.dataset.stack) || a.datasetIndex - b.datasetIndex });
      o.plugins.tooltip.callbacks.title = (items) => (items.length ? `${MONTHS_FULL[items[0].dataIndex]} ${y}` : '');
    },
  }, state.cur);
  setNote('chartNote', `${noFx ? 'USD/TRY kuru alınamadığı için bazı ödemeler eksik (Ayarlar → Verileri yenile). ' : ''}${avg > 0 ? `Kesik çizgi: aylık ortalama ${money0(avg)}. ` : ''}${y > nowYear && !whole ? `Beklenen ödemeler 12 ay için hesaplanır; ${y} yılı ${upTo} görünür.` : ''}`,
    'Tutarlar stopaj düşülmüş (net). Beklenen: mevcut adetlerle hesaplanır. Dolar ↔ TL çevirisi: alınanlar ödeme günündeki kurla, beklenenler güncel kurla yapılır.');
}
// Çubukların üstündeki tutarlar ve ortalama çizgisi. Tutarlar yan yana sığmıyorsa (telefon, büyük TL tutar) bin olarak yazılır.
const barTotals = (tot, avg) => ({ id: 'tops', afterDatasetsDraw: (ch) => {
  const { ctx, chartArea: a, scales: { y } } = ch, T = theme(), slot = a.width / 12, bars = ch.getDatasetMeta(ch.data.datasets.length - 1).data;
  ctx.save();
  if (avg > 0) {
    ctx.strokeStyle = T.tick; ctx.globalAlpha = .7; ctx.lineWidth = 1.5; ctx.setLineDash([6, 4]);
    ctx.beginPath(); ctx.moveTo(a.left, y.getPixelForValue(avg)); ctx.lineTo(a.right, y.getPixelForValue(avg)); ctx.stroke();
    ctx.globalAlpha = 1; ctx.setLineDash([]);
  }
  ctx.font = `600 ${slot < 45 ? 10 : 12.5}px Inter, system-ui, sans-serif`; ctx.textAlign = 'center';
  const size = (s) => ctx.measureText(s).width, full = (d) => (v) => money(v, state.cur, d), fits = (f) => tot.every((v) => !(v > 0) || size(f(v)) <= slot - 2), max = Math.max(...tot);
  const wide = max >= 1000 && !fits(full(0)); // küçük portföyde kuruş da yazılır
  const text = wide ? (v) => (v / 1000).toLocaleString('tr-TR', { maximumFractionDigits: v < 1e5 ? 1 : 0 }) : max < 100 && fits(full(2)) ? full(2) : full(0);
  const unit = document.getElementById('chartUnit'), said = wide ? `Tutarlar bin ${state.cur === 'USD' ? '$' : '₺'}` : '';
  if (unit && unit.textContent !== said) unit.textContent = said;
  ctx.lineWidth = 4; ctx.lineJoin = 'round'; ctx.strokeStyle = T.ring; ctx.fillStyle = T.text;
  tot.forEach((v, i) => {
    if (!(v > 0)) return;
    const s = text(v), half = size(s) / 2, x = Math.min(Math.max(bars[i].x, half), ch.width - half), at = y.getPixelForValue(v) - 8;
    ctx.strokeText(s, x, at); ctx.fillText(s, x, at);
  });
  ctx.restore();
} });

// Tarihe göre sıralı [[iso, değer], ...] dizisinde o güne kadarki son değer.
function lastAt(arr, iso) {
  if (!arr?.length) return null;
  if (arr[0][0] > iso) return arr[0][1];
  let lo = 0, hi = arr.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (arr[mid][0] <= iso) lo = mid; else hi = mid - 1; }
  return arr[lo][1];
}
const fxAt = (iso) => lastAt(cache.fxHist, iso) || cache.fx;
function convAt(value, from, iso, to = state.cur) {
  if (from === to) return value;
  const fx = fxAt(iso);
  if (!fx) return NaN;
  if (from === 'USD' && to === 'TRY') return value * fx;
  if (from === 'TRY' && to === 'USD') return value / fx;
  return NaN;
}

// Son fiyat güncellemesinin saati (kısa notta) ve piyasa saatleri (ayrıntıda; bugünkü nokta piyasa açılana kadar dünkü kapanışla aynıdır).
function priceTime() {
  const at = Math.max(0, ...visible().filter((h) => !h.bond).map((h) => cache.data[h.symbol]?.fetchedAt || 0));
  return at ? new Date(at).toLocaleString('tr-TR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
}
const PRICE_HOURS = 'Fiyatlar 15 dakikada bir yenilenir ve 15 dakikaya kadar gecikmeli olabilir. Bugünün noktası piyasa açılana kadar önceki kapanışla aynıdır: ABD TSİ 17:30–24:00 (yaz saatinde 16:30–23:00), BIST 10:00–18:00.';

const RANGES = [['1H', 7], ['1A', 30], ['3A', 91], ['6A', 182], ['1Y', 365], ['3Y', 1095], ['5Y', 1826], ['ALL', null]];

// Gün gün: yatırılan para (adet eklemeleri o günün fiyatıyla), portföy değeri, alınan temettü ve yıllık temettü geliri.
function growthSeries(hs) {
  const t = today();
  let first = hs.map((h) => h.log[0]?.d).filter(Boolean).sort()[0];
  if (!first || first > t) return [];
  if (first < addDays(t, -3650)) first = addDays(t, -3650);
  const flows = [];
  for (const h of hs) {
    const info = cache.data[h.symbol], c = curOf(h);
    if (h.trades?.length) { // Midas'tan: gerçek alış/satış fiyatı ve komisyon (satışta eksi)
      for (const tr of h.trades) flows.push({ d: tr.d < first ? first : tr.d, n: tr.q * tr.p + (tr.f || 0), c, at: tr.d });
      continue;
    }
    let prev = 0;
    for (const e of h.log) {
      const d = e.d < first ? first : e.d;
      const p = lastAt(info?.px, d);
      if (p) flows.push({ d, n: (e.q - prev) * p, c, at: d });
      prev = e.q;
    }
  }
  flows.sort((a, b) => a.d.localeCompare(b.d));
  const rec = hs.flatMap((h) => received(h).map((r) => ({ d: r.pay, n: r.value, c: curOf(h) }))).sort((a, b) => a.d.localeCompare(b.d));
  const evsBy = new Map(hs.map((h) => [h.symbol, events(h).filter((e) => !e.estAmt)]));
  const out = [];
  // Temettüyle yapılan alım "yatırılan"a sayılmaz: alınıp henüz harcanmamış temettü (aynı para biriminde) varsa
  // alışın o kadarı temettüden karşılanır (reinv), yalnızca kalanı cepten eklenen paradır (invested).
  // cash: harcanmadan duran temettü. Getiri = değer + cash − invested (temettüyle alınan hisse zaten değerin içinde).
  const pool = {};
  let fi = 0, ri = 0, invested = 0, divs = 0, reinv = 0;
  for (let d = first; d <= t; d = addDays(d, 1)) {
    while (ri < rec.length && rec[ri].d <= d) {
      const r = rec[ri++];
      divs += convAt(r.n, r.c, r.d) || 0;
      pool[r.c] = (pool[r.c] || 0) + r.n;
    }
    while (fi < flows.length && flows[fi].d <= d) {
      const f = flows[fi++];
      const use = f.n > 0 ? Math.min(pool[f.c] || 0, f.n) : 0;
      if (use > 0) { pool[f.c] -= use; reinv += convAt(use, f.c, f.at) || 0; }
      invested += convAt(f.n - use, f.c, f.at) || 0;
    }
    const wd = new Date(d + 'T00:00:00Z').getUTCDay();
    if ((wd === 0 || wd === 6) && d !== t && d !== first) continue; // hafta sonları atlanır
    let value = 0, income = 0;
    for (const h of hs) {
      const q = qtyAt(h, d);
      if (!(q > 0)) continue;
      const info = cache.data[h.symbol], c = curOf(h);
      const p = d === t && info?.price ? info.price : lastAt(info?.px, d); // bugün: anlık fiyat
      if (p) value += convAt(q * p, c, d);
      income += convAt(q * annualPerShare(evsBy.get(h.symbol), d, h) * net(h, d), c, d);
    }
    out.push({ d, invested, value, divs, income, reinv, cash: divs - reinv });
  }
  return out;
}

// Zaman ağırlıklı getiri endeksi (1 = ilk alıştan önce): eklenen ve çekilen para (yatırılan'daki değişim) ayıklanır, kalan
// değişim günden güne zincirlenir. Eklenen para gün başında, satıştan çıkan para gün sonunda hesaba girer.
// Değer = portföy değeri + harcanmamış temettü: temettü ödenince değerden nakde geçer, getiriyi değiştirmez.
function twrIndex(all) {
  const out = [];
  let idx = 1, prevV = 0, prevInv = 0;
  for (const x of all) {
    const V = x.value + x.cash, F = x.invested - prevInv;
    let r = 0;
    if (F >= 0) { const base = prevV + F; if (base > 0) r = (V - prevV - F) / base; } else if (prevV > 0) r = (V - F) / prevV - 1;
    if (Number.isFinite(r) && r > -1) idx *= 1 + r;
    out.push(idx);
    prevV = V; prevInv = x.invested;
  }
  return out;
}

// Çizgi adları sağ uçta yazılır: üstte kalanın adı üstüne, altta kalanınki altına; ayrı bir renk açıklaması gerekmez.
const LINE_NAMES = { id: 'names', afterDatasetsDraw: (ch) => {
  const { ctx, chartArea: a } = ch, T = theme(), sets = ch.data.datasets, pts = sets.map((_, i) => ch.getDatasetMeta(i).data);
  if (!pts.length || !pts[0].length) return;
  const upper = pts[1] && pts[1].at(-1).y < pts[0].at(-1).y ? 1 : 0;
  ctx.save();
  ctx.font = `600 ${ch.width < 560 ? 11 : 12.5}px Inter, system-ui, sans-serif`; ctx.textAlign = 'right'; ctx.lineJoin = 'round'; ctx.strokeStyle = T.ring;
  sets.forEach((d, i) => {
    const p = pts[i].at(-1), w = ctx.measureText(d.label).width, x = Math.max(p.x - 2, a.left + w);
    const near = pts.flatMap((list) => list.filter((q) => q.x >= x - w - 8).map((q) => q.y));
    let y = i === upper ? Math.max(Math.min(...near) - 12, 12) : Math.max(...near) + 20;
    if (y > a.bottom - 5) y = Math.min(...pts[i].filter((q) => q.x >= x - w - 8).map((q) => q.y)) - 12; // altta yer yoksa kendi çizgisinin üstüne
    ctx.beginPath(); ctx.arc(p.x, p.y, 5, 0, 7); ctx.fillStyle = d.borderColor; ctx.fill(); ctx.lineWidth = 2; ctx.stroke();
    ctx.lineWidth = 4; ctx.strokeText(d.label, x, y); ctx.fillStyle = T.text; ctx.fillText(d.label, x, y);
  });
  ctx.restore();
} };

function renderGrowth(hs) {
  if (!RANGES.some((r) => r[0] === state.range)) state.range = '1Y'; // listede olmayan (eski sürümden kalma) bir aralık 1 Yıl'a döner
  document.querySelectorAll('#range button').forEach((b) => b.classList.toggle('on', b.dataset.v === state.range));
  document.querySelectorAll('#growthMode button').forEach((b) => b.classList.toggle('on', b.dataset.v === state.growthMode));
  const all = growthSeries(hs);
  const days = RANGES.find((r) => r[0] === state.range)?.[1];
  const from = days ? addDays(today(), -days) : '0000';
  const s = all.filter((x) => x.d >= from);
  const T = theme();
  const noFx = s.length && !Number.isFinite(s.at(-1).value + s.at(-1).invested + s.at(-1).divs);
  document.getElementById('growth').parentElement.hidden = !s.length || !!noFx;
  if (!s.length || noFx) {
    put('growthSummary', ''); put('growthKpis', ''); charts.growth?.destroy(); delete charts.growth;
    return setNote('growthNote', noFx ? 'USD/TRY kuru alınamadığı için dolar ve TL kalemler birlikte hesaplanamıyor. Ayarlar → Verileri yenile.' : 'Grafik için en az bir kalem ekleyin.');
  }
  const a = s[0], b = s.at(-1), cls = (v) => (v >= 0 ? 'up' : 'down'), when = priceTime(), prices = when ? ` · Fiyatlar ${when}` : '';
  const hero = (name, big, side, note) => put('growthSummary', `<span class="k">${name}</span><div class="hero">${big}${side}</div>${note ? `<p>${note}</p>` : ''}`);
  // Kısa aralıkta (ya da yeni portföyde) gün ve ay, uzunda ay ve yıl yazılır.
  const daily = daysBetween(a.d, b.d) <= 200;
  const labels = s.map((x) => new Date(x.d + 'T00:00:00').toLocaleDateString('tr-TR', daily ? { day: 'numeric', month: 'short' } : { month: 'short', year: '2-digit' }));
  const line = (label, data, rgb, more) => ({ label, data, borderColor: `rgb(${rgb})`, backgroundColor: `rgba(${rgb},.10)`, fill: false, pointRadius: 0, pointHoverRadius: 4, borderWidth: 2, tension: .15, ...more });
  const area = (target) => ({ fill: { target, above: `rgba(${T.good},.13)`, below: `rgba(${T.bad},.16)` } }); // kazanç yeşil, zarar kırmızı
  const draw = (datasets, fmt = (v, d) => money(v, state.cur, d), footer) => drawChart('growth', { type: 'line', plugins: [LINE_NAMES], data: { labels, datasets }, tune: (o) => {
    o.layout = { padding: { right: 8, top: 22 } };
    o.scales.x.ticks.maxTicksLimit = innerWidth < 640 ? 4 : 9;
    const all = datasets.flatMap((d) => d.data), low = Math.min(...all);
    Object.assign(o.scales.y, { grace: '28%', beginAtZero: low >= 0 && low < Math.max(...all) * .4, border: { display: false } }); // grace: çizgi adlarına yer
    Object.assign(o.scales.y.ticks, { maxTicksLimit: 6, callback: (v, _, ticks) => fmt(v, ticks.every((x) => Number.isInteger(x.value)) ? 0 : 2) });
    o.plugins.legend.display = false;
    Object.assign(o.plugins.tooltip.callbacks, { title: (items) => (items.length ? trDate(s[items[0].dataIndex].d) : ''), footer: (items) => (footer && items.length ? footer(s[items[0].dataIndex]) : '') });
  } }, state.cur, fmt);

  // Aralık portföyün ilk gününü kapsıyorsa "bu aralıkta" toplam getiriyle aynıdır (ilk günün alış fiyatı ile kapanışı arasındaki fark da dahil).
  const wholeRange = a === all[0], idx = twrIndex(all), age = daysBetween(all[0].d, b.d), pctOf = (v) => (v - 1) * 100;
  const yearly = age >= 365 ? pctOf(idx.at(-1) ** (365 / age)) : null;
  put('growthKpis', kpiTiles([
    ['Yatırılan', money0(b.invested), 'cebinizden çıkan para'],
    ['Portföy değeri', money0(b.value), 'bugünkü fiyatla'],
    ['Alınan temettü', money0(b.divs), b.reinv >= 1 ? `${money0(b.reinv)} yeniden yatırıldı` : 'net, bugüne kadar'],
    yearly != null ? ['Yıllık ortalama', signText(yearly, pctText), 'bileşik getiri', cls(yearly)] : ['İlk alış', trDate(all[0].d), age ? `${age} gün oldu` : 'bugün'],
  ]));

  if (state.growthMode === 'pct') {
    const i0 = all.indexOf(a), base = wholeRange ? 1 : idx[i0]; // başlangıç = ilk alıştan önce
    const P = (v) => signText(v, (x) => pctText(x, 2)), series = s.map((x, k) => pctOf(idx[i0 + k] / base)), since = pctOf(idx.at(-1));
    hero('Yüzde getiri (temettüler dahil)', P(since), '', wholeRange ? '' : `Bu aralıkta <b class="${cls(series.at(-1))}">${P(series.at(-1))}</b>`);
    draw([line('Getiri', series, T.good, area('origin'))],
      (v, d) => `${v < 0 ? '−' : ''}${pctText(Math.abs(v), d)}`);
    setNote('growthNote', `Eklediğiniz ve çektiğiniz paradan arındırılmış getiri (zaman ağırlıklı)${prices}.`,
      'Her gün o gün eklenen ya da satışla çıkan para ayıklanır, portföyün (değer + harcanmamış temettü) kalan değişimi bulunur ve günler zincirlenir. ' +
      'Böylece oran ne zaman ne kadar para eklediğinize bağlı olmaz; fonların açıkladığı getiriyle karşılaştırılabilir. Eklenen para gün başında ' +
      '(alış o gün yapıldığından o günkü fiyat hareketi de ona aittir), satıştan çıkan para gün sonunda hesaba girer. Aralık seçilince çizgi aralığın başından ' +
      'yeniden başlar. Yıllık ortalama, ilk alıştan bu yana en az bir yıl geçtiyse bileşik olarak verilir. Seçili para birimiyle hesaplanır: ₺ seçiliyken kur ' +
      'değişimi de getiriye dahildir. ' + PRICE_HOURS);
  } else if (state.growthMode === 'income') {
    const ch = b.income - a.income;
    hero('Yıllık temettü geliri', money0(b.income), '', `Bu aralıkta <b class="${cls(ch)}">${signText(ch, money0)}</b> · alınan <b>${money0(b.divs - a.divs)}</b>`);
    draw([line('Yıllık temettü geliri', s.map((x) => x.income), T.acc), line('Toplam alınan', s.map((x) => x.divs), T.second)]);
    setNote('growthNote', `${T.accName}: o günkü adetlerle bir yılda alacağınız net temettü · ${T.secondName}: bugüne kadar alınan.`,
      `${T.accName} çizgi eklemeler ve temettü artışlarıyla yükselir. Tek seferlik ekstra temettüler dahil edilmez; bu yüzden üstteki "Yıllık beklenen"den farklı olabilir. ${T.secondName} çizgi o güne kadar hesabınıza geçen net temettülerin toplamıdır.`);
  } else {
    const gain = (x) => x.value + x.cash - x.invested, total = gain(b), period = total - gain(a);
    const side = (v, d) => (d > 0 ? signText((v / d) * 100, pctText) : '—');
    hero('Toplam getiri (temettüler dahil)', signText(total, money0), `<small class="${cls(total)}">${side(total, b.invested)}</small>`,
      wholeRange ? '' : `Bu aralıkta <b class="${cls(period)}">${signText(period, money0)} (${side(period, a.value + b.invested - a.invested)})</b>`);
    draw([
      line('Değer + temettü', s.map((x) => x.value + x.cash), T.good, area(1)),
      line('Yatırılan para', s.map((x) => x.invested), T.inv, { stepped: true }),
    ], undefined, (x) => `Kazanç: ${signText(gain(x), (v) => money(v, state.cur))}`);
    setNote('growthNote', `İki çizginin arası kazancınızdır; değer yatırdığınızın altına inerse alan kırmızı olur${prices}.`,
      'Gri çizgi eklediğiniz paradır: Midas\'tan gelen ETF\'lerde gerçek alış fiyatı ve komisyon, elle girilen kalemlerde adet artışları o günün kapanış fiyatıyla. Temettüyle yapılan alımlar buraya eklenmez: alınıp henüz harcanmamış temettü varsa alışın o kısmı temettüden sayılır. ' +
      'Yeşil çizgi, portföyün değerine bugüne kadar alınan ama yeniden yatırılmamış net temettüleri ekler (yeniden yatırılan zaten değerin içindedir). ' +
      'Geçmiş değerler o günün USD/TRY kuruyla çevrilir. ' + PRICE_HOURS);
  }
}

// ---------- Vergi beyan sınırları (GİB, Menkul Sermaye İradı Elde Eden Mükellefler İçin Vergi Rehberi, 2026) ----------
// GVK 86/1-d: Türkiye'de stopaja ve istisnaya tabi olmayan menkul sermaye iratları (yurt dışı temettü ve faiz): ABD bölümü.
// GVK 86/1-c: stopaja tabi tutulmuş iratlar (oran %0 olsa da): Eurobond kuponu, Türk şirketlerinin yurt dışında çıkardığı
// tahviller, yurt içi temettünün vergiye tabi yarısı; sınır gelir vergisi tarifesinin ikinci dilimidir: Eurobond bölümü.
// Her yıl Aralık sonunda Gelir Vergisi Genel Tebliği ile açıklanır; yeni yılın tutarı açıklanınca buraya bir satır eklenir.
const DECLARE_LIMITS = { 2025: 18000, 2026: 22000 };
const BOND_LIMITS = { 2025: 330000, 2026: 400000 };
const TAX_NOTICE = { year: 2026, no: 332, url: 'https://www.resmigazete.gov.tr/eskiler/2025/12/20251231M5-30.pdf' }; // sınırları açıklayan tebliğ; yeni yılın satırıyla birlikte yenilenir
const TAX_WARN = 0.8; // yıl sonu tahmini sınırın %80'ini geçince uyar
const taxOpen = { us: false, eb: false, sale: false, hist: false, rules: false }; // ayrıntılar açık mı (her yenilemede kapanmasın)
let histPage = 0; // temettü geçmişinde açık sayfa (0 = en yeni 10 ödeme)

// ---------- TCMB döviz alış kuru ----------
// Yurt dışı temettü ve kuponun, alış ve satış bedelinin TL karşılığı o günün TCMB döviz alış kuruyla bulunur (o gün kur
// açıklanmadıysa önceki iş günününkiyle). Kurlar sunucudan bir kez alınıp saklanır: cache.tcmb[gün] = [kur, kurun günü].
// Alınamazsa (sunucu ya da TCMB yanıt vermezse) Yahoo'nun o günkü kapanışı kullanılır ve bu yazılır.
const tcmbTried = new Map(); // gün → son deneme zamanı: alınamayan gün aynı oturumda durmadan istenmesin
let tcmbBusy = false;
function tcmbAt(iso) {
  const t = today(), d = iso > t ? t : iso, e = cache.tcmb?.[d];
  if (e) return { rate: e[0], date: e[1], src: 'TCMB' };
  const y = fxAt(d);
  return y ? { rate: y, date: d, src: 'Yahoo' } : null;
}
async function ensureTcmb(dates) {
  const t = today(), now = Date.now(), wait = 30 * 60000;
  cache.tcmb ||= {};
  // Damgası ([2]) olan kur, günü bitmeden alınmıştır: 15:30'dan önceki olabilir, gün geçince yeniden istenir.
  const fresh = (d) => { const r = cache.tcmb[d]; return r && (r[2] ? d === t && now - r[2] < wait : d < t); };
  const want = [...new Set(dates.map((d) => (d > t ? t : d)))].filter((d) => ISO_D.test(d) && !fresh(d) && now - (tcmbTried.get(d) || 0) > wait);
  if (!want.length || tcmbBusy) return false;
  tcmbBusy = true;
  let got = false;
  try {
    for (let i = 0; i < want.length; i += 15) { // küçük parçalar: TCMB yavaşsa bile istek süresi dolmasın, alınanlar kalsın
      const part = want.slice(i, i + 15);
      part.forEach((d) => tcmbTried.set(d, now));
      const j = await api({ tcmb: part.join(',') });
      for (const [d, r] of Object.entries(j.tcmb || {})) { cache.tcmb[d] = d < t ? r : [...r, Date.now()]; got = true; }
    }
  } catch { /* sunucu henüz eski sürümse ya da TCMB yanıt vermezse Yahoo kuru kalır */ }
  tcmbBusy = false;
  if (got) saveCache();
  return got;
}

// ---------- Yİ-ÜFE (satış kazancında maliyet endekslemesi) ----------
// TCMB üretici fiyatları tablosundaki aylık değişimler (%), 2003-02'den 2026-11'e; 2014 öncesi aynı serinin devamı olan ÜFE.
// Endeks 2003-01 = 100'den zincirlenir (yıllık değişimle en çok ±0,03 puan fark). Sonraki aylar sunucudan (TCMB) alınır.
const UFE_LAST = '2026-11';
const UFE_MONTHLY = '2.2,1.73,-0.82,-0.98,-0.24,0.36,0.54,-0.09,1.06,2.12,0.47,3.77,0.21,0.59,2.27,4.54,0.8,-0.74,0.97,0.72,2.47,0,-1.08,-0.41,0.11,1.26,1.21,0.2,-0.48,-0.74,1.04,0.78,0.68,-0.95,-0.04,1.96,0.26,0.25,1.94,2.77,4.02,0.86,-0.75,-0.23,0.45,-0.29,-0.12,-0.05,0.95,0.97,0.8,0.39,-0.11,0.06,0.85,1.02,-0.13,0.89,0.15,0.42,2.56,3.17,4.5,2.12,0.32,1.25,-2.34,-0.9,0.57,-0.03,-3.54,0.23,1.17,0.29,0.65,-0.05,0.94,-0.71,0.42,0.62,0.28,1.29,0.66,0.58,1.66,1.94,2.35,-1.15,-0.5,-0.16,1.15,0.51,1.21,-0.31,1.31,2.36,1.72,1.22,0.61,0.15,0.01,-0.03,1.76,1.55,1.6,0.65,1,0.38,-0.09,0.36,0.08,0.53,-1.49,-0.31,0.26,1.03,0.17,1.66,-0.12,-0.18,-0.13,0.81,-0.51,1,1.46,0.99,0.04,0.88,0.69,0.62,1.11,3.32,1.38,0.74,0.09,-0.52,0.06,0.73,0.42,0.85,0.92,-0.97,-0.76,0.33,1.2,1.05,1.43,1.11,0.25,-0.32,0.98,1.53,-0.2,-1.42,-0.33,0.55,-0.2,0.4,0.52,1.48,0.41,0.21,0.08,0.29,0.84,2,2.98,3.98,1.26,1.04,0.76,0.52,0.07,0.72,0.85,0.24,1.71,2.02,1.37,0.99,2.68,1.54,2.6,3.79,3.03,1.77,6.6,10.88,0.91,-2.53,-2.22,0.45,0.09,1.58,2.98,2.67,0.09,-0.99,-0.59,0.13,0.17,-0.08,0.69,1.84,0.48,0.87,1.28,1.54,0.69,1.02,2.35,2.65,3.55,4.08,2.36,2.66,1.22,4.13,4.34,3.92,4.01,2.46,2.77,1.55,5.24,9.99,19.08,10.45,7.22,9.19,7.67,8.76,6.77,5.17,2.41,4.78,7.83,0.74,-0.24,4.15,1.56,0.44,0.81,0.65,6.5,8.23,5.89,3.4,1.94,2.81,1.14,4.14,3.74,3.29,3.6,1.96,1.38,1.94,1.68,1.37,1.29,0.66,0.4,3.06,2.12,1.88,2.76,2.48,2.46,1.73,2.48,2.52,1.63,0.84,0.75,2.67,2.43,2.3,3.17,2.75,1.8,1.52,2.57,2.07,1.65,1.31';
let ufeMap = null, ufeTried = false;
function ufeIndex() {
  if (ufeMap) return ufeMap;
  const map = { '2003-01': 100 };
  let k = '2003-01', v = 100;
  for (const r of UFE_MONTHLY.split(',').map(Number)) { k = addMonths(k, 1); v *= 1 + r / 100; map[k] = v; }
  for (let m = addMonths(k, 1); Number.isFinite(cache.ufe?.[m]); m = addMonths(m, 1)) { v *= 1 + cache.ufe[m] / 100; map[m] = v; k = m; }
  map.last = k;
  return (ufeMap = map);
}
// Satış ayından önceki ayın endeksi henüz yoksa (yeni ay açıklandı ama sitede yok) sunucudan bir kez istenir.
async function ensureUfe() {
  if (ufeTried || addMonths(monthKey(today()), -1) <= ufeIndex().last) return false;
  ufeTried = true;
  try {
    const j = await api({ ufe: 1 });
    cache.ufe = Object.fromEntries(Object.entries(j.ufe || {}).filter(([m, r]) => m > UFE_LAST && Number.isFinite(r)));
    ufeMap = null;
    saveCache();
    return ufeIndex().last > UFE_LAST;
  } catch { return false; }
}
// Endeksleme: alış ayı dahil, satış ayı hariç, yani alış ayından önceki ay ile satış ayından önceki ayın endeksi oranı.
// Artış %10'un altındaysa maliyet artırılmaz. stale: satıştan önceki ayın endeksi yok, son açıklanan ay kullanıldı.
function ufeRatio(buyIso, saleIso) {
  const I = ufeIndex(), a = addMonths(monthKey(buyIso), -1);
  let b = addMonths(monthKey(saleIso), -1), stale = false;
  if (b > I.last) { b = I.last; stale = true; }
  return { ratio: I[a] && I[b] && b > a ? I[b] / I[a] : 1, stale };
}

// Alış partileri (FIFO: satışta önce alınan düşülür). Midas'tan gelenlerde gerçek fiyat ve komisyon, elle girilenlerde
// adet artışı ve azalışı o günün kapanış fiyatıyla. open: elde kalan partiler; sold: yapılmış satışların düştüğü partiler.
function fifo(h) {
  const px = cache.data[h.symbol]?.px;
  const ops = h.trades?.length ? h.trades.map((tr) => ({ d: tr.d, q: tr.q, p: tr.p, f: tr.f || 0, real: true }))
    : h.log.map((e, i, a) => ({ d: e.d, q: e.q - (a[i - 1]?.q || 0), p: lastAt(px, e.d), f: 0, real: false }));
  const open = [], sold = [];
  let missing = false;
  for (const o of ops) {
    if (o.q > 1e-9) { if (o.p > 0) open.push({ d: o.d, q: o.q, p: o.p, f: o.f }); else missing = true; continue; }
    let rest = -o.q;
    while (rest > 1e-9 && open.length) {
      const lot = open[0], take = Math.min(lot.q, rest), part = take / lot.q;
      sold.push({ buy: lot.d, d: o.d, q: take, cost: take * lot.p + lot.f * part, proceeds: o.p > 0 ? take * o.p - (o.f * take) / -o.q : NaN, real: o.real });
      lot.f -= lot.f * part; lot.q -= take; rest -= take;
      if (lot.q <= 1e-9) open.shift();
    }
  }
  return { open, sold, missing };
}

// ABD hisse ve ETF'lerinde satış kazancı (değer artış kazancı): elde kalanlar bugün satılsa ve bu yıl yapılmış satışlar
// (Midas işlemleri). Geçen yılın satışları da (prev) beyan süresi bitene, Mart sonuna kadar gösterilir. Tutarlar TL; alış ve satış bedeli o günlerin TCMB döviz alış kuruyla çevrilir. BIST hisseleri girmez.
function saleTaxPreview() {
  const t = today(), y = t.slice(0, 4), fxNow = tcmbAt(t);
  const from = t.slice(5, 7) <= '03' ? `${y - 1}-01-01` : `${y}-01-01`;
  const rows = [], realized = new Map(), dates = new Set([t]);
  let yahoo = fxNow?.src === 'Yahoo', stale = false, missing = false;
  const indexed = (cost, buy, sale) => { const u = ufeRatio(buy, sale); stale ||= u.stale; return u.ratio >= 1.1 ? cost * u.ratio : cost; };
  for (const h of state.holdings.filter((x) => x.market === 'US' && !x.bond)) {
    const info = cache.data[h.symbol], price = info?.price || info?.px?.at(-1)?.[1];
    const { open, sold, missing: miss } = fifo(h);
    missing ||= miss;
    let q = 0, cost = 0, ix = 0, value = 0;
    for (const lot of open) {
      dates.add(lot.d);
      const fx = tcmbAt(lot.d);
      if (!fx || !fxNow || !(price > 0)) { missing = true; continue; }
      yahoo ||= fx.src === 'Yahoo';
      const c = (lot.q * lot.p + lot.f) * fx.rate;
      q += lot.q; cost += c; ix += indexed(c, lot.d, t); value += lot.q * price * fxNow.rate;
    }
    if (q > 1e-9) rows.push({ sym: short(h.symbol), q, cost, indexed: ix, value, gain: value - ix });
    for (const s of sold) {
      if (!s.real || s.d < from) continue;
      dates.add(s.buy); dates.add(s.d);
      const fb = tcmbAt(s.buy), fs = tcmbAt(s.d);
      if (!fb || !fs || !Number.isFinite(s.proceeds)) { missing = true; continue; }
      yahoo ||= fb.src === 'Yahoo' || fs.src === 'Yahoo';
      const c = s.cost * fb.rate, v = s.proceeds * fs.rate, key = `${h.symbol}|${s.d}`;
      const r = realized.get(key) || realized.set(key, { sym: short(h.symbol), d: s.d, q: 0, cost: 0, indexed: 0, value: 0, gain: 0 }).get(key);
      const i2 = indexed(c, s.buy, s.d);
      r.q += s.q; r.cost += c; r.indexed += i2; r.value += v; r.gain += v - i2;
    }
  }
  const sales = [...realized.values()].sort((a, b) => a.d.localeCompare(b.d));
  return { rows, realized: sales.filter((r) => r.d.startsWith(y)), prev: sales.filter((r) => !r.d.startsWith(y)), dates: rows.length || realized.size || missing ? [...dates] : [], yahoo, stale, missing };
}

// Tahvilin vergi sınıfı. 'tl': TL ya da yurt içinde ihraç (ISIN TR…), geçici 67: stopaj nihai vergidir, hiç beyan edilmez.
// 'ust': ABD Hazinesi'nin kendi tahvili (ISIN US912…), yurt dışı faiz: 86/1-d, ABD temettüsüyle toplanır.
// 'eb': diğer döviz tahviller, yani Hazine Eurobond'u (ISIN US900123…) ve Türk şirket/banka Eurobond'ları: 86/1-c.
function bondTaxClass(b) {
  const isin = String(b?.isin || '').toUpperCase();
  if (b?.currency === 'TRY' || isin.startsWith('TR')) return 'tl';
  return isin.startsWith('US912') ? 'ust' : 'eb';
}
const isUsIncome = (h) => (h.bond ? bondTaxClass(h.bond) === 'ust' : h.market === 'US');
const isEurobond = (h) => !!h.bond && bondTaxClass(h.bond) === 'eb';
// Yurt içi (BIST) temettü. GYO ve diğer yatırım ortaklıkları dahil: onlardan stopaj kesilmez ama GİB rehberindeki genel kurala
// göre ("her türlü hisse senedi kâr payı") brüt tutarın yarısı yine 86/1-c toplamına girer.
const isTrDividend = (h) => h.market === 'TR';

// Bir yılda ödenmiş gelirler: hak sahibi adet (ex-tarihten bir gün önce), brüt tutar ve ödeme günündeki TCMB döviz alış
// kuruyla TL karşılığı (kur alınamadıysa Yahoo kapanışı; fxSrc).
function paidIncome(year, pick) {
  const t = today(), out = [];
  for (const h of state.holdings.filter(pick)) {
    const c = curOf(h);
    for (const e of events(h)) {
      if (e.pay > t || !e.pay.startsWith(String(year))) continue;
      const held = qtyAt(h, addDays(e.ex, -1));
      if (!(held > 0)) continue;
      const fx = c === 'TRY' ? { rate: 1, date: '', src: '' } : tcmbAt(e.pay) || { rate: NaN, date: '', src: '' };
      const gross = held * e.amt, grossTry = gross * fx.rate, rate = taxRate(h, e.pay);
      out.push({ pay: e.pay, ex: e.ex, sym: short(h.symbol), isin: h.bond?.isin || '', cur: c, held, amt: e.amt, gross,
        fx: fx.rate, fxDate: fx.date, fxSrc: fx.src, grossTry, rate, withheld: (grossTry * rate) / 100, done: true });
    }
  }
  return out.sort((a, b) => a.pay.localeCompare(b.pay));
}
const usDividends = (year) => paidIncome(year, isUsIncome);

// Yılın kalan günlerinde beklenen ödemeler (bugünkü adet ve kurla).
function upcomingIncome(year, pick) {
  const t = today(), out = [];
  for (const h of state.holdings.filter(pick)) {
    const c = curOf(h);
    for (const p of projection(h)) {
      if (p.pay > t && p.pay.startsWith(String(year))) {
        out.push({ pay: p.pay, sym: short(h.symbol), isin: h.bond?.isin || '', cur: c, held: p.q, gross: p.cash, grossTry: convAt(p.cash, c, t, 'TRY') || 0, done: false });
      }
    }
  }
  return out;
}
const sumTry = (rows) => rows.reduce((s, r) => s + (r.grossTry || 0), 0);
const taxLevel = (gross, expected, lim) => (!expected ? 'none' : gross > lim ? 'over' : expected > lim ? 'will' : expected >= lim * TAX_WARN ? 'near' : 'ok');
function limitFor(limits, year) {
  const latest = Math.max(...Object.keys(limits).map(Number));
  return { limit: limits[year], lim: limits[year] ?? limits[latest], latest };
}
// ABD (86/1-d): yıl içi brüt, ABD'de kesilen, yıl sonu tahmini.
function usTaxYear(year) {
  const now = year === Number(today().slice(0, 4));
  const rows = usDividends(year), gross = sumTry(rows);
  const expected = now ? gross + sumTry(upcomingIncome(year, isUsIncome)) : gross;
  const L = limitFor(DECLARE_LIMITS, year);
  return { year, rows, gross, expected, withheld: rows.reduce((s, r) => s + (r.withheld || 0), 0), ...L, level: taxLevel(gross, expected, L.lim) };
}
// Eurobond (86/1-c) toplamı: Eurobond kuponları + yurt içi temettünün %50 istisnadan sonra kalan yarısı +
// ABD geliri kendi sınırını aşıp beyan edilecekse o da (GİB rehberi, Örnek 2).
function ebTaxYear(year, us) {
  const now = year === Number(today().slice(0, 4));
  const rows = paidIncome(year, isEurobond), next = now ? upcomingIncome(year, isEurobond) : [];
  const coupons = sumTry(rows), couponsExp = coupons + sumTry(next);
  const trHalf = sumTry(paidIncome(year, isTrDividend)) / 2;
  const trHalfExp = trHalf + (now ? sumTry(upcomingIncome(year, isTrDividend)) / 2 : 0);
  const usIn = us.gross > us.lim ? us.gross : 0, usInExp = us.expected > us.lim ? us.expected : 0;
  const gross = coupons + trHalf + usIn, expected = couponsExp + trHalfExp + usInExp;
  const L = limitFor(BOND_LIMITS, year);
  return { year, rows, next, coupons, couponsExp, trHalf, trHalfExp, usIn, usInExp, gross, expected, ...L, level: taxLevel(gross, expected, L.lim) };
}

// Bölüm başlığı: ikon, ad, kapalıyken görünen kısa durum ve ok.
const taxHead = (k, title, state) => `<span class="tax-head">${icon(k)}<h2>${title}</h2><span class="tax-st">${state}</span>${icon('down', 'chev')}</span>`;
function renderTax() {
  const box = document.getElementById('taxbox');
  const t = today(), y = Number(t.slice(0, 4));
  const fxNow = cache.fx || fxAt(t);
  // Sınırlar TL olarak belirlenir; $ seçiliyken bütün tutarlar güncel kurla dolara çevrilir (tek para birimi).
  const M = (v, d = 2) => (state.cur === 'USD' && fxNow ? money(v / fxNow, 'USD', d) : money(v, 'TRY', d));
  const inUsd = state.cur === 'USD' ? '; yukarıdaki tutarlar güncel kurla dolara çevrilmiştir' : '';
  const us = [y - 1, y].map(usTaxYear);
  const eb = us.map((u) => ebTaxYear(u.year, u));
  const sale = saleTaxPreview();
  // Eksik TCMB kurları ve yeni Yİ-ÜFE ayı arka planda alınır; gelince yalnızca bu bölüm yeniden çizilir.
  ensureTcmb([...us, ...eb].flatMap((o) => o.rows.map((r) => r.pay)).concat(sale.dates)).then((got) => got && renderTax());
  ensureUfe().then((got) => got && renderTax());
  const yahooRows = (list) => list.flatMap((o) => o.rows).filter((r) => r.fxSrc === 'Yahoo').length;
  const fxText = (n, what) => `TL karşılıkları ${what} TCMB döviz alış kuruyla hesaplanır (o gün kur açıklanmadıysa önceki iş günününkiyle)` +
    (n ? `; TCMB kuru alınamayan ${n} ödemede Yahoo kapanışı kullanıldı (yaklaşık)` : '');
  const limText = (o) => (o.limit ? M(o.limit, 0) : `${M(o.lim, 0)} <span class="muted">(${o.year} tutarı henüz açıklanmadı, ${o.latest} tutarı)</span>`);
  const limList = (limits) => Object.keys(limits).map((k) => `${k}: ${money(limits[k], 'TRY', 0)}`).join(' · ');
  const status = (o, none) => ({
    none: `<span class="muted">${o.year === y ? 'Bu yıl' : 'O yıl'} ${none} yok</span>`,
    over: `<span class="down">Sınır aşıldı · ${o.year + 1} Mart'ta beyan gerekir</span>`,
    will: '<span class="warn">Yıl sonunda sınırı aşması bekleniyor</span>',
    near: '<span class="warn">Sınıra yaklaşıyor</span>',
    ok: '<span class="up">Sınırın altında · beyan gerekmez</span>',
  }[o.level]);
  const yearCell = (o) => `<td data-l="Gelir yılı"><b>${o.year}</b>${o.year === y ? ' <span class="muted">(devam ediyor)</span>' : ''}</td>`;
  const expCell = (o) => `<td data-l="Yıl sonu tahmini">${o.year === y ? M(o.expected) : '<span class="muted">yıl kapandı</span>'}</td>`;
  const csvBtns = (list, kind, label) => list.filter((o) => o.level === 'over' || o.level === 'will')
    .map((o) => `<button class="btn" data-csv="${o.year}" data-kind="${kind}">${o.year} ${label} dökümünü indir (CSV)</button>`).join('');
  // Başlık, bu yılın çubuğu ve "Ayrıntılar" düğmesiyle açılıp kapanan gövde.
  const section = (k, title, [prev, cur], none, what, body) => {
    const pct = (v) => (Number.isFinite(v) && cur.lim ? Math.min(100, (v / cur.lim) * 100) : 0);
    const sub = cur.level === 'none' ? '' : cur.level === 'over'
      ? `Sınır ${M(cur.gross - cur.lim, 0)} aşıldı`
      : `Kalan ${M(Math.max(0, cur.lim - cur.gross), 0)}${cur.expected > cur.gross ? ` · yıl sonu tahmini ${M(cur.expected, 0)}` : ''}`;
    const prevDue = prev.level === 'over' && t.slice(5, 7) <= '03'
      ? `<span class="tax-alert down">${prev.year} ${what} sınırı aştı · Mart ayı sonuna kadar beyan gerekir</span>` : '';
    return `<details class="taxd" data-k="${k}"${taxOpen[k] ? ' open' : ''}>
    <summary>
      ${taxHead(k, title, status(cur, none))}
      <span class="tax-line"><span class="tax-num"><b>${y}:</b> ${M(cur.gross, 0)} / ${M(cur.lim, 0)}</span>${status(cur, none)}</span>
      <span class="tax-bar tb-${cur.level}" aria-hidden="true"><i class="got" style="width:${pct(cur.gross)}%"></i><i class="exp" style="width:${Math.max(0, pct(cur.expected) - pct(cur.gross))}%"></i><b style="left:${TAX_WARN * 100}%"></b></span>
      ${sub ? `<span class="tax-sub">${sub}</span>` : ''}${prevDue}
    </summary>
    <div class="tax-body">${body}</div>
  </details>`;
  };

  // ABD temettüsü (86/1-d)
  const usRow = (o) => `<tr>${yearCell(o)}
      <td data-l="Yıllık beyan sınırı">${limText(o)}</td>
      <td data-l="Yıl içi brüt ABD temettüsü">${M(o.gross)}</td>
      ${expCell(o)}
      <td data-l="ABD'de kesilen">${M(o.withheld)}</td><td data-l="Durum">${status(o, 'ABD temettüsü')}</td></tr>`;
  const usCsv = csvBtns(us, 'us', 'ABD temettü');
  const usBody = `<p class="note big"><b>Sınır yıllıktır:</b> bir takvim yılında (1 Ocak – 31 Aralık) alınan tüm ABD temettülerinin toplamına bakılır, aylık değil.
        ABD temettüleri Türkiye'de stopaja tabi olmadığı için <b>tevkifata tabi olmayan menkul sermaye iradı</b> sayılır. Bir yılda elde edilen
        brüt tutarın TL karşılığı (diğer stopajsız menkul ve gayrimenkul sermaye iratlarıyla birlikte) beyan sınırını aşarsa, tamamı ertesi yılın Mart ayında
        yıllık gelir vergisi beyannamesiyle beyan edilir. ABD'de kesilen %20 vergi, ödendiği belgelenirse Türkiye'de bu gelire düşen vergiden mahsup edilebilir;
        mahsup bu vergiyi aşamaz. Yurt içi temettüdeki %50 istisna, portföy yatırımcısının yurt dışı temettüsüne uygulanmaz.
        Eurobond kuponları bu sınıra girmez; onlar için aşağıdaki Eurobond bölümündeki ayrı sınıra bakılır. ABD Hazinesi'nin kendi tahvillerinin
        (ISIN US912…) faizi ise yurt dışı faiz olduğundan burada sayılır.</p>
      <div class="tablewrap"><table class="tax">
        <thead><tr><th>Gelir yılı</th><th>Yıllık beyan sınırı</th><th>Yıl içi brüt ABD temettüsü</th><th>Yıl sonu tahmini</th><th>ABD'de kesilen</th><th>Durum</th></tr></thead>
        <tbody>${us.map(usRow).join('')}</tbody></table></div>
      ${usCsv ? `<div class="tax-csv">${usCsv}</div>` : ''}
      <p class="note">Yıllık beyan sınırları: ${limList(DECLARE_LIMITS)} (GVK 86/1-d)${inUsd}. Yeni yılın tutarı her yıl Aralık sonunda açıklanır.
        Yıl sonu tahmini, yılın kalan ödemelerinin bugünkü adet ve kurla hesabıdır; tahmin sınırın %${TAX_WARN * 100}'ini geçince uyarı verilir. Dolar karşılıkları güncel kurla yaklaşıktır.
        ${fxText(yahooRows(us), 'ödeme günündeki')}. Bu bölüm bilgilendirme amaçlıdır; kesin durum için mali müşavirinize danışın.</p>`;

  // Eurobond (86/1-c)
  const showTr = eb.some((o) => o.trHalfExp > 0), showUs = eb.some((o) => o.usInExp > 0);
  const ebRow = (o) => `<tr>${yearCell(o)}
      <td data-l="Yıllık beyan sınırı">${limText(o)}</td>
      <td data-l="Eurobond kuponu">${M(o.coupons)}</td>
      ${showTr ? `<td data-l="BIST temettüsünün yarısı">${M(o.trHalf)}</td>` : ''}
      ${showUs ? `<td data-l="Beyan edilecek ABD geliri">${o.usIn ? M(o.usIn) : o.usInExp ? '<span class="muted">yıl sonunda eklenecek</span>' : '<span class="muted">sınırın altında</span>'}</td>` : ''}
      <td data-l="Toplam">${M(o.gross)}</td>
      ${expCell(o)}<td data-l="Durum">${status(o, 'Eurobond kuponu')}</td></tr>`;
  const cur = eb[1], list = [...cur.rows, ...cur.next].sort((a, b) => a.pay.localeCompare(b.pay));
  const amt = (r) => (state.cur === 'USD' && r.cur === 'USD' ? money(r.gross, 'USD') : M(r.grossTry));
  const coupons = list.length ? `<h3 class="tax-h3">${y} Eurobond kuponları</h3>
      <div class="tablewrap"><table class="tax">
        <thead><tr><th>Ödeme</th><th>Eurobond</th><th>ISIN</th><th>Nominal</th><th>Brüt kupon</th><th>Durum</th></tr></thead>
        <tbody>${list.map((r) => `<tr><td data-l="Ödeme">${trDate(r.pay)}</td><td data-l="Eurobond"><b>${esc(r.sym)}</b></td><td data-l="ISIN">${esc(r.isin)}</td>
          <td data-l="Nominal">${qtyFmt.format(r.held)}</td><td data-l="Brüt kupon">${amt(r)}</td>
          <td data-l="Durum">${r.done ? '<span class="up">Alındı</span>' : '<span class="muted">Beklenen</span>'}</td></tr>`).join('')}</tbody></table></div>` : '';
  const tl = state.holdings.filter((h) => h.bond && bondTaxClass(h.bond) === 'tl').map((h) => esc(short(h.symbol)));
  const ebCsv = csvBtns(eb, 'eb', 'Eurobond kupon');
  const ebBody = `<p class="note big"><b>Sınır yıllıktır ve ABD temettüsünün sınırından ayrıdır.</b> Hazine'nin yurt dışında çıkardığı döviz tahvillerde
        (Eurobond, ISIN US900123…) kupondan Türkiye'de %0 stopaj kesilir; oran sıfır olsa da gelir <b>stopaja tabi menkul sermaye iradı</b> sayıldığından
        gelir vergisi tarifesinin ikinci dilimine eşit bu sınıra bakılır. Türk şirket ve bankalarının yurt dışında çıkardığı Eurobond'larda vadeye göre
        %0, %3 ya da %7 kesilir; bunlar da aynı sınıra girer ve kesilen vergi beyanda mahsup edilir. Toplam sınırı aşarsa yalnız aşan kısım değil, tamamı
        ertesi yılın Mart ayında yıllık gelir vergisi beyannamesiyle beyan edilir. Bu toplama yurt içi (BIST) temettülerin %50 istisnadan sonra kalan yarısı da
        girer; ABD temettüleriniz kendi sınırını aşıp beyan ediliyorsa onlar da eklenir.</p>
      <div class="tablewrap"><table class="tax">
        <thead><tr><th>Gelir yılı</th><th>Yıllık beyan sınırı</th><th>Eurobond kuponu</th>${showTr ? '<th>BIST temettüsünün yarısı</th>' : ''}${showUs ? '<th>Beyan edilecek ABD geliri</th>' : ''}<th>Toplam</th><th>Yıl sonu tahmini</th><th>Durum</th></tr></thead>
        <tbody>${eb.map(ebRow).join('')}</tbody></table></div>
      ${coupons}
      ${ebCsv ? `<div class="tax-csv">${ebCsv}</div>` : ''}
      <p class="note big"><b>TL Devlet tahvili beyan edilmez:</b> TL tahviller ve yurt içinde çıkarılan tahviller (ISIN TR…${tl.length ? `; sizde ${tl.join(', ')}` : ''})
        geçici 67. madde kapsamındadır. Kesilen stopaj nihai vergidir; tutarı ne olursa olsun beyan edilmez ve bu toplamlara girmez.
        22.12.2021 – 31.12.2026 arasında alınan Devlet tahvillerinde bu stopaj %0'dır; süre uzatılmazsa sonra alınanlarda %10 kesilir
        ve sitede kuponlar bu kesintiden sonraki tutarla gösterilir.</p>
      <p class="note">Yıllık beyan sınırları: ${limList(BOND_LIMITS)} (GVK 86/1-c; gelir vergisi tarifesinin ikinci dilimi)${inUsd}. Yeni yılın tutarı her yıl Aralık sonunda açıklanır.
        Kuponların ${fxText(yahooRows(eb), 'tahsil günündeki').replace('TL karşılıkları ', 'TL karşılığı ')}. Yıl sonu tahmini,
        yılın kalan ödemelerinin bugünkü kurla hesabıdır. Stopajlı iş yeri kira geliriniz varsa o da bu toplama girer; site bunu bilmez. GYO ve diğer yatırım ortaklıklarının
        temettüsünden stopaj kesilmez ama yarısı yine bu toplama girer. Kaynak: GİB, Menkul Sermaye İradı Elde Eden Mükellefler İçin Vergi Rehberi (2026).
        Bu bölüm bilgilendirme amaçlıdır; kesin durum için mali müşavirinize danışın.</p>`;

  box.innerHTML = section('us', 'ABD temettüsü: yıllık vergi beyan sınırı', us, 'ABD temettüsü', 'ABD temettüsü', usBody)
    + section('eb', 'Eurobond: yıllık vergi beyan sınırı', eb, 'Eurobond kuponu', 'Eurobond toplamı', ebBody)
    + saleSection(sale, fxNow, y)
    + histSection()
    + rulesSection();
}

// Sınır ve beyan bilgileri (yalnızca PC'de; style.css telefonda ve tablette gizler): her kuralın bugünkü değeri, yasadaki yeri ve
// değişince nereye bakılacağı. Tutarlar yukarıdaki sabitlerden gelir ve $ seçiliyken de TL yazılır, çünkü sınırlar TL belirlenir.
const LAW_URL = 'https://www.mevzuat.gov.tr/mevzuat?MevzuatNo=193&MevzuatTur=1&MevzuatTertip=4';
const GAZETTE_URL = 'https://www.resmigazete.gov.tr/';
const TREATY_URL = 'https://www.resmigazete.gov.tr/arsiv/23217.pdf'; // Türkiye–ABD çifte vergilendirmeyi önleme anlaşması
const GIB_URL = 'https://gib.gov.tr/vergi-konulari/1_bireysel/10_menkul-sermaye-iradi/10';
function rulesSection() {
  const link = (url, text) => `<a href="${url}" target="_blank" rel="noopener">${text}</a>`;
  const law = (article) => link(LAW_URL, `GVK ${article}`);
  const dmy = (iso, year = (y) => y) => { const [y, m, d] = iso.split('-'); return `${d}.${m}.${year(y)}`; };
  // Yeni tutar Aralık sonunda açıklanır; not, son bilinen yılın Aralık ayından önce yazılmaz.
  const limit = (limits) => {
    const { latest, lim } = limitFor(limits);
    return `${latest}: ${money(lim, 'TRY', 0)}${today() >= `${latest}-12-01` ? `<small>${latest + 1} henüz açıklanmadı</small>` : ''}`;
  };
  const group = (title, where, rows) => `<section class="rule-g"><h3>${title}</h3><p>${where}</p>
      <ul>${rows.map(([name, now, src]) => `<li><b>${name}</b><span>${now}</span>${src}</li>`).join('')}</ul></section>`;
  return `<details class="taxd" data-k="rules"${taxOpen.rules ? ' open' : ''}>
    <summary>${taxHead('info', 'Sınır ve beyan bilgileri', '')}</summary>
    <div class="tax-body">
      ${group("Her yıl, Aralık'ın son günlerinde", `Yeri: ${link(GAZETTE_URL, 'Resmî Gazete')}. Adı: Gelir Vergisi Genel Tebliği (${TAX_NOTICE.year} için ${link(TAX_NOTICE.url, `${TAX_NOTICE.no} seri no`)}).<br>
        Kısa yol: iki sınırı birden yazan GİB sayfası, ${link(GIB_URL, 'Menkul Sermaye İradı')}.`, [
        ['ABD temettüsü beyan sınırı', limit(DECLARE_LIMITS), law('86/1-d')],
        ['Eurobond beyan sınırı', limit(BOND_LIMITS), law('86/1-c')],
        ['Vergi dilimleri', '%15 – %40', law('103')]])}
      ${group('Karar çıktıkça', `Yeri: ${link(GAZETTE_URL, 'Resmî Gazete')}. Adı: Cumhurbaşkanı Kararı. Belli bir günü yoktur.`, [
        ['TL Devlet tahvili stopajı', `%0, ${dmy(TL_GOV_BOND_ZERO.until, yearTo)} kadar alınanlar<small>Son karar: ${link(BOND_ZERO_DECREE.url, `${BOND_ZERO_DECREE.no}, ${dmy(BOND_ZERO_DECREE.date)}`)}</small>`, law('geçici 67')],
        ['Eurobond kupon stopajı', 'Hazine %0 · şirket %0, %3, %7', law('94/1-7')],
        ['BIST temettüsü istisnası', 'Yarısı vergi dışı', law('22/3')]])}
      ${group('Yalnızca kanun ya da anlaşma değişirse', `Yeri: ${link(LAW_URL, 'mevzuat.gov.tr')}. Adı: 193 sayılı Gelir Vergisi Kanunu (GVK); site her zaman son halini gösterir.`, [
        ['ABD hisse ve ETF satış kazancı', 'Beyan sınırı ve istisna yok', law('mük. 80')],
        ['Maliyeti Yİ-ÜFE ile artırma', 'Artış en az %10 ise', law('mük. 81')],
        ["ABD'de kesilen verginin mahsubu", 'Apostil onaylı 1042-S belgesiyle', law('123')],
        ["ABD'nin temettüden kestiği vergi", '%20', link(TREATY_URL, 'Anlaşma md. 10')]])}
    </div>
  </details>`;
}

// ABD hisse ve ETF satışı (değer artış kazancı): beyan sınırı yoktur; elde kalanlar bugün satılsa ve bu yıl yapılmış satışlar.
// Vergi TL üzerinden hesaplandığı için tutarlar $ seçiliyken de TL'dir: dolara çevrilen TL maliyet, ödenen dolar sanılabilir.
// Alınmış temettü ve kuponlar, yeniden eskiye. "Toplam alınan" ile aynı kural: ödeme günü gelmiş, ex-tarihten önceki gün
// elde tutulan adet, o günkü stopaj düşülmüş; seçili para birimine ödeme günündeki kurla çevrilir.
function incomeHistory(hs = visible()) {
  const t = today(), out = [];
  for (const h of hs) {
    const cur = curOf(h), unit = h.bond ? BOND_UNIT : 1;
    for (const e of events(h)) {
      if (e.pay > t) continue;
      const q = qtyAt(h, addDays(e.ex, -1));
      if (!(q > 0)) continue;
      const rate = taxRate(h, e.pay), netv = q * e.amt * (1 - rate / 100);
      out.push({ pay: e.pay, est: e.payKnown === false, sym: h.symbol, label: short(h.symbol), color: colorOf(h), bond: !!h.bond,
        q: q / unit, amt: e.amt * unit, cur, rate, special: !!e.special, net: netv, value: convAt(netv, cur, e.pay) });
    }
  }
  return out.sort((a, b) => b.pay.localeCompare(a.pay) || a.label.localeCompare(b.label));
}
const HIST_PAGE = 10;
function histSection() {
  const list = incomeHistory(), n = list.length;
  const pages = Math.max(1, Math.ceil(n / HIST_PAGE));
  histPage = Math.min(Math.max(0, histPage), pages - 1);
  const amount = (r) => (Number.isFinite(r.value) ? money(r.value, state.cur) : money(r.net, r.cur));
  const item = (r) => `<li><time datetime="${r.pay}">${r.est ? '~' : ''}${trDate(r.pay)}</time>
      <span class="h-k">${avatar(r.sym, r.color)}<span><b>${esc(r.label)}</b>${r.bond ? ' <span class="muted">kupon</span>' : ''}${r.special ? ' <span class="muted">ekstra</span>' : ''}
        <small>${qtyFmt.format(r.q)} adet × ${r.bond ? money(r.amt, r.cur) : perShare(r.amt, r.cur)}${r.rate ? ` · %${r.rate} stopaj` : ''}${r.cur !== state.cur ? ` · net ${money(r.net, r.cur)}` : ''}</small></span></span>
      <em>${amount(r)}</em></li>`;
  const total = list.reduce((s, r) => s + (Number.isFinite(r.value) ? r.value : 0), 0);
  const thisYear = list.filter((r) => r.pay.startsWith(today().slice(0, 4))).reduce((s, r) => s + (Number.isFinite(r.value) ? r.value : 0), 0);
  const nums = pages <= 7 ? [...Array(pages).keys()]
    : [...new Set([0, Math.max(1, histPage - 1), histPage, Math.min(pages - 2, histPage + 1), pages - 1])].filter((p) => p >= 0 && p < pages).sort((a, b) => a - b);
  const pager = pages > 1 ? `<nav class="pager" aria-label="Temettü geçmişi sayfaları">
      <button type="button" data-hp="${histPage - 1}" aria-label="Daha yeni ödemeler"${histPage === 0 ? ' disabled' : ''}>‹</button>
      ${nums.map((p, i) => `${i && p - nums[i - 1] > 1 ? '<span class="muted">…</span>' : ''}<button type="button" data-hp="${p}"${p === histPage ? ' class="on" aria-current="page"' : ''}>${p + 1}</button>`).join('')}
      <button type="button" data-hp="${histPage + 1}" aria-label="Daha eski ödemeler"${histPage === pages - 1 ? ' disabled' : ''}>›</button></nav>` : '';
  const from = histPage * HIST_PAGE;
  return `<details class="taxd" data-k="hist"${taxOpen.hist ? ' open' : ''}>
    <summary>
      ${taxHead('hist', 'Temettü geçmişi', n ? `<span class="muted">${n} ödeme · ${money(total, state.cur)}</span>` : '<span class="muted">Henüz ödeme yok</span>')}
      <span class="tax-line"><span class="tax-num">${n ? `<b>Toplam alınan:</b> ${money(total, state.cur)} · ${n} ödeme` : 'Henüz alınmış temettü ya da kupon yok'}</span>${n ? `<span class="muted">${today().slice(0, 4)}: ${money(thisYear, state.cur)}</span>` : ''}</span>
    </summary>
    <div class="tax-body">
      ${n ? `<h3 class="tax-h3">${pages > 1 ? `${from + 1}–${Math.min(n, from + HIST_PAGE)}. ödemeler (toplam ${n}, yeniden eskiye)` : 'Tüm ödemeler (yeniden eskiye)'}</h3>
      <ul class="hist">${list.slice(from, from + HIST_PAGE).map(item).join('')}</ul>${pager}` : ''}
      <p class="note">Ödeme günü gelmiş temettü ve kuponlar; tutarlar stopaj düşülmüş (net). Adet, ex-tarihten önceki gün elinizde olan adettir.
        ${state.cur === 'USD' ? 'TL ödemeler' : 'Dolar ödemeler'} ödeme günündeki kurla çevrilir; ~ işaretli günler tahminidir. Yukarıdaki filtre (Tümü / ABD / BIST) burada da geçerlidir.</p>
    </div>
  </details>`;
}

function saleSection(sale, fxNow, y) {
  if (!sale.rows.length && !sale.realized.length && !sale.prev.length) return '';
  const M = (v, d = 2) => money(v, 'TRY', d);
  const usd = (v) => (state.cur === 'USD' && fxNow ? ` <span class="muted">(≈ ${money(Math.abs(v) / fxNow, 'USD', 0)})</span>` : '');
  const sumK = (list, k) => list.reduce((s, r) => s + r[k], 0);
  const openGain = sumK(sale.rows, 'gain'), realGain = sumK(sale.realized, 'gain'), yearGain = openGain + realGain, prevGain = sumK(sale.prev, 'gain');
  const G = (v, d = 2) => `<span class="${v >= 0 ? 'up' : 'down'}">${v >= 0 ? '+' : '−'}${M(Math.abs(v), d)}</span>`;
  const row = (r) => `<tr><td data-l="Kalem"><b>${esc(r.sym)}</b>${r.d ? ` <span class="muted">${trDate(r.d)}</span>` : ''}</td>
      <td data-l="Adet">${qtyFmt.format(r.q)}</td><td data-l="Alış maliyeti">${M(r.cost)}</td>
      <td data-l="Endekslenmiş maliyet">${r.indexed > r.cost * 1.0001 ? M(r.indexed) : '<span class="muted">artış %10\'un altında</span>'}</td>
      <td data-l="${r.d ? 'Satış bedeli' : 'Bugünkü değer'}">${M(r.value)}</td><td data-l="Kazanç / zarar">${G(r.gain)}</td></tr>`;
  const table = (list, head) => `<div class="tablewrap"><table class="tax">
      <thead><tr><th>Kalem</th><th>Adet</th><th>Alış maliyeti (TL)</th><th>Endekslenmiş maliyet</th><th>${head}</th><th>Kazanç / zarar</th></tr></thead>
      <tbody>${list.map(row).join('')}</tbody></table></div>`;
  const last = ufeIndex().last, lastName = `${MONTHS_FULL[Number(last.slice(5)) - 1]} ${last.slice(0, 4)}`;
  const status = realGain > 0 ? `<span class="down">${yearIn(y)} satıştan kazanç var · ${y + 1} Mart'ta beyan gerekir</span>`
    : '<span class="muted">Satışta kazanç, tutarı ne olursa olsun beyan edilir</span>';
  const taxOf = (g) => `yaklaşık ${M(g * 0.15, 0)} – ${M(g * 0.4, 0)}${state.cur === 'USD' && fxNow ? ` <span class="muted">(≈ ${money(g * 0.15 / fxNow, 'USD', 0)} – ${money(g * 0.4 / fxNow, 'USD', 0)})</span>` : ''}`;
  const bracket = 'oran diğer gelirlerinizle birlikte hangi dilime düştüğünüze bağlıdır.';
  // Yapılan satışta kazanç varken elde tutulan kalemlerin zararı ancak yıl içinde satılırlarsa düşülür; satılmazsa kazancın
  // vergisi olduğu gibi çıkar. Bu yüzden ikisi toplanıp "toplamda zarar, vergi çıkmaz" denmez.
  const total = !sale.rows.length && !sale.realized.length ? '' : realGain > 0 && openGain < 0
    ? `Bu yıl yapılan satışlarda kazanç ${G(realGain, 0)}${usd(realGain)}. Elde tutulan kalemlerin zararı bu kazançtan yalnızca ${y} bitmeden
      satılırlarsa düşülür. Satılmazlarsa gelir vergisi tarifesine göre %15 ile %40 arasında, ${taxOf(realGain)} vergi çıkar; ${bracket}
      Bugün satılırlarsa toplam ${yearGain > 0 ? `kazanç ${G(yearGain, 0)}${usd(yearGain)} olur ve ${taxOf(yearGain)} vergi çıkar.` : `zarar ${G(yearGain, 0)} olur ve vergi çıkmaz.`}`
    : yearGain > 0
      ? `${sale.realized.length ? `Bu yıl yapılan satışlar ve bugün satılacaklar birlikte` : 'Bugün satılırsa'} kazanç ${G(yearGain, 0)}${usd(yearGain)}. Gelir vergisi tarifesine göre
      %15 ile %40 arasında, ${taxOf(yearGain)} vergi çıkar; ${bracket}`
      : `Toplamda zarar (${G(yearGain, 0)}): vergi çıkmaz; zarar aynı yıl içindeki yurt dışı hisse, fon ve Eurobond satış kazançlarından düşülebilir.`;
  // Geçen yılın satışları: beyan Mart sonuna kadar verilir.
  const prevText = !sale.prev.length ? '' : prevGain > 0
    ? `${yearIn(y - 1)} yapılan satışlarda kazanç ${G(prevGain, 0)}${usd(prevGain)}: ${y} Mart ayı sonuna kadar beyan gerekir. Gelir vergisi tarifesine göre
      %15 ile %40 arasında, ${taxOf(prevGain)} vergi çıkar; ${bracket}`
    : `${yearIn(y - 1)} yapılan satışların toplamı zarar (${G(prevGain, 0)}): bu satışlardan vergi çıkmaz.`;
  const prevAlert = prevGain > 0 ? `<span class="tax-alert down">${yearIn(y - 1)} satıştan kazanç var · Mart ayı sonuna kadar beyan gerekir</span>` : '';
  const heads = [sale.rows.length && `<b>Bugün satılsa:</b> ${G(openGain, 0)}${usd(openGain)}`,
    sale.realized.length && `<b>${yearIn(y)} satılanlar:</b> ${G(realGain, 0)}${usd(realGain)}`,
    sale.prev.length && `<b>${yearIn(y - 1)} satılanlar:</b> ${G(prevGain, 0)}${usd(prevGain)}`].filter(Boolean).join(' · ');
  return `<details class="taxd" data-k="sale"${taxOpen.sale ? ' open' : ''}>
    <summary>
      ${taxHead('sale', 'ABD hisse ve ETF satışı: vergi önizlemesi', realGain > 0 ? status : sale.rows.length ? `<span class="muted">Bugün satılsa</span> ${G(openGain, 0)}` : '')}
      <span class="tax-line"><span class="tax-num">${heads}</span>${status}</span>
      <span class="tax-sub">Alış ve satış bedeli TCMB kuruyla TL'ye çevrilir; dolarda zarar olsa bile kur artışıyla TL'de kazanç çıkabilir.</span>${prevAlert}
    </summary>
    <div class="tax-body">
      <p class="note big"><b>Beyan sınırı yoktur:</b> yurt dışı borsadaki hisse ve ETF'lerin satış kazancı (değer artış kazancı) tutarı ne olursa olsun
        ertesi yılın Mart ayında yıllık beyannameyle beyan edilir ve diğer gelirlerle birlikte %15–%40 tarifesine göre vergilendirilir. Alış ve satış bedeli o
        günlerin TCMB döviz alış kuruyla TL'ye çevrilir. Alıştan satışa Yİ-ÜFE artışı %10 ve üzerindeyse alış maliyeti bu oranda artırılır (alış ayı dahil,
        satış ayı hariç). Satılan adet önce alınan partiden düşülür (FIFO). Aynı yıl içindeki yurt dışı hisse, fon ve Eurobond satış zararları kazançtan
        düşülebilir, başka gelirlerden düşülemez. BIST hisseleri burada yoktur: Türkiye'deki aracı kurumda alınıp satılan BIST hisselerinin kazancı beyan edilmez.</p>
      ${sale.rows.length ? `<h3 class="tax-h3">Elde kalanlar bugün satılsa</h3>${table(sale.rows, 'Bugünkü değer')}` : ''}
      ${sale.realized.length ? `<h3 class="tax-h3">${yearIn(y)} yapılan satışlar (Midas işlemleri)</h3>${table(sale.realized, 'Satış bedeli')}` : ''}
      ${sale.prev.length ? `<h3 class="tax-h3">${yearIn(y - 1)} yapılan satışlar (Midas işlemleri)</h3>${table(sale.prev, 'Satış bedeli')}<p class="note big">${prevText}</p>` : ''}
      ${total ? `<p class="note big">${total}</p>` : ''}
      <p class="note">Midas'tan gelen kalemlerde gerçek alış ve satış fiyatı ile komisyonlar, elle girilenlerde adet artışları o günün kapanış fiyatıyla alınır;
        "bugün satılsa" tutarlarından satış komisyonu düşülmez. Vergi TL üzerinden hesaplandığı için bu bölümdeki tutarlar her zaman TL'dir. Kur: TCMB döviz alış (o gün açıklanmadıysa önceki iş günü)${sale.yahoo ? '; TCMB kuru alınamayan günlerde Yahoo kapanışı kullanıldı (yaklaşık)' : ''}.
        Yİ-ÜFE: TCMB, son ay ${lastName}${sale.stale ? ' (satıştan önceki ayın endeksi henüz sitede yok; son açıklanan ay kullanıldı)' : ''}.
        ${sale.missing ? 'Bazı alışların fiyatı ya da kuru bulunamadığı için hesaba katılmadı. ' : ''}Bu önizleme bilgilendirme amaçlıdır; kesin hesap için mali müşavirinize danışın.</p>
    </div>
  </details>`;
}

const CSV_FX_NOTE = 'Not: kur, ödeme günündeki TCMB döviz alış kurudur; o gün açıklanmadıysa önceki iş gününün kuru alınır ("Kur günü" sütunu). ' +
  'Kur kaynağı Yahoo yazan satırlarda TCMB kuru alınamadığı için Yahoo Finance kapanışı kullanılmıştır (yaklaşık).';
// Beyan için o yılın dökümü (Excel'de Türkçe ayarlarla açılsın diye ; ayraç ve virgüllü ondalık).
async function downloadTaxCsv(year, kind) {
  await ensureTcmb(paidIncome(year, kind === 'eb' ? isEurobond : isUsIncome).map((r) => r.pay));
  const n = (v, d = 2) => (Number.isFinite(v) ? v.toFixed(d).replace('.', ',') : '');
  const qty = (v) => n(v, 4).replace(/,?0+$/, '');
  const d = (iso) => iso.split('-').reverse().join('.');
  let lines, file;
  if (kind === 'eb') {
    const o = ebTaxYear(year, usTaxYear(year)), tot = (label, v) => [label, '', '', '', '', '', '', '', '', n(v)];
    lines = [
      ['Ödeme tarihi', 'Eurobond', 'ISIN', 'Nominal', 'Brüt kupon (döviz)', 'Para birimi', 'TCMB döviz alış', 'Kur günü', 'Kur kaynağı', 'Brüt kupon (TL)'],
      ...o.rows.map((r) => [d(r.pay), r.sym, r.isin, qty(r.held), n(r.gross), r.cur, n(r.fx, 4), r.fxDate ? d(r.fxDate) : '', r.fxSrc, n(r.grossTry)]),
      tot('Eurobond kuponu toplamı', o.coupons),
      ...(o.trHalf ? [tot('BIST temettüsünün vergiye tabi yarısı', o.trHalf)] : []),
      ...(o.usIn ? [tot('Beyan edilecek ABD geliri', o.usIn)] : []),
      tot('Beyan sınırına giren toplam (GVK 86/1-c)', o.gross),
      [],
      [CSV_FX_NOTE],
    ];
    file = `eurobond-kupon-${year}.csv`;
  } else {
    const rows = usDividends(year), sum = (k) => rows.reduce((s, r) => s + (r[k] || 0), 0);
    lines = [
      ['Ödeme tarihi', 'Ex-tarih', 'Sembol', 'Adet', 'Hisse başı brüt (USD)', 'Brüt (USD)', 'TCMB döviz alış', 'Kur günü', 'Kur kaynağı', 'Brüt (TL)', 'ABD stopajı (%)', "ABD'de kesilen (TL)"],
      ...rows.map((r) => [d(r.pay), d(r.ex), r.sym, qty(r.held), n(r.amt, 4), n(r.gross), n(r.fx, 4), r.fxDate ? d(r.fxDate) : '', r.fxSrc, n(r.grossTry), String(r.rate), n(r.withheld)]),
      ['Toplam', '', '', '', '', n(sum('gross')), '', '', '', n(sum('grossTry')), '', n(sum('withheld'))],
      [],
      [CSV_FX_NOTE],
    ];
    file = `abd-temettu-${year}.csv`;
  }
  const cell = (s) => (/[;"\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const blob = new Blob(['﻿' + lines.map((l) => l.map(cell).join(';')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: file });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------- Etkileşim ----------
function bindSeg(id, key) {
  document.getElementById(id).addEventListener('click', (e) => {
    const v = e.target.closest('button')?.dataset.v;
    if (!v) return;
    state[key] = v; save(false); render();
  });
}
bindSeg('filter', 'filter');
bindSeg('cur', 'cur');
bindSeg('growthMode', 'growthMode');
bindSeg('range', 'range');
document.getElementById('chartYear')?.addEventListener('click', (e) => { // ?.: eski kayıtlı sayfada bu düğmeler yok
  const v = Number(e.target.closest('button')?.dataset.v);
  if (v) { chartYear = v; renderMonthly(visible()); }
});
document.getElementById('theme')?.addEventListener('click', (e) => { // ?.: eski kayıtlı sayfada bu düğme yok
  const v = e.target.closest('button')?.dataset.v;
  if (!THEMES[v] || v === themeName()) return;
  state.theme = v; save(false); render(); // grafikler yeni renklerle yeniden çizilir
});

// Grafik sekmeleri: yalnızca görünürlük değişir (yeniden hesap yok); seçim hatırlanır.
const TABS = ['monthly', 'growth', 'mix', 'pf'];
function applyTab() {
  if (!TABS.includes(state.chartTab)) state.chartTab = 'monthly';
  document.querySelectorAll('#chartTab button').forEach((b) => {
    const on = b.dataset.v === state.chartTab;
    b.classList.toggle('on', on); b.setAttribute('aria-selected', on); b.tabIndex = on ? 0 : -1;
  });
  document.querySelectorAll('.tabp').forEach((p) => { p.hidden = p.dataset.tab !== state.chartTab; });
}
function selectTab(v) {
  if (!TABS.includes(v) || v === state.chartTab) return;
  state.chartTab = v; save(false); applyTab();
  for (const c of Object.values(charts)) try { c.resize(); } catch { /* silinmiş grafik */ }
}
const chartTab = document.getElementById('chartTab');
chartTab.addEventListener('click', (e) => selectTab(e.target.closest('button')?.dataset.v));
chartTab.addEventListener('keydown', (e) => { // ← → ile sekmeler arasında gezin
  const d = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
  if (!d) return;
  const next = TABS[(TABS.indexOf(state.chartTab) + d + TABS.length) % TABS.length];
  selectTab(next);
  chartTab.querySelector(`[data-v="${next}"]`)?.focus();
  e.preventDefault();
});

// Arama
const qInput = document.getElementById('q');
const resultsBox = document.getElementById('results');
// Telefonda örnekli uzun yazı kutuya sığmıyor; kısası gösterilir.
const narrow = window.matchMedia('(max-width: 640px)'), longHint = qInput.placeholder;
const setHint = () => { qInput.placeholder = narrow.matches ? 'Hisse, ETF veya fon ara…' : longHint; };
setHint();
narrow.addEventListener?.('change', setHint);
let searchTimer, searchSeq = 0, lastResults = [];
qInput.addEventListener('input', () => {
  clearTimeout(searchTimer);
  const q = qInput.value.trim();
  if (q.length < 2) { resultsBox.hidden = true; return; }
  searchTimer = setTimeout(async () => {
    const seq = ++searchSeq;
    resultsBox.hidden = false;
    resultsBox.innerHTML = '<div class="empty">Aranıyor…</div>';
    try {
      const j = await api({ q });
      if (seq !== searchSeq) return;
      lastResults = j.results;
      resultsBox.innerHTML = j.results.length
        ? j.results.map((r, i) => `<button data-i="${i}">${avatar(r.symbol)}<b>${esc(short(r.symbol))}</b><span class="nm">${esc(r.name)}</span>
            <span class="chip">${r.type === 'EQUITY' ? 'Hisse' : r.type === 'ETF' ? 'ETF' : 'Fon'}</span>
            <span class="chip ${r.market === 'TR' ? 'tr' : 'us'}">${r.market === 'TR' ? 'BIST' : 'ABD'}</span></button>`).join('')
        : '<div class="empty">Sonuç yok. ABD için sembol (KO), BIST için kod (TUPRS) deneyin.</div>';
    } catch (e) {
      if (seq === searchSeq) resultsBox.innerHTML = `<div class="empty">Arama yapılamadı: ${esc(e.message)}</div>`;
    }
  }, 300);
});
resultsBox.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-i]');
  if (!b) return;
  showAddForm(lastResults[Number(b.dataset.i)]);
  resultsBox.hidden = true;
});
document.addEventListener('click', (e) => { if (!e.target.closest('.search')) resultsBox.hidden = true; });
qInput.addEventListener('focus', () => { if (resultsBox.innerHTML && qInput.value.trim().length >= 2) resultsBox.hidden = false; });

// "/" tuşu aramaya götürür (kutudaki / işareti); başka bir kutuya yazılırken ya da pencere açıkken çalışmaz.
document.addEventListener('keydown', (e) => {
  if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || document.querySelector('dialog[open]') || e.target.closest?.('input, textarea, select')) return;
  e.preventDefault(); qInput.focus();
});

function showAddForm(r) {
  const box = document.getElementById('addForm');
  const existing = state.holdings.find((h) => h.symbol === r.symbol);
  box.hidden = false;
  if (existing?.src === 'midas') {
    box.innerHTML = `<div class="who"><b>${esc(short(r.symbol))}</b> <span class="chip">Midas</span><div>Bu ETF Analiz sitesindeki Midas işlemlerinden eşitleniyor; adet ve alış tarihi oradan gelir.</div></div>
      <button class="btn" id="addCancel">Kapat</button>`;
    document.getElementById('addCancel').onclick = () => { box.hidden = true; qInput.value = ''; };
    return;
  }
  box.innerHTML = `<div class="who"><b>${esc(short(r.symbol))}</b> <span class="chip ${r.market === 'TR' ? 'tr' : 'us'}">${r.market === 'TR' ? 'BIST' : 'ABD'}</span><div>${esc(r.name)}</div></div>
    <label>ADET<input id="addQty" inputmode="decimal" placeholder="ör. 2,5" value="${existing ? qtyFmt.format(qtyAt(existing, today())) : ''}"></label>
    ${existing ? `<label>İLK ALIŞ TARİHİ<input id="addDate" type="date" value="${existing.log[0]?.d || today()}" max="${today()}"></label>` : `
    <div class="since"><label for="addDate">NE ZAMANDAN BERİ SAHİPSİNİZ?</label>
      <div class="since-row"><input id="addDate" type="date" max="${today()}"><button type="button" class="btn" id="addToday">Bugün</button></div></div>
    <small class="since-hint" id="addHint">Geçmiş temettüler bu tarihten itibaren sayılır.</small>`}
    <button class="btn primary" id="addOk">${existing ? 'Güncelle' : 'Ekle'}</button>
    <button class="btn" id="addCancel">Vazgeç</button>`;
  const qtyEl = document.getElementById('addQty'), dateEl = document.getElementById('addDate');
  qtyEl.focus();
  const hint = document.getElementById('addHint');
  const dateOk = () => { dateEl.classList.remove('need'); hint?.classList.remove('warn'); if (hint) hint.textContent = 'Geçmiş temettüler bu tarihten itibaren sayılır.'; };
  dateEl.addEventListener('change', dateOk);
  const todayBtn = document.getElementById('addToday');
  if (todayBtn) todayBtn.onclick = () => { dateEl.value = today(); dateOk(); };
  const submit = () => {
    const q = parseNum(qtyEl.value);
    if (!(q >= 0) || !qtyEl.value.trim()) { qtyEl.focus(); return; }
    if (!existing && !dateEl.value) { // yeni kalemde tarih sessizce "bugün" sayılmaz; geçmiş temettüler eksik kalmasın
      dateEl.classList.add('need'); hint.classList.add('warn');
      hint.textContent = 'İlk alış tarihini seçin; yeni aldıysanız "Bugün"e dokunun.';
      dateEl.focus(); return;
    }
    if (dateEl.value && dateEl.value < SINCE_MIN) { dateEl.classList.add('need'); toast('İlk alış tarihinin yılını tam yazın.'); dateEl.focus(); return; }
    const d = dateEl.value && dateEl.value < today() ? dateEl.value : today();
    if (existing) { if (dateEl.value) moveSince(existing, d); setQty(existing, q); } // formda değiştirilen ilk alış tarihi de kaydedilir
    else state.holdings.push({ symbol: r.symbol, name: r.name, market: r.market, type: r.type, log: [{ d, q }] });
    save();
    box.hidden = true; qInput.value = '';
    refresh([r.symbol]); // önce: sembol "yükleniyor" olarak işaretlenir
    render();
  };
  document.getElementById('addOk').onclick = submit;
  qtyEl.onkeydown = (e) => { if (e.key === 'Enter') submit(); };
  document.getElementById('addCancel').onclick = () => { box.hidden = true; };
}

// İlk alış tarihini taşır (elle girilen kalem): ondan önceki kayıtlar silinir, o günkü adet korunur.
function moveSince(h, d) {
  if (!d || d === h.log[0]?.d) return;
  const q0 = d < h.log[0].d ? h.log[0].q : qtyAt(h, d);
  h.log = h.log.filter((x) => x.d > d);
  h.log.unshift({ d, q: q0 });
}

// Adet değişikliği bugünün tarihiyle kaydedilir; böylece geçmiş günler bozulmaz.
function setQty(h, q) {
  const t = today();
  if (qtyAt(h, t) === q) return;
  const i = h.log.findIndex((e) => e.d === t);
  if (i >= 0) h.log[i].q = q; else { h.log.push({ d: t, q }); h.log.sort((a, b) => a.d.localeCompare(b.d)); }
}

const cards = document.getElementById('cards');
// Düzenlenebilir adet: odaklanınca tam değer, değiştirmeden çıkınca yeniden kısa hali.
cards.addEventListener('focusin', (e) => {
  const i = e.target;
  if (i.dataset?.act !== 'qty' || i.readOnly) return;
  i.dataset.short = i.value; i.value = i.dataset.full; i.style.width = '120px'; i.select();
});
// İlk alış tarihi klavyeyle yazılırken tarayıcı her rakamda "change" gönderir (yılın ilk rakamında 0002 yılı): yazılan tarih
// kutudan çıkınca ya da Enter'da kaydedilir. Takvimden seçilen tarih hemen kaydedilir.
const SINCE_MIN = '1970-01-01';
let sinceTyped = null; // klavyeyle değiştirilmekte olan tarih kutusu
function commitSince(input) {
  sinceTyped = null;
  const h = state.holdings.find((x) => x.symbol === input.closest('.card')?.dataset.sym), d = input.value, first = h && heldFrom(h), now = first?.d || h?.log?.[0]?.d;
  if (!h || h.bond || (h.src === 'midas' && !h.posOnly) || d === now) return;
  if (!(d >= SINCE_MIN && d <= today())) {
    input.value = now || today();
    toast('İlk alış tarihi değişmedi: geçerli ve bugünden sonra olmayan bir tarih girin.');
    return;
  }
  if (h.posOnly) { // yalnızca tarih değişir; adet ve maliyet Midas'tan
    const i = h.trades.indexOf(first), next = h.trades[i + 1]?.d, prev = h.trades[i - 1]?.d;
    if (prev && d < prev) { // satılıp yeniden alınan ETF: eski dönemin içine taşınamaz
      input.value = now;
      toast(`İlk alış tarihi değişmedi: bu ETF ${trDate(prev)} tarihinde satılmış, yeniden alış daha önce olamaz.`);
      return;
    }
    first.d = next && d > next ? next : d; // okunmuş ilk alıştan sonraya taşınamaz
    h.log = logFromTrades(h.trades);
  } else moveSince(h, d);
  save();
  if (document.activeElement === input) { input.blur(); render(); } // kutu odaktayken sayfa yeniden çizilmez
  else { renderLater = true; setTimeout(() => { if (renderLater) render(); }); } // odak yeni kutuya geçtikten sonra
  refresh([h.symbol]); // daha eski bir gün seçildiyse o günden fiyatlar gerekir
}
cards.addEventListener('keydown', (e) => {
  if (e.target.dataset?.act !== 'since' || e.key === 'Tab') return;
  if (e.key === 'Enter') { e.preventDefault(); if (sinceTyped === e.target) commitSince(e.target); } else sinceTyped = e.target;
});
cards.addEventListener('focusout', (e) => {
  if (e.target === sinceTyped) commitSince(e.target);
  if (renderLater) setTimeout(() => { if (renderLater) render(); }); // odak çıktıktan sonra (change işlendikten sonra)
  const i = e.target;
  if (i.dataset?.act !== 'qty' || i.readOnly || !i.dataset.short) return;
  if (i.value === i.dataset.full) { i.value = i.dataset.short; i.style.width = `calc(${Math.max(2, i.value.length)}ch + 16px)`; }
});
cards.addEventListener('change', (e) => {
  const card = e.target.closest('.card');
  const h = state.holdings.find((x) => x.symbol === card?.dataset.sym);
  if (!h || h.bond) return;
  if (e.target.dataset.act === 'since') { if (sinceTyped !== e.target) commitSince(e.target); return; }
  if (h.src === 'midas') return;
  if (e.target.dataset.act === 'qty') {
    const q = parseNum(e.target.value);
    if (q >= 0) setQty(h, q);
  }
  save(); render();
});
cards.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.dataset.act === 'qty') e.target.blur(); });
cards.addEventListener('click', (e) => {
  if (e.target.dataset.act !== 'remove') return;
  const sym = e.target.closest('.card').dataset.sym;
  if (!confirm(`${short(sym)} portföyden kaldırılsın mı? Geçmiş kayıtları da silinir.`)) return;
  state.holdings = state.holdings.filter((h) => h.symbol !== sym);
  save(); render();
});

// Telefon takvimi: aya dokununca o ayın ödemeleri altta açılır.
document.getElementById('calm').addEventListener('click', (e) => {
  const m = Number(e.target.closest('[data-m]')?.dataset.m);
  if (!m) return;
  calSel = m;
  render();
  document.querySelector('.hy-detail')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
});

// Takvim ipucu
const tip = document.getElementById('tip');
document.getElementById('cal').addEventListener('mousemove', (e) => {
  const d = e.target.closest('[data-tip]');
  if (!d) { tip.hidden = true; return; }
  tip.innerHTML = d.dataset.tip;
  tip.hidden = false;
  const x = Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8);
  tip.style.left = `${x}px`;
  tip.style.top = `${e.clientY + 14}px`;
});
document.getElementById('cal').addEventListener('mouseleave', () => { tip.hidden = true; });

// ---------- Kalem ayrıntısı ----------
// Kartın başlığına ya da takvimdeki kalem adına dokununca açılır: fiyat, verim, temettü büyümesi, yıllık temettü grafiği ve
// son ödemeler; tahvilde kupon planı. Hisse başı tutarlar brüt ve kalemin kendi para birimindedir.
const detail = document.getElementById('detail');
const FREQ_TR = { weekly: 'Haftalık', monthly: 'Aylık', quarterly: '3 ayda bir', 'semi-annual': '6 ayda bir', annual: 'Yılda bir' };
const pctTr = (v, d = 1) => `${v < 0 ? '−' : ''}%${Math.abs(v).toFixed(d).replace('.', ',')}`;
const perShare = (v, cur) => money(v, cur, v < 1 ? 4 : 2);
const KAP_LIST = 'https://www.kap.org.tr/tr/bist-sirketler';
let kapMap = null; // BIST kodu → KAP şirket sayfası (kap.json; yalnızca bir BIST kalemi açılınca indirilir)

// Takvim yılına göre (ex-tarihi) hisse başı olağan ve tek seferlik temettü toplamları.
function dividendYears(evs) {
  const by = new Map();
  for (const e of evs) {
    if (e.estAmt) continue;
    const y = Number(e.ex.slice(0, 4)), r = by.get(y) || by.set(y, { y, sum: 0, special: 0, n: 0 }).get(y);
    if (e.special) r.special += e.amt; else { r.sum += e.amt; r.n++; }
  }
  return by;
}
// Son tamamlanan yılın temettüsü, k yıl öncesine göre yıllık bileşik yüzde kaç arttı. Verinin ilk yılı eksik olabileceğinden
// karşılaştırmaya girmez. Sık ödeyenlerde yıla düşen ödeme sayısı biraz oynarsa (ex-tarihi yıl sınırında kayınca; aylıkta bir yıl 11,
// ertesi yıl 13 olabilir) ödeme başına bakılır.
function dividendGrowth(years, k) {
  const y = Number(today().slice(0, 4)) - 1, first = Math.min(...years.keys());
  const a = years.get(y), b = years.get(y - k);
  if (!a?.sum || !b?.sum || y - k <= first) return null;
  const perPay = a.n >= 3 && b.n >= 3 && a.n !== b.n && Math.abs(a.n - b.n) <= Math.max(1, Math.min(a.n, b.n) / 5);
  const ratio = perPay ? (a.sum / a.n) / (b.sum / b.n) : a.sum / b.sum;
  return (ratio ** (1 / k) - 1) * 100;
}

function detailBody(h) {
  const t = today(), info = cache.data[h.symbol], cur = curOf(h), q = qtyAt(h, t);
  const cell = (k, v, title = '') => (v ? `<div${title ? ` title="${esc(title)}"` : ''}><dt>${k}</dt><dd>${v}</dd></div>` : '');
  const next = projection(h).find((p) => p.pay > t);
  const nextCell = cell('Sıradaki ödeme', next && `${next.est ? '~' : ''}${trDate(next.pay)}<small>net ${money(next.cash * net(h, next.pay), cur)}</small>`);
  if (h.bond) {
    const b = h.bond, flows = bondFlows(b), rate = taxRate(h), end = bondEnd(b);
    const y12 = projection(h).reduce((s, p) => s + p.cash * net(h, p.pay), 0);
    // Analiz'deki "Yıllık getiri" ile aynı: ödenen tutarı kalan net kuponlara ve anaparaya eşitleyen bileşik yıllık oran.
    const ytm = bondYield(b, flows.map((f) => (f.kind === 'kupon' && !f.actual ? { ...f, amount: f.amount * (1 - rate / 100) } : f)));
    const cd = couponDates(b), perYear = cd.length > 1 ? Math.round(365 / (daysBetween(cd[0], cd.at(-1)) / (cd.length - 1))) : 0;
    const num = (v, d) => new Intl.NumberFormat('tr-TR', { maximumFractionDigits: d }).format(v);
    // Kupon planının altındaki toplamlar: tablodaki tutarların (stopaj sonrası) toplamı, alınan ve beklenen ayrı.
    const KIND = { kupon: 'Kupon', anapara: 'Anapara', satis: 'Satış' };
    const shown = (f) => (f.kind === 'kupon' && !f.actual ? f.amount * (1 - rate / 100) : f.amount); // dekont tutarı zaten net
    const sum = (list) => list.reduce((s, f) => s + shown(f), 0);
    const ahead = flows.filter((f) => f.date > t), got = flows.filter((f) => f.date <= t), aheadK = ahead.filter((f) => f.kind === 'kupon');
    const parts = [aheadK.length && `${aheadK.length} kupon ${money(sum(aheadK), cur)}`,
      ...ahead.filter((f) => f.kind !== 'kupon').map((f) => `${KIND[f.kind].toLocaleLowerCase('tr')} ${money(f.amount, cur)}`)].filter(Boolean).join(' + ');
    return `<dl class="d-grid">
        ${cell('Nominal', qtyFmt.format(b.nominal))}${cell('Ödenen', money(b.paid, cur))}${cell('Alış', trDate(b.buyDate))}${cell('Vade', trDate(b.maturity))}
        ${cell('Yıllık getiri', Number.isFinite(ytm) && pctTr(ytm * 100, 1), 'Alışta ödenen tutarı kalan kuponlara (stopaj sonrası) ve anaparaya eşitleyen yıllık bileşik getiri; Analiz sitesindeki Yıllık getiri ile aynı hesap. Vadeye kadar tutulursa elde edilir.')}
        ${cell('Yıllık faiz (kupon)', b.couponRate > 0 && perYear > 0 && `%${num(b.couponRate * perYear, 3)}`, `Dönem kuponu × yılda ${perYear} ödeme (brüt, basit)`)}
        ${cell('Dönem kuponu', b.couponRate > 0 && `%${new Intl.NumberFormat('tr-TR', { maximumFractionDigits: 3 }).format(b.couponRate)}`, 'Her kupon gününde nominalin yüzdesi olarak ödenen tutar')}
        ${cell('Maliyete göre verim', end > t && y12 > 0 && b.paid > 0 && pctTr((y12 / b.paid) * 100, 2), '12 ayın net kuponu ÷ tahvile ödenen tutar')}${nextCell}${cell('ISIN', esc(b.isin || ''))}
      </dl>
      <h3>Kupon planı</h3>
      <table class="d-table"><thead><tr><th>Tarih</th><th>Ödeme</th><th>Tutar${rate ? ` (%${rate} stopajdan sonra)` : ''}</th><th>Durum</th></tr></thead>
      <tbody>${flows.map((f) => `<tr><td>${trDate(f.date)}</td><td>${KIND[f.kind]}</td>
        <td>${money(shown(f), cur)}</td>
        <td>${f.date <= t ? '<span class="up">Alındı</span>' : '<span class="muted">Beklenen</span>'}</td></tr>`).join('')}</tbody>
      <tfoot>${got.length ? `<tr><td colspan="2">Alınan toplam</td><td class="amt">${money(sum(got), cur)}</td><td></td></tr>` : ''}
        ${ahead.length ? `<tr class="d-sum"><td colspan="2">Beklenen toplam<small>${parts}</small></td><td class="amt">${money(sum(ahead), cur)}</td><td></td></tr>` : ''}</tfoot></table>`;
  }
  if (!info) return '<p class="note">Veriler henüz yüklenmedi; Ayarlar → Verileri yenile.</p>';
  const evs = events(h), known = evs.filter((e) => !e.estAmt), years = dividendYears(evs);
  const price = info.price || info.px?.at(-1)?.[1], year = addYears(t, -1);
  // Son bir yıllık ödeme döngüsü (lastCycle): düz 365 günlük pencere, ex-tarihi birkaç gün kayınca beşinci bir çeyrek
  // ödemesini de yakalayıp verimi şişiriyordu (VIG: %1,58 yerine %1,95). Son ödemesi bir yıldan eski döngü sayılmaz.
  // Döngünün bütünü sayılır: tek tek süzmek, ex-tarihi bu yıl birkaç gün geç kalan çeyreği düşürüyordu (MGV: %1,87 yerine %1,37).
  const cyc = lastCycle(h, known, t), ttm = cyc.at(-1)?.ex > year ? cyc.reduce((s, e) => s + e.amt, 0) : 0;
  const n = lastCycle(h, evs, t).length, extra = info.info || {};
  const freq = FREQ_TR[String(extra.frequency || '').toLowerCase()] || { 1: 'Yılda bir', 2: '6 ayda bir', 4: '3 ayda bir', 12: 'Aylık' }[n] || (n ? `Yılda ${n} kez` : '');
  const payout = isFund(h) ? NaN : parseFloat(extra.payoutRatio), streak = parseInt(extra.growthYears, 10);
  const kap = h.market === 'TR' ? `<h3>KAP</h3>
      <p class="note">Kâr payı kararı, ödeme günü ve kesin tutar KAP'ta "Kar Payı Dağıtım İşlemlerine İlişkin Bildirim" başlığıyla yayınlanır.
        <a id="dKap" href="${KAP_LIST}" target="_blank" rel="noopener">${esc(short(h.symbol))} KAP sayfasını aç ↗</a></p>` : '';
  const stats = `<dl class="d-grid">
      ${cell('Fiyat', price > 0 && money(price, cur))}
      ${cell('Temettü verimi (brüt)', price > 0 && ttm > 0 && pctTr((ttm / price) * 100, 2), 'Son 12 ayın hisse başı olağan temettüsü ÷ güncel fiyat')}
      ${cell('Hisse başı yıllık', annualPerShare(known, t, h) > 0 && perShare(annualPerShare(known, t, h), cur), 'Beklenen yıllık olağan temettü, brüt')}
      ${cell('Ödeme sıklığı', freq)}
      ${cell('Kârdan dağıtım oranı', Number.isFinite(payout) && payout > 0 && `<span${payout > 100 ? ' class="warn"' : ''}>${pctTr(payout, 0)}</span>`, 'Dağıtılan temettünün net kâra oranı; %100\'ün üstü kârdan fazla dağıtıldığını gösterir')}
      ${cell('Kesintisiz artış', streak > 0 && `${streak} yıl`, 'Temettünün üst üste arttığı yıl sayısı')}${q > 0 ? nextCell : ''}
    </dl>`;
  if (!known.length) return `${stats}<p class="note">Bu kalem son 10 yılda temettü dağıtmadı.</p>${kap}`;
  const growth = [1, 3, 5].map((k) => [k, dividendGrowth(years, k)]);
  const lastYear = Number(t.slice(0, 4)) - 1;
  // Her ödeme, bir yıl önceki aynı dönemin ödemesiyle karşılaştırılır (dönemden döneme oynayan ETF'lerde de anlamlı olsun).
  const yoy = (e) => {
    if (e.special) return '<span class="muted">ekstra</span>';
    const target = Date.parse(addYears(e.ex, -1)), dist = (x) => Math.abs(Date.parse(x.ex) - target);
    const prev = known.filter((x) => !x.special && dist(x) <= 45 * DAY).sort((x, y) => dist(x) - dist(y))[0];
    if (!prev) return '<span class="muted">—</span>';
    const ch = (e.amt / prev.amt - 1) * 100;
    return Math.abs(ch) < 0.05 ? '<span class="muted">aynı</span>' : `<span class="${ch > 0 ? 'up' : 'down'}">${ch > 0 ? '+' : ''}${pctTr(ch)}</span>`;
  };
  return `${stats}
    <h3>Temettü büyümesi <small>${lastYear} sonu, yıllık ortalama</small></h3>
    <dl class="d-grid d-3">${growth.map(([k, v]) => `<div><dt>Son ${k} yıl</dt><dd>${v == null ? '<span class="muted" title="Karşılaştırılacak yılda temettü yok">—</span>' : `<span class="${v >= 0 ? 'up' : 'down'}">${v > 0 ? '+' : ''}${pctTr(v)}</span>`}</dd></div>`).join('')}</dl>
    <h3>Yıllara göre hisse başı temettü <small>brüt; ${t.slice(0, 4)} şimdiye kadar açıklanan</small></h3>
    <div class="d-chart"><canvas id="dChart" role="img" aria-label="Yıllara göre hisse başı temettü"></canvas></div>
    <h3>Son ödemeler</h3>
    <table class="d-table"><thead><tr><th>Ex-tarih</th><th>Ödeme</th><th>Hisse başı</th><th>Geçen yıla göre</th></tr></thead>
    <tbody>${[...known].reverse().slice(0, 12).map((e) => `<tr><td>${trDate(e.ex)}</td><td>${e.payKnown ? '' : '~'}${trDate(e.pay)}</td><td>${perShare(e.amt, cur)}</td><td>${yoy(e)}</td></tr>`).join('')}</tbody></table>
    ${kap}`;
}

function openDetail(sym) {
  const h = state.holdings.find((x) => x.symbol === sym);
  if (!h || !detail?.showModal) return;
  const info = cache.data[sym], kind = h.bond ? (h.bond.currency === 'TRY' ? 'Tahvil' : 'Eurobond') : isFund(h) ? (info?.type === 'ETF' || h.type === 'ETF' ? 'ETF' : 'Fon') : 'Hisse';
  detail.innerHTML = `<div class="d-head">${avatar(sym, colorOf(h))}<div class="d-title"><b>${esc(short(sym))}</b>
      <span class="chip ${h.market === 'TR' ? 'tr' : h.market === 'US' ? 'us' : ''}">${h.market === 'TR' ? 'BIST' : h.market === 'US' ? `ABD · ${kind}` : kind}</span>
      <div class="nm">${esc(info?.name || h.name || '')}</div></div>
      <button type="button" class="d-x" data-act="close" aria-label="Kapat">×</button></div>
    <div class="d-body">${detailBody(h)}</div>`;
  if (!detail.open) detail.showModal();
  detail.scrollTop = 0;
  drawDetailChart(h);
  if (h.market === 'TR') linkKap(short(sym));
}
function drawDetailChart(h) {
  charts.dChart?.destroy(); delete charts.dChart;
  if (!document.getElementById('dChart') || typeof Chart === 'undefined') return;
  const t = today(), y = Number(t.slice(0, 4)), years = dividendYears(events(h)), cur = curOf(h), T = theme();
  const first = Math.min(...years.keys()), from = Math.max(first === y - 10 ? y - 9 : first, y - 9); // 10 yıllık verinin ilk yılı eksiktir
  const list = Array.from({ length: y - from + 1 }, (_, i) => years.get(from + i) || { y: from + i, sum: 0, special: 0 });
  const data = [{ label: 'Olağan', data: list.map((r) => r.sum), backgroundColor: list.map((r) => (r.y === y ? `rgba(${T.acc},.45)` : `rgb(${T.acc})`)), borderRadius: 4, stack: 's' }];
  if (list.some((r) => r.special)) data.push({ label: 'Tek seferlik ekstra', data: list.map((r) => r.special), backgroundColor: T.extra, borderRadius: 4, stack: 's' });
  drawChart('dChart', { type: 'bar', bare: data.length === 1, data: { labels: list.map((r) => String(r.y)), datasets: data } }, cur);
}
async function linkKap(code) {
  try {
    kapMap ||= await (await fetch('kap.json')).json();
    const a = document.getElementById('dKap');
    if (a && kapMap[code]) a.href = `https://www.kap.org.tr/tr/sirket-bilgileri/ozet/${kapMap[code]}`;
  } catch { /* KAP şirket listesine giden bağlantı kalır */ }
}
detail?.addEventListener('click', (e) => { if (e.target === detail || e.target.closest('[data-act="close"]')) detail.close(); });
detail?.addEventListener('close', () => { if (detail.open) return; charts.dChart?.destroy(); delete charts.dChart; detail.innerHTML = ''; });
document.addEventListener('click', (e) => { const d = e.target.closest('[data-detail]'); if (d) openDetail(d.dataset.detail); });
document.addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('[data-detail]')) { e.preventDefault(); openDetail(e.target.dataset.detail); }
});

// Vergi bölümü: açık/kapalı durumu yenilemelerde korunur; CSV düğmesi o yılın dökümünü indirir.
const taxbox = document.getElementById('taxbox');
taxbox.addEventListener('toggle', (e) => { if (e.target.matches('.taxd')) taxOpen[e.target.dataset.k] = e.target.open; }, true);
taxbox.addEventListener('click', (e) => {
  const p = e.target.closest('[data-hp]');
  if (p && !p.disabled) { // temettü geçmişinde sayfa değişir; yalnızca bu bölüm yeniden çizilir
    histPage = Number(p.dataset.hp);
    const d = taxbox.querySelector('.taxd[data-k="hist"]');
    if (d) { d.outerHTML = histSection(); taxbox.querySelector('.taxd[data-k="hist"] .tax-h3')?.scrollIntoView({ block: 'nearest' }); }
    return;
  }
  const b = e.target.closest('[data-csv]');
  if (b) downloadTaxCsv(Number(b.dataset.csv), b.dataset.kind);
});

// Ayarlar
document.getElementById('refresh').addEventListener('click', () => refresh(undefined, true));
document.getElementById('export').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `temettu-yedek-${today()}.json` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});
document.getElementById('import').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!Array.isArray(data.holdings)) throw new Error('geçersiz dosya');
    delete data.syncedAt; // yedeğin alındığı günkü eşitleme bilgisi bu cihaz için geçersizdir
    Object.assign(state, data);
    save(); render(); refresh();
    setStatus(`${data.holdings.length} kalem yüklendi.`);
  } catch (err) { setStatus(`Yedek yüklenemedi: ${err.message}`); }
  e.target.value = '';
});

// ---------- Bulut eşitleme (Supabase, Analiz sitesindeki hesapla) ----------
// Hisseler ve adet geçmişi kullanıcının temettu_state satırında tutulur; en son değişen cihaz kazanır.
const SB_URL = 'https://jqmfvinbzgqyitqquzdc.supabase.co';
const SB_KEY = 'sb_publishable_uw979hCwS6xyLRTexQX55A_ZqgWidDs'; // tarayıcı için herkese açık anahtar; veriyi RLS korur
const sb = window.supabase?.createClient(SB_URL, SB_KEY, { auth: { persistSession: true, autoRefreshToken: true } });
let syncUser = null, pulled = false, pulling = false, pushTimer;
const syncBtn = document.getElementById('syncBtn');

function setSync(text, kind = '') {
  syncBtn.innerHTML = (kind === 'in' ? icon('user') : '') + esc(text);
  syncBtn.className = `btn sync ${kind}`;
}

function schedulePush() {
  if (!sb || !syncUser || !pulled) return;
  clearTimeout(pushTimer);
  setSync('Kaydediliyor…');
  pushTimer = setTimeout(sendChanges, 800);
}
// Göndermeden önce buluta bakılır: bu cihaz açık dururken başka bir cihazda değişiklik yapıldıysa sormadan ezilmez.
async function sendChanges() {
  if (!syncUser) return;
  if (pulling) { schedulePush(); return; }
  pulling = true;
  try { await syncState(); } finally { pulling = false; }
}

// Bulut (jsonb) alan sırasını değiştirir: veri alan sırasından bağımsız karşılaştırılır. Yoksa buluttan gelen aynı kayıt "değişmiş"
// sanılır, yeni zaman damgasıyla geri yazılır ve öteki cihazın henüz gönderilmemiş değişikliğini ezerdi.
const stable = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort((a, b) => (a[0] < b[0] ? -1 : 1))) : x));
const sameData = (a, b) => stable(a) === stable(b);

async function push() {
  if (!state.updatedAt) state.updatedAt = Date.now();
  const sent = state.updatedAt;
  const { error } = await sb.from('temettu_state').upsert({
    user_id: syncUser.id,
    state: { holdings: state.holdings, updatedAt: state.updatedAt },
    updated_at: new Date(state.updatedAt).toISOString(),
  });
  if (!error) { state.syncedAt = sent; saveState(); }
  setSync(error ? 'Eşitlenemedi' : '☁ Eşitlendi', error ? 'err' : 'ok');
  if (error) setStatus(`Bulut eşitleme hatası: ${error.message}`);
}

async function pull() {
  if (!sb || !syncUser || pulling) return;
  pulling = true;
  let ok = false;
  try { ok = await syncState(); } finally { pulling = false; }
  if (ok) await pullMidas();
}
// Portföyü bulutla eşitler; buluta ulaşılamazsa false. state.syncedAt: bu cihazla bulutun en son aynı olduğu kaydın zamanı (yalnızca bu cihazda tutulur).
async function syncState() {
  const { data, error } = await sb.from('temettu_state').select('state').maybeSingle();
  if (error) { setSync('Eşitlenemedi', 'err'); setStatus(`Bulut eşitleme hatası: ${error.message}`); return false; }
  const remote = data?.state;
  const firstTime = !pulled;
  pulled = true;
  const localT = state.updatedAt || 0, remoteT = remote?.updatedAt || 0, base = state.syncedAt ?? loadedAt;
  const localNew = localT !== base, remoteNew = remoteT !== base; // son eşitlemeden sonra burada / bulutta değişiklik var mı
  const compare = remote && state.holdings.length > 0;
  const differs = compare && !sameData(remote.holdings || [], state.holdings);
  // Bu cihazda hiç kalem yoksa (yeni tarayıcı, temizlenmiş veri) buluttaki dolu portföy her zaman alınır; boş cihaz,
  // daha yeni zaman damgası taşısa bile buluttakinin üzerine yazmaz.
  // Yalnızca bu cihaz değiştiyse zaman damgası geride görünse de (cihazların saati farklı olabilir) buradaki geçerlidir.
  let useRemote = remote && ((remoteT > localT && (remoteNew || !localNew)) || (!state.holdings.length && remote.holdings?.length > 0));
  let ask = '';
  // Bu cihaz daha önce hiç eşitlenmediyse ve iki tarafta da farklı veri varsa kullanıcıya sor.
  if (firstTime && differs && !state.syncedOnce) {
    ask = `Buluttaki portföy (${remote.holdings?.length || 0} kalem) ile bu cihazdaki (${state.holdings.length} kalem) farklı.\n\nTamam: buluttakini kullan\nİptal: bu cihazdakini buluta yükle`;
  } else if (differs && localNew && remoteNew) {
    // Son eşitlemeden sonra hem burada hem başka bir cihazda değişiklik yapıldıysa hangisi yeni olursa olsun sormadan ezilmez.
    ask = 'Son eşitlemeden sonra hem bu cihazda hem başka bir cihazda değişiklik yapıldı.\n\nTamam: diğer cihazdakini kullan (buradaki son değişiklik geri alınır)\nİptal: bu cihazdakini buluta yükle (diğer cihazdaki değişiklik geri alınır)';
  }
  if (ask) {
    useRemote = confirm(ask);
    if (!useRemote) state.updatedAt = Math.max(Date.now(), remoteT + 1); // öteki cihazın saati ilerideyse de buradaki yazılır
    state.syncedAt = remoteT; // buluttaki görüldü: aynı değişiklik için yeniden sorulmaz
  }
  if (remote && !useRemote && localNew && !(state.updatedAt > remoteT)) state.updatedAt = remoteT + 1;
  state.syncedOnce = true;
  if (useRemote) {
    state.holdings = remote.holdings || [];
    state.updatedAt = state.syncedAt = remoteT;
    saveState();
    setSync('☁ Eşitlendi', 'ok');
    render();
    refresh();
  } else if (compare && !differs && remoteT) { // veri aynı, yalnızca zaman damgası farklı olabilir: yeniden yazılmaz
    state.updatedAt = state.syncedAt = remoteT;
    saveState();
    setSync('☁ Eşitlendi', 'ok');
  } else if (!remote || localT > remoteT || state.updatedAt > remoteT) {
    saveState();
    await push();
  } else {
    state.syncedAt = remoteT;
    saveState();
    setSync('☁ Eşitlendi', 'ok');
  }
  return true;
}

// ---------- Midas ETF'leri (Analiz sitesi) ----------
// Analiz sitesi Midas alış/satışlarının sade kopyasını aynı hesapta portfolio_state.midasTxCloud'a yazar.
// Buradaki ETF'ler bu işlemlerden kurulur: adet geçmişi ve gerçek alış fiyatı (komisyon dahil). Hisseler elle kalır.
const midasSym = (code) => String(code || '').trim().toUpperCase().replace(/\./g, '-'); // BRK.B → BRK-B (Yahoo)
const txSecs = (r) => { const m = String(r.time || '').match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/); return m ? m[1] * 3600 + m[2] * 60 + Number(m[3] || 0) : 0; };
const r6 = (x) => Math.round(x * 1e6) / 1e6;
let midasBusy = false;

async function pullMidas() {
  if (midasBusy || !sb || !syncUser) return;
  midasBusy = true;
  try {
    const { data, error } = await sb.from('portfolio_state')
      .select('tx:state_json->midasTxCloud, pos:state_json->midasSnapshotCloud->positions, at:state_json->midasSnapshotCloud->stockCapturedAt, bonds:state_json->bonds').maybeSingle();
    if (error || !data) return;
    const txs = Array.isArray(data.tx) ? data.tx : [], posRows = Array.isArray(data.pos) ? data.pos : [];
    // Tahvillerin tek kaynağı Analiz'dir: listede olmayan (Analiz'de son tahvil de silinince alan hiç kalmaz) buradan da kalkar.
    let changed = applyBonds(Array.isArray(data.bonds) ? data.bonds : []);
    if (!txs.length && !posRows.length) { if (changed) { save(); render(); } return; }
    const bySym = new Map();
    for (const r of txs) {
      if (r?.currency === 'TRY' || !(r?.units > 0) || !(r.price > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(r.date || '')) continue;
      const sym = midasSym(r.code);
      if (sym) (bySym.get(sym) || bySym.set(sym, []).get(sym)).push(r);
    }
    // ETF olup olmadığı Yahoo'dan öğrenilir; ETF olmayanların yalnızca türü saklanır (fiyat geçmişi yer kaplamasın).
    cache.kind ||= {};
    const kind = (s) => cache.data[s]?.type ? { type: cache.data[s].type, currency: cache.data[s].currency } : cache.kind[s];
    // İşlemi okunmamış ama Midas'ta duran dolar kalemleri de (pozisyon tablosundan) bakılır.
    const posBy = new Map(posRows.filter((p) => p?.currency === 'USD' && p.units > 0).map((p) => [midasSym(p.code), p]));
    // Sunucudan yanıt gelmeyen sembol (Yahoo o an hata verdi) "YOK" diye kalıcı işaretlenmez: bir gün sonra yeniden sorulur.
    // Yoksa ilk sorguda geçici bir hataya denk gelen yeni ETF o cihazda hiç görünmezdi.
    const retry = (k) => k?.type === 'YOK' && !(Date.now() - (k.at || 0) < DAY); // eski sürümün işaretledikleri bir kez daha sorulur
    const unknown = [...new Set([...bySym.keys(), ...posBy.keys()])].filter((s) => s && (!kind(s) || retry(kind(s))));
    // Kapanışlar her sembolün ilk Midas işleminden (yalnızca pozisyonu okunmuşsa pozisyon gününden) itibaren istenir.
    const capDay = /^\d{4}-\d{2}-\d{2}/.test(data.at || '') ? new Date(data.at).toLocaleDateString('en-CA') : today();
    const at = new Date(String(data.at || '').length > 10 ? data.at : NaN); // tablonun okunduğu saat: aynı gün daha sonra yapılan işlem tabloda görünmez
    const snap = { day: capDay, secs: at > 0 ? at.getHours() * 3600 + at.getMinutes() * 60 + at.getSeconds() : null, empty: !posRows.length };
    const firstOf = (s) => (bySym.get(s) || []).map((r) => r.date).sort()[0] || state.holdings.find((h) => h.symbol === s)?.log?.[0]?.d || capDay;
    for (let i = 0; i < unknown.length; i += 20) {
      const part = unknown.slice(i, i + 20);
      const from = part.map(firstOf).sort()[0];
      const j = await api({ symbols: part.join(','), from, fxFrom: [fxNeed(), from].sort()[0], ...apiBucket() });
      const now = Date.now();
      for (const s of part) {
        const d = j.data[s];
        if (d?.type === 'ETF') cache.data[s] = { ...d, fetchedAt: now, pxFrom: j.from || '0000' };
        else cache.kind[s] = d ? { type: d.type || 'YOK', currency: d.currency || '' } : { type: 'YOK', currency: '', at: now };
      }
      applyFx(j);
    }
    if (unknown.length) saveCache();
    // İşlemi de pozisyonu da artık Analiz'de olmayan Midas ETF'i de (satılmıştır) işlenir; okunmuş emirleri kayıttan alınır.
    for (const sym of new Set([...bySym.keys(), ...posBy.keys(), ...state.holdings.filter((x) => x.src === 'midas').map((x) => x.symbol)])) {
      const k = kind(sym), known = bySym.has(sym) || posBy.has(sym);
      if (known && (k?.type !== 'ETF' || k.currency !== 'USD')) continue;
      const i = state.holdings.findIndex((x) => x.symbol === sym);
      const old = state.holdings[i];
      const rows = known ? bySym.get(sym) : (old.trades || []).filter((tr, n, a) => tr.k == null && (old.obs || !((!n && old.posOnly) || (n === a.length - 1 && tr.q < 0))))
        .map((tr) => ({ date: tr.d, type: tr.q < 0 ? 'SAT' : 'AL', units: Math.abs(tr.q), price: tr.p, fee: tr.f }));
      const h = midasRecord(sym, cache.data[sym] || {}, rows, posBy.get(sym), snap, old);
      if (!h) continue;
      if (i < 0) state.holdings.push(h);
      else if (!sameData(old, h)) state.holdings[i] = h;
      else continue;
      changed = true;
    }
    if (changed) { save(); render(); refresh(); }
  } catch (e) {
    console.warn('Midas işlemleri alınamadı', e);
  } finally {
    midasBusy = false;
  }
}

// Adet karşılaştırmalarında yuvarlama payı (tablo adedi 4 haneye yuvarlanmış olabilir)
const EPS = 1e-4;
const sumQ = (list) => list.reduce((n, tr) => n + tr.q, 0);
// Elde duran dönemin ilk işlemi (hepsi satıldıysa son dönemin): satılıp yeniden alınan ETF'de ilk alış günü budur.
function heldFrom(h) {
  let q = 0, first = null;
  for (const tr of h.trades || []) { if (q <= EPS) first = tr; q = Math.max(0, q + tr.q); }
  return first;
}
// Adedin işlemler boyunca indiği en düşük nokta.
function lowestQ(q, list) {
  let low = q;
  for (const tr of list) { q += tr.q; low = Math.min(low, q); }
  return low;
}
// Midas gibi ortalama maliyet: satış, toplam maliyetin satılan adet oranındaki kısmını düşer (satış fiyatı maliyeti değiştirmez).
function poolCost(list, fee = true) {
  let q = 0, cost = 0;
  for (const tr of list) {
    if (tr.q > 0) cost += tr.q * tr.p + (fee ? tr.f || 0 : 0); else cost *= q > 0 ? Math.max(0, 1 + tr.q / q) : 0;
    q = Math.max(0, q + tr.q);
  }
  return { q, cost, avg: q > 0 ? cost / q : 0 };
}

// Midas ETF'sinin alış ve satışları iki kaynaktan bulunur: okunan emirler (rows; eksik olabilir) ve pozisyon tablosu okumaları
// (obs: { d gün, s saat, q adet, a ortalama maliyet, c o günkü kapanış }; tabloda yoksa q = 0). İki okuma arasında emirlerin
// açıklamadığı fark, okunmamış alış ya da satıştır ve o aralığa yazılır: daha önceki adetler, tarihler ve maliyet değişmez.
// Her eşitlemede baştan hesaplanır; sonradan okunan emir farkı kendiliğinden kapatır. Bizim eklediklerimiz k (okuma sırası) taşır.
function midasTrades(rows, obs, old, px) {
  const out = [];
  let rest = rows.map((r) => ({ d: r.date, q: r.type === 'SAT' ? -r.units : r.units, p: r.price, f: Number(r.fee) || 0, s: r.time ? txSecs(r) : null }));
  let q = 0, over = 0; // over: ilk tabloda emirlerin Midas'taki adedi aşan kısmı (uyarı gösterilir)
  // Kullanıcının seçtiği ilk alış günü ve bilinen fiyat önceki kayıttan korunur (eski sürümün açılış kaydında k yoktur).
  const mine = (k, first) => (old?.trades || []).find((tr, i) => tr.q > 0 && (tr.k === k || (first && !i && old.posOnly && tr.k == null)));
  // k. okumaya kadarki işlemler. Hangi yanda olduğu bilinmeyenlerde (aynı gün, saati yok; ya da önceki sürümden kalan, günü tam
  // bilinmeyen okuma) bu okumayla ya da bir sonrakiyle birebir uyan seçilir; hiçbiri uymuyorsa önce yapılmış sayılır.
  const until = (k) => {
    const o = obs[k], n = obs[k + 1], old0 = o.q > 0 && o.a == null;
    const upTo = (x, loose) => rest.filter((tr) => tr.d < x.d || (tr.d === x.d && (x.s == null || (tr.s == null ? loose : tr.s <= x.s))));
    const all = upTo(o, true), sure = upTo(o, false), off = (list) => Math.abs(o.q - (q - over) - sumQ(list));
    if (off(all) <= EPS || (sure.length === all.length && !old0)) return all;
    if (off(sure) <= Math.max(EPS, q / 1000)) return sure;
    if (!n) return all;
    const next = upTo(n, true), tries = old0 ? next.slice(all.length).map((_, i) => next.slice(0, all.length + i + 1)) : [sure];
    return [all, ...tries].find((list) => Math.abs(n.q - o.q - sumQ(next.filter((tr) => !list.includes(tr)))) <= EPS) || all;
  };
  // Adedi list'teki açılış kaydının fiyatı, toplam maliyet tablodakine eşit olacak şekilde.
  const lotPrice = (list, lot, o) => {
    const at = (p) => poolCost([...out, ...list.map((tr) => (tr === lot ? { ...tr, p } : tr))]).cost, none = at(0), one = at(1);
    return one - none > lot.q * 0.05 ? (o.q * o.a - none) / (one - none) : null; // hemen hepsi satılmışsa maliyetinden iz kalmamıştır
  };
  // Tablo o gün eksik mi okunmuştu? Sonraki okuma (ya da satış) pozisyonun hiç satılmadığını gösteriyorsa bu okuma sayılmaz.
  const misread = (k, had) => { // had: okunan emirlere göre o gün eldeki adet
    const o = obs[k], tol = Math.max(EPS, had / 1000), j = obs.findIndex((x, i) => i > k && (x.q || o.q)), n = obs[j];
    if (o.q && q <= EPS) return false;
    // Sonradan okunan satış, bu okuma hiç olmasaydı eldeki adedin tamamına eşitse pozisyon o gün hâlâ duruyordu.
    for (let i = k + 1; !o.q && i < (n ? j : obs.length); i++) {
      const list = until(i);
      if (list.at(-1)?.q < 0 && Math.abs(q + sumQ(list)) <= tol) return true;
    }
    if (!n) { // yeniden alış okunmadan (küçük alışlar sayılmaz) satış okunduysa satılan, eldeki pozisyondur
      const seen = until(k), then = rest.filter((tr) => !seen.includes(tr)), i = then.findIndex((tr) => tr.q < 0);
      return !o.q && i >= 0 && sumQ(then.slice(0, i)) <= had * 0.05 && lowestQ(0, then) < -EPS && lowestQ(had, then) >= -tol;
    }
    const list = until(j), gap = n.q - (q - over) - sumQ(list);
    if (!n.q || lowestQ(q, list) < -tol) return false;
    if (Math.abs(gap) <= tol) return !n.a || [true, false].some((fee) => Math.abs(n.a / poolCost([...out, ...list], fee).avg - 1) <= 0.005);
    if (o.q || !(gap > 0 && gap <= had * 0.05 && n.a > 0)) return false; // arada okunmamış küçük bir alış (ör. temettüyle)
    const lot = { d: n.d, q: gap, p: 0, f: 0 }, p = lotPrice([...list, lot], lot, n);
    return p >= Math.min(o.c, n.c) * 0.97 && p <= Math.max(o.c, n.c) * 1.03;
  };
  let first = true; // sayılan ilk okuma: öncesindeki okunmamış alışlar ilk alış gününe yazılır
  for (let k = 0; k <= obs.length; k++) {
    const o = obs[k], seen = o ? until(k) : rest, had = q + sumQ(seen), diff = o ? o.q - (had - over) : 0;
    if (o && had > EPS && Math.abs(diff) > Math.max(EPS, had / 1000) && misread(k, had)) continue;
    const list = [...seen], low = lowestQ(q, seen), miss = low < -EPS ? -low : 0; // satışlar eldekini aşıyor
    const open = r6(o?.q ? Math.max(miss, diff) : miss), prev = mine(k, first), last = out.at(-1)?.d || '';
    if (open > EPS) { // okunmamış alış
      const hole = miss ? seen.find((tr, i) => lowestQ(q, seen.slice(0, i + 1)) < -EPS).d : null;
      const lot = { d: '', q: open, p: 0, f: 0, k };
      if (first) { // ilk alış günü (kullanıcı daha eskisini seçmişse o)
        const since = prev?.d || (old && !old.trades ? old.log?.[0]?.d : null), day = seen[0]?.d;
        lot.d = since && !(since >= day) ? since : day || o.d;
      } else if (hole) lot.d = q <= EPS && prev?.d < hole ? prev.d : hole;
      else { // yeniden alışta kullanıcının seçtiği gün geçerlidir; satıştan önceye düşemez
        lot.d = (had <= EPS && prev?.d) || o.d;
        if (q > EPS && lot.d < seen.at(-1)?.d) lot.d = seen.at(-1).d;
      }
      if (lot.d < last) lot.d = last;
      const i = list.findIndex((tr) => (hole || first ? tr.d >= lot.d : tr.d > lot.d));
      list.splice(i < 0 ? list.length : i, 0, lot);
      let p = o?.a && diff >= miss - EPS && over <= EPS ? lotPrice(list, lot, o) : null;
      if (!first && p != null && p < o.a * 0.1 && q > EPS && open > had * 0.4 && !seen.some((tr) => tr.q < 0)) {
        // Adet arttı ama toplam maliyet artmadı: alış değil, bölünme. Elde duran dönemin adet ve fiyatları yeni adede çevrilir
        // (Yahoo da eski temettüleri böyle düzeltir); x çevirme oranıdır.
        list.splice(list.indexOf(lot), 1);
        const x = o.q / had, from = out.indexOf(heldFrom({ trades: out })), turn = (tr) => ({ ...tr, q: tr.q * x, p: tr.p / x, x: (tr.x || 1) * x });
        out.splice(from, out.length, ...out.slice(from).map(turn));
        list.splice(0, list.length, ...list.map(turn));
      } else {
        if (!first && !(p > o?.a / 2 && p < o?.a * 2)) p = o?.c || null; // aradaki başka okunmamış işlemler fiyatı bozmuş: o günkü kapanış
        lot.p = p > 0 ? p : (p != null && first ? o.a : 0) || prev?.p * (prev?.x || 1) || lastAt(px, lot.d) || seen.find((tr) => tr.q < 0)?.p || o?.a || o?.c;
      }
    }
    const inOut = sumQ(out), have = inOut + sumQ(list), extra = o ? have - over - o.q : 0;
    if (o && !o.q && have > EPS) { // tabloda yok: satılmış (yuvarlama artığı son satışla birlikte)
      list.push({ d: have <= Math.abs(list.at(-1)?.q || 0) / 1000 ? list.at(-1).d : o.d, q: -have, p: o.c, f: 0, k });
    } else if (o?.q && extra > EPS) {
      const from = list.findIndex((tr, i) => inOut + sumQ(list.slice(0, i)) > EPS && Math.abs(sumQ(list.slice(i)) - o.q) <= o.q / 1000 && lowestQ(0, list.slice(i)) >= -EPS
        && [true, false].some((fee) => Math.abs(o.a / poolCost(list.slice(i), fee).avg - 1) <= 0.01));
      const pools = [poolCost([...out, ...list]), poolCost([...out, ...list], false), poolCost([...out, { q: -extra }, ...list])];
      const c0 = obs[k - 1]?.c || o.c;
      if (from >= 0) { // son alışlar tablonun tamamı: öncesi satılmış
        list.splice(from, 0, { d: list[from].d, q: -(inOut + sumQ(list.slice(0, from))), p: o.c, f: 0, k });
        over = 0;
      } else if (first) over = extra;
      else if (pools.every((x) => Math.abs(o.a / x.avg - 1) > 0.02) && o.a >= Math.min(c0, o.c) * 0.95 && o.a <= Math.max(c0, o.c) * 1.05) {
        // Ortalama maliyet kısmi satışla açıklanamıyor, o günlerin fiyatına uyuyor: hepsi satılıp yeniden alınmış.
        list.push({ d: o.d, q: -have, p: o.c, f: 0, k }, { d: prev?.d > o.d ? prev.d : o.d, q: o.q, p: o.a, f: 0, k });
        over = 0;
      } else list.push({ d: o.d, q: -extra, p: o.c, f: 0, k }); // bir kısmı satılmış
    }
    if (o && !o.q) over = 0;
    first = false;
    out.push(...list);
    q = Math.max(0, sumQ(out));
    if (q <= EPS) q = 0;
    rest = rest.filter((tr) => !seen.includes(tr));
  }
  const trades = out.map(({ s, x, ...tr }) => (x && tr.k != null ? { ...tr, x } : tr)).sort((a, b) => a.d.localeCompare(b.d));
  return { trades, units: over > EPS ? r6(q - over) : null };
}

// Önceki sürümün kaydından (obs yok) bilinenler: tamamen satılmış ETF'nin adedi ve satıldığı gün. Elde duran ETF'de ilk okuma
// bugünkü tablodur; tablo okunamadıysa kayıttaki adet geçerlidir.
function oldTables(old, rows, listed) {
  const trades = old?.trades || [], end = trades.at(-1), sold = sumQ(trades) <= EPS;
  if (!end || (!sold && (listed || !old.posOnly))) return [];
  const same = (r, tr) => r.date === tr.d && (r.type === 'SAT' ? -r.units : r.units) === tr.q && r.price === tr.p;
  const read = rows.some((r) => same(r, end)), known = rows.every((r) => (sold && r.date > end.d) || trades.some((tr) => same(r, tr))); // o güne dair yeni emir okunmamış
  const body = sold ? trades.slice(0, -1) : trades, out = [];
  if (body.length && known && !(sold && read)) out.push({ d: body.at(-1).d, q: r6(sumQ(body)), c: body.at(-1).p });
  if (sold) out.push({ d: end.d, q: 0, c: end.p });
  return out;
}

// Midas ETF'sinin kaydı. p: tablodaki satır (yoksa boş); snap: tablonun okunduğu gün (day), saat (secs; bilinmiyorsa null) ve
// tablonun bütünüyle boş olup olmadığı (empty: okunamamış olabilir, satılmış sayılmaz). Tablo okuması yalnızca bir şeyi
// değiştiriyorsa saklanır; satılan pozisyon o günün kapanışıyla satılmış sayılır, fiyatı bilinmiyorsa beklenir.
function midasRecord(sym, info, rows, p, snap, old) {
  rows = [...(rows || [])].sort((a, b) => a.date.localeCompare(b.date) || txSecs(a) - txSecs(b) || (a.type === 'SAT') - (b.type === 'SAT'));
  const units = r6(Number(p?.units)), avg = Number(p?.avgCost), listed = units > 0 && avg > 0;
  const c = lastAt(info.px, snap.day) || info.price, at = { d: snap.day, ...(snap.secs != null ? { s: snap.secs } : {}) };
  const now = listed ? { ...at, q: units, a: avg, c: c || avg } : !p && !snap.empty && c > 0 ? { ...at, q: 0, c } : null;
  let obs = old?.obs || oldTables(old, rows, listed);
  let r = midasTrades(rows, obs, old, info.px);
  const last = obs.at(-1);
  if (now && !(last && (now.d < last.d || (now.d === last.d && now.s < last.s) || sameData(now, { ...last, c: now.c })))) { // yeni bir okuma
    const next = midasTrades(rows, [...obs, now], old, info.px);
    const plain = (x) => x.trades.map(({ k, ...tr }) => tr);
    if (!last || !sameData(plain(next), plain(r))) { obs = [...obs, now]; r = next; }
  }
  if (!r.trades.length) return null;
  return { symbol: sym, name: info.name || old?.name || sym, market: 'US', type: 'ETF', src: 'midas',
    ...(heldFrom(r).k != null ? { posOnly: true } : {}), // ilk alış tarihi kartta değiştirilebilir
    ...(r.units != null ? { midasUnits: r.units } : {}), // işlemler Midas'takinden fazla: uyarı
    log: logFromTrades(r.trades), trades: r.trades, obs };
}

// ---------- Tahvil / eurobond (Analiz sitesi) ----------
// Analiz'e banka dekontu yapıştırılarak eklenen tahviller hesapta portfolio_state.bonds'ta durur. Burada her biri bir kalemdir:
// kuponlar temettü gibi takvime ve gelire girer; değer Analiz'deki gibi hesaplanır: alışta ödenen tutarla kalan ödemeler
// (kuponlar + vadede anapara) arasındaki getiri oranı bulunur, her gün kalan ödemeler bu oranla bugüne indirilir.
// Vadede (ya da satışta) geri gelen anapara gelir sayılmaz; yatırılan paradan düşülür.
const ISO_D = /^\d{4}-\d{2}-\d{2}$/;
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);
function addMonthsIso(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, last));
  return target.toISOString().slice(0, 10);
}
// Kupon günleri: TL devlet tahvilinde ihraçtan itibaren eşit dönemler (dekontta ihraç günü yoksa vadeden geriye 182'şer gün:
// Hazine'nin dönemi budur, 6 takvim ayı birkaç gün kaydırır), dövizde vadeden geriye 6'şar ay.
function couponDates(b) {
  if (!(b.couponRate > 0) || !ISO_D.test(b.maturity || '')) return [];
  if (b.currency === 'TRY' && ISO_D.test(b.issueDate || '')) {
    const total = daysBetween(b.issueDate, b.maturity);
    const count = b.couponCount > 0 ? b.couponCount : Math.max(1, Math.round(total / 182));
    return Array.from({ length: count }, (_, k) => (k === count - 1 ? b.maturity : addDays(b.issueDate, Math.round(total * (k + 1) / count))));
  }
  const out = [], floor = b.issueDate || addMonthsIso(b.buyDate || b.maturity, -6);
  for (let k = 0; k < 400; k++) { const d = b.currency === 'TRY' ? addDays(b.maturity, -182 * k) : addMonthsIso(b.maturity, -6 * k); if (d <= floor) break; out.unshift(d); }
  return out;
}
const bondEnd = (b) => (b.sale?.date && b.sale.date < b.maturity ? b.sale.date : b.maturity);
// Alıştan sonraki ödemeler (tahvilin para biriminde). Kupon dekontu varsa onun günü ve tutarı kullanılır.
function bondFlows(b) {
  const coupon = b.nominal * (b.couponRate || 0) / 100, got = Array.isArray(b.coupons) ? b.coupons : [];
  const flows = [];
  for (const d of couponDates(b)) {
    if (d <= b.buyDate) continue;
    const actual = got.find((c) => Math.abs(daysBetween(c.date, d)) <= 7);
    flows.push({ date: actual?.date || d, amount: actual?.amount ?? coupon, kind: 'kupon', actual: !!actual });
  }
  flows.push({ date: b.maturity, amount: b.nominal, kind: 'anapara' });
  if (b.sale?.date && b.sale.amount > 0 && b.sale.date < b.maturity) {
    return [...flows.filter((f) => f.date < b.sale.date), { date: b.sale.date, amount: b.sale.amount, kind: 'satis' }].sort((x, y) => x.date.localeCompare(y.date));
  }
  return flows.sort((x, y) => x.date.localeCompare(y.date));
}
function bondYield(b, flows) {
  flows = flows.filter((f) => f.date > b.buyDate);
  if (!flows.length || !(b.paid > 0)) return null;
  const pv = (r) => flows.reduce((s, f) => s + f.amount / (1 + r) ** (daysBetween(b.buyDate, f.date) / 365), 0);
  let lo = -0.95, hi = 20;
  if (pv(lo) < b.paid || pv(hi) > b.paid) return null;
  for (let i = 0; i < 200; i++) { const mid = (lo + hi) / 2; if (pv(mid) > b.paid) lo = mid; else hi = mid; }
  return (lo + hi) / 2;
}
// Kupon günleri ve günlük değer, Yahoo verisiyle aynı biçimde (nominal 1 birim başına) önbelleğe yazılır; böylece
// takvim, gelir, getiri ve portföy grafikleri tahvili diğer kalemler gibi işler. Her gün ve tahvil değişince yeniden hesaplanır.
function syncBondData() {
  const t = today();
  for (const h of state.holdings) {
    if (!h.bond) continue;
    const b = h.bond, sig = `v3|${t}|${JSON.stringify(b)}`;
    if (cache.data[h.symbol]?.sig === sig) continue;
    const n = b.nominal, flows = bondFlows(b), rate = bondYield(b, flows), end = bondEnd(b);
    const valueAt = (d) => (d >= end ? 0 : Number.isFinite(rate)
      ? flows.filter((f) => f.date > d).reduce((s, f) => s + f.amount / (1 + rate) ** (daysBetween(d, f.date) / 365), 0) : b.paid);
    const px = [];
    for (let d = b.buyDate; d <= t && d < end; d = addDays(d, 1)) px.push([d, valueAt(d) / n]);
    cache.data[h.symbol] = {
      symbol: h.symbol, name: h.name, currency: b.currency, type: 'BOND', market: 'BOND', lag: 0, sig, fetchedAt: Date.now(),
      price: end <= t ? null : valueAt(t) / n, px,
      // Hak günü vadeyi geçmez: vade hafta sonuna gelince son kupon Pazartesi yatar, o gün tahvil artık elde görünmez.
      divs: flows.filter((f) => f.kind === 'kupon').map((f) => ({ ex: f.date > b.maturity ? b.maturity : f.date, pay: f.date, amt: f.amount / n, actual: f.actual })),
    };
  }
}
// Önümüzdeki 12 ayın kuponları (tahvil elde olduğu sürece). Dekontu gelmemiş kupon tahminidir.
// Kuponun günü ve tutarı baştan bellidir: tahmini sayılmaz (takvimde dolu kutu, ~ işareti yok).
function bondProjection(h) {
  const t = today(), q = qtyAt(h, t);
  if (!(q > 0)) return [];
  return events(h).filter((e) => e.pay > t && e.pay <= addYears(t, 1))
    .map((e) => ({ pay: e.pay, ex: null, amt: e.amt, q, cash: q * e.amt, specialCash: 0, est: false, special: false }));
}
function bondHolding(b, taken) {
  const yy = b.maturity.slice(2, 4), pre = b.currency === 'TRY' ? 'TRT' : 'EB';
  let label = pre + yy;
  if (taken.has(label)) label = `${pre}${yy}${b.maturity.slice(5, 7)}`;
  for (let k = 2; taken.has(label); k++) label = `${pre}${yy}${b.maturity.slice(5, 7)}-${k}`;
  taken.add(label);
  const n = b.nominal, end = bondEnd(b), back = b.sale?.date && b.sale.amount > 0 && b.sale.date < b.maturity ? b.sale.amount : n;
  const keep = ['id', 'kind', 'isin', 'name', 'currency', 'nominal', 'paid', 'buyDate', 'maturity', 'issueDate', 'couponRate', 'couponCount', 'coupons', 'sale'];
  return {
    symbol: `BOND:${b.id}`, name: b.name || b.isin, market: 'BOND', type: 'BOND', src: 'analiz', label,
    bond: Object.fromEntries(keep.filter((k) => b[k] != null).map((k) => [k, b[k]])),
    log: [{ d: b.buyDate, q: n }, { d: end, q: 0 }],
    trades: [{ d: b.buyDate, q: n, p: b.paid / n, f: 0 }, { d: end, q: -n, p: back / n, f: 0 }], // vadede/satışta anapara geri döner
  };
}
// Hesaptaki tahvil listesiyle aynı tutulur (eklenen eklenir, değişen güncellenir, silinen kaldırılır). Değişiklik varsa true.
function applyBonds(list) {
  const taken = new Set();
  const want = list.filter((b) => b?.id && b.nominal > 0 && b.paid > 0 && ISO_D.test(b.buyDate || '') && ISO_D.test(b.maturity || '') && ['USD', 'TRY'].includes(b.currency))
    .sort((x, y) => x.maturity.localeCompare(y.maturity) || x.buyDate.localeCompare(y.buyDate)).map((b) => bondHolding(b, taken));
  const ids = new Set(want.map((h) => h.symbol));
  let changed = false;
  const kept = state.holdings.filter((h) => !h.bond || ids.has(h.symbol));
  if (kept.length !== state.holdings.length) { state.holdings = kept; changed = true; }
  for (const h of want) {
    const i = state.holdings.findIndex((x) => x.symbol === h.symbol);
    if (i < 0) state.holdings.push(h);
    else if (!sameData(state.holdings[i], h)) state.holdings[i] = h;
    else continue;
    changed = true;
  }
  return changed;
}

// Adet geçmişi alış/satışlardan kurulur (aynı gündeki işlemler tek kayıt).
function logFromTrades(trades) {
  const log = [];
  let q = 0;
  for (const tr of trades) {
    q = Math.max(0, q + tr.q);
    const n = q <= EPS ? 0 : r6(q);
    if (log.at(-1)?.d === tr.d) log.at(-1).q = n; else log.push({ d: tr.d, q: n });
  }
  return log;
}

function showLogin() {
  const box = document.getElementById('loginForm');
  box.hidden = false;
  box.innerHTML = `<div class="who"><b>Giriş yap</b><div>Analiz sitesindeki hesabınla gir; portföyün telefon ve bilgisayar arasında otomatik eşitlenir.</div></div>
    <label>E-POSTA<input id="lgEmail" type="email" autocomplete="username"></label>
    <label>ŞİFRE<input id="lgPass" type="password" autocomplete="current-password"></label>
    <button class="btn primary" id="lgOk">Giriş</button>
    <button class="btn" id="lgCancel">Vazgeç</button>
    <div class="err" id="lgErr" style="flex-basis:100%"></div>`;
  const go = async () => {
    const email = document.getElementById('lgEmail').value.trim();
    const password = document.getElementById('lgPass').value;
    if (!email || !password) return;
    document.getElementById('lgErr').textContent = 'Giriş yapılıyor…';
    const { error } = await sb.auth.signInWithPassword({ email, password });
    if (error) { document.getElementById('lgErr').textContent = `Giriş yapılamadı: ${error.message}`; return; }
    box.hidden = true;
  };
  document.getElementById('lgOk').onclick = go;
  document.getElementById('lgPass').onkeydown = (e) => { if (e.key === 'Enter') go(); };
  document.getElementById('lgCancel').onclick = () => { box.hidden = true; };
  document.getElementById('lgEmail').focus();
}

// ---------- Bildirimler (Web Push) ----------
// Zil düğmesi bu cihazın bildirim aboneliğini hesaba (temettu_push_subscriptions) yazar. GitHub Actions iş günleri
// 09:00'da (TR) o gün ödemesi olan ETF temettülerini ve tahvil/eurobond kupon/vade günlerini gönderir
// (scripts/temettu_push.py). iPhone'da yalnızca ana ekrana eklenmiş uygulamadan açılabilir (iOS 16.4+).
// Anahtar, Analiz'in bildirim anahtar çiftinin herkese açık yarısıdır; gizli yarısı GitHub secret'ında durur.
const VAPID_PUBLIC_KEY = 'BCqEzXeK-J1lFgWvYoOmd1SnveNzmq1L-Ch_IalHNbSeRc79o0fJ7bUAIbMn42ZAcqc0wqfOHMzW4gmN2AZ6yQQ';
const pushBtn = document.getElementById('pushBtn');
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent);
const isStandalone = () => window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;
const swRegister = () => navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
const keyBytes = (b64) => Uint8Array.from(atob(b64.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - b64.length % 4) % 4)), (c) => c.charCodeAt(0));

let toastTimer;
function toast(text) {
  const el = document.getElementById('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 5000);
}

async function pushSub() {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return (await reg?.pushManager.getSubscription()) || null;
}

async function savePushSub(sub) {
  const { error } = await sb.from('temettu_push_subscriptions').upsert({
    user_id: syncUser.id, endpoint: sub.endpoint, subscription: sub.toJSON(), updated_at: new Date().toISOString(),
  }, { onConflict: 'endpoint' });
  if (error) throw new Error(`Abonelik hesaba kaydedilemedi: ${error.message}`);
}

// İzin ister, aboneliği oluşturur ve hesaba yazar. Zile dokununca çağrılır (iPhone izni yalnızca dokunuşla sorar).
async function enablePush() {
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new Error('Bildirim izni verilmedi.');
  const reg = await swRegister();
  await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription()
    || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(VAPID_PUBLIC_KEY) });
  await savePushSub(sub);
}

async function disablePush() {
  const sub = await pushSub();
  if (!sub) return;
  const { error } = await sb.from('temettu_push_subscriptions').delete().eq('endpoint', sub.endpoint);
  if (error) throw new Error(`Abonelik hesaptan silinemedi: ${error.message}`);
  await sub.unsubscribe();
}

// Giriş yapılınca: izin verilmiş ve abonelik varsa hesaba yeniden yazılır (iPhone aboneliği yenileyebilir,
// ilk kayıt ağ hatasıyla kaybolmuş olabilir).
async function syncPushSub() {
  if (!pushSupported() || Notification.permission !== 'granted' || !syncUser) return;
  try {
    const reg = await swRegister();
    reg.update().catch(() => {});
    const sub = await reg.pushManager.getSubscription();
    if (sub) await savePushSub(sub);
  } catch (e) { console.warn('Bildirim aboneliği eşitlenemedi', e); }
}

const BELL = '<path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>';
// Zil yalnızca giriş yapılınca görünür (abonelik hesaba yazılır); doluysa bu cihazda bildirimler açıktır.
async function paintPush() {
  if (!pushBtn) return;
  pushBtn.hidden = !syncUser;
  const on = !!syncUser && pushSupported() && Notification.permission === 'granted' && !!(await pushSub().catch(() => null));
  pushBtn.classList.toggle('on', on);
  pushBtn.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="${on ? 'currentColor' : 'none'}" stroke="currentColor"
    stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${BELL}${on ? '' : '<path d="M3 3l18 18"/>'}</svg>`;
  const label = on ? 'Bildirimler açık' : 'Bildirimler kapalı';
  pushBtn.title = label;
  pushBtn.setAttribute('aria-label', label);
  pushBtn.setAttribute('aria-pressed', String(on));
}

pushBtn?.addEventListener('click', async () => {
  // Durum eşzamanlı belirlenir: iPhone izin penceresini yalnızca dokunuşun hemen ardından açar.
  const status = isIOS() && !isStandalone() ? 'home' : !pushSupported() ? 'unsupported'
    : Notification.permission === 'denied' ? 'denied' : pushBtn.classList.contains('on') ? 'on' : 'off';
  const why = {
    home: 'Bildirim için siteyi Safari’de Paylaş → Ana Ekrana Ekle ile ekleyip ana ekrandaki simgeden aç.',
    unsupported: 'Bu tarayıcı bildirimleri desteklemiyor (iPhone’da iOS 16.4 veya üstü gerekir).',
    denied: 'Bildirim izni kapalı: telefonun Ayarlar → Bildirimler → Temettü bölümünden aç.',
  }[status];
  if (why) { toast(why); return; }
  pushBtn.disabled = true;
  try {
    if (status === 'on') { await disablePush(); toast('Bildirimler kapatıldı.'); }
    else { await enablePush(); toast('Bildirimler açıldı: ödeme günü olan ETF ve tahviller iş günleri 09:00’da bildirilir.'); }
  } catch (e) {
    toast(e.message || 'Bildirim ayarlanamadı.');
  } finally {
    pushBtn.disabled = false;
    paintPush();
  }
});

// Ayarlar → Deneme bildirimi: izin ve servis çalışanı doğru mu diye bu cihazda hemen bir bildirim gösterir.
document.getElementById('pushTest')?.addEventListener('click', async () => {
  if (!pushSupported() || Notification.permission !== 'granted') { toast('Önce giriş yapıp üstteki zile dokunarak bildirimleri aç.'); return; }
  try {
    const reg = await swRegister();
    await navigator.serviceWorker.ready;
    await reg.showNotification('Deneme bildirimi', {
      body: 'Bildirimler bu cihazda çalışıyor. Gerçekleri ETF ödeme günü ve tahvil kupon/vade günü 09:00’da gelir.',
      icon: 'icon-192.png',
      tag: `deneme-${Date.now()}`, // aynı etiketli bildirim sessizce yer değiştirir; her denemeye yeni etiket
    });
  } catch (e) { toast(`Deneme bildirimi gösterilemedi: ${e.message}`); }
});

if (!sb) {
  setSync('Eşitleme yok', 'err');
} else {
  setSync('Giriş yap', 'in');
  syncBtn.addEventListener('click', async () => {
    if (!syncUser) return showLogin();
    if (!confirm(`${syncUser.email} hesabından çıkış yapılsın mı? Veriler bu cihazda kalır; bu cihaza artık bildirim gelmez.`)) return;
    try { await disablePush(); } catch { await pushSub().then((sub) => sub?.unsubscribe()).catch(() => {}); } // hesaptan silinemese de cihaz aboneliği biter
    await sb.auth.signOut();
  });
  sb.auth.onAuthStateChange((event, session) => {
    const user = session?.user || null;
    const changed = user?.id !== syncUser?.id;
    syncUser = user;
    paintPush();
    if (!user) { pulled = false; setSync('Giriş yap', 'in'); return; }
    syncBtn.title = user.email;
    if (changed) setTimeout(() => { pull(); syncPushSub().then(paintPush); }, 0); // auth olayının içinden doğrudan sorgu atılmaz
  });
  // Sekmeye geri dönüldüğünde diğer cihazdaki değişiklikleri al.
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && syncUser) pull(); });
}

// İlk çizim: önce kayıtlı veriyle, sonra güncel veriyle. Sayfa açık kalırsa (telefonda ana ekran uygulaması gibi)
// sekmeye her dönüşte 15 dakikadan eski veriler yenilenir (CACHE_TTL).
render();
refresh();
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { refresh(); checkVersion(); } });
// Sayfa açık ve görünürken fiyatlar kendiliğinden güncel kalsın (refresh yalnızca 15 dakikadan eski verileri çeker).
setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, 5 * 60 * 1000);

// Yeni sürüm yayınlandıysa (telefondaki ana ekran uygulaması eski sayfayı önbellekte tutabilir) sayfayı bir kez yenile.
async function checkVersion() {
  const mine = document.querySelector('meta[name="app-version"]')?.content;
  if (!mine || ['localhost', '127.0.0.1'].includes(location.hostname)) return;
  try {
    const html = await (await fetch(`${location.pathname}?_=${Date.now()}`, { cache: 'no-store' })).text();
    const live = html.match(/name="app-version" content="([^"]+)"/)?.[1];
    if (live && live !== mine && sessionStorage.getItem('temettu.reloadedFor') !== live) {
      sessionStorage.setItem('temettu.reloadedFor', live);
      location.reload();
    }
  } catch { /* çevrimdışı */ }
}
checkVersion();

// Servis çalışanı her açılışta kaydedilir: sayfa internet yokken de kayıtlı kopyadan açılır (bildirimler de aynı dosyada).
if ('serviceWorker' in navigator) swRegister().catch(() => { /* özel pencere vb. */ });
