"""Temettü Takvimi bildirimleri (Web Push): iş günleri 09:00'da (TR) o gün ödemesi olan kalemleri telefona bildirir.

  - ETF temettüsü: ödeme günü. Hak sahibi adet ex-tarihten önceki günkü adettir (sitedeki "alınan temettü" hesabıyla
    aynı); tutar ödeme günündeki stopaj oranıyla nettir (ABD %20).
  - Tahvil / eurobond: kupon günü ve vade günü (vadede anapara + son kupon). Hafta sonuna düşen ödeme Pazartesi
    bildirilir (banka ilk iş günü öder). Satılan tahvil satış gününden sonra bildirim üretmez.

Veri (Supabase, servis anahtarıyla):
  - temettu_push_subscriptions: sitedeki zil düğmesinin yazdığı cihaz abonelikleri.
  - temettu_state.state.holdings: Temettü sitesindeki kalemler; yalnızca ETF'ler. Temettü günleri ve tutarları sitenin
    kullandığı fonksiyondan (TEMETTU) alınır: takvimde ne görünüyorsa bildirim de ona göre gelir.
  - portfolio_state.state_json.bonds: Analiz'de dekontla eklenen tahviller. Kupon günleri Analiz'deki couponDates() ve
    bondCashflows() ile aynı hesaplanır.

Ortam değişkenleri: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, VAPID_PRIVATE_KEY (PEM).
  MOD=deneme         beklemeden gönderir, işaret bırakmaz; o gün ödeme yoksa sıradaki ödemeleri gösterir.
  TARIH=YYYY-MM-DD   yalnızca denemede: o günü bugünmüş gibi işler.
Gün işlenince (deneme değilse) temettu-push.flag yazılır; iş akışı bunu önbelleğe koyar, gün ikinci kez işlenmez.
Depo herkese açık: çıktıya tutar, sembol, ISIN ya da kullanıcı bilgisi yazılmaz; yalnızca sayılar.
"""
from __future__ import annotations

import calendar
import datetime as dt
import json
import math
import os
import re
import sys
import tempfile
import time
from pathlib import Path

import requests

TR = dt.timezone(dt.timedelta(hours=3))  # Türkiye (yaz saati yok)
SEND_AT = dt.time(9, 0)
EARLIEST_HOUR = 5  # bundan önce başlayan çalışma önceki günün gecikmiş işidir; bir şey yapmaz
FUNCTION_URL = "https://jqmfvinbzgqyitqquzdc.supabase.co/functions/v1/TEMETTU"  # app.js ile aynı
SITE_ORIGIN = "https://valaiso.github.io"  # fonksiyon yalnızca sitenin adresinden gelen isteklere yanıt verir
VAPID_SUBJECT = "mailto:valaiso@users.noreply.github.com"  # Analiz'le aynı (kişisel e-posta değil)
FLAG = Path("temettu-push.flag")
TTL = 12 * 3600
MAX_ITEMS = 6  # aynı gün çok kalem öderse bildirimde en çok bu kadarı yazılır

ISO = re.compile(r"^\d{4}-\d{2}-\d{2}$")
CUR = {"USD": "$", "TRY": "₺", "EUR": "€"}
MONTHS = ["Oca", "Şub", "Mar", "Nis", "May", "Haz", "Tem", "Ağu", "Eyl", "Eki", "Kas", "Ara"]
MONTHS_LONG = ["Ocak", "Şubat", "Mart", "Nisan", "Mayıs", "Haziran", "Temmuz", "Ağustos", "Eylül", "Ekim", "Kasım", "Aralık"]
WEEKDAYS = ["Pazartesi", "Salı", "Çarşamba", "Perşembe", "Cuma", "Cumartesi", "Pazar"]
# Stopaj (app.js TAX_RULES ile aynı): ödeme günündeki oran. BIST'teki yatırım ortaklıkları %0.
TAX_RULES = {"TR": [("0000-01-01", 10), ("2024-12-22", 15)], "US": [("0000-01-01", 20)]}
INVESTMENT_TRUST = re.compile(r"yat[iı]r[iı]m\s+ortakl[iı][gğ][iı]|\bG(YO|SYO)\b", re.IGNORECASE)


# ------------------------------------------------------------------ yardımcılar

def is_iso(value) -> bool:
    return isinstance(value, str) and bool(ISO.match(value))


def num(value) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return math.nan


def js_round(x: float) -> int:
    """JavaScript Math.round: .5 yukarı yuvarlanır (Python round() çifte yuvarlar)."""
    return math.floor(x + 0.5)


def add_days(iso: str, n: int) -> str:
    return (dt.date.fromisoformat(iso) + dt.timedelta(days=n)).isoformat()


def days_between(a: str, b: str) -> int:
    return (dt.date.fromisoformat(b) - dt.date.fromisoformat(a)).days


def add_months(iso: str, n: int) -> str:
    """Ay ekler; gün ayın son gününü aşarsa son güne çekilir (31 Ağu − 6 ay = 28/29 Şub)."""
    y, m, d = (int(p) for p in iso.split("-"))
    year, month0 = divmod(y * 12 + m - 1 + n, 12)
    return dt.date(year, month0 + 1, min(d, calendar.monthrange(year, month0 + 1)[1])).isoformat()


def business_day(iso: str) -> str:
    """Hafta sonuna düşen ödeme ilk iş günü (Pazartesi) yapılır."""
    weekday = dt.date.fromisoformat(iso).weekday()
    return add_days(iso, 7 - weekday) if weekday >= 5 else iso


def fmt_tr(value: float, decimals: int = 2) -> str:
    text = f"{abs(value):,.{decimals}f}"
    return text.replace(",", "X").replace(".", ",").replace("X", ".")


def money(value: float, currency: str) -> str:
    return f"{'−' if value < 0 else ''}{CUR.get(currency, currency + ' ')}{fmt_tr(value)}"


def qty_text(q: float) -> str:
    """Sitedeki kısa adet: 1 ve üstü en çok 2 ondalık (3,555483 → 3,56), küçük kesir 2 anlamlı basamak."""
    decimals = 2 if q >= 1 else max(0, 1 - math.floor(math.log10(q))) if q > 0 else 0
    text = f"{q:,.{decimals}f}"
    if "." in text:
        text = text.rstrip("0").rstrip(".")
    return text.replace(",", "X").replace(".", ",").replace("X", ".")


def date_tr(iso: str, ref: str) -> str:
    """17 Mar (ref ile aynı yıl) ya da 17 Mar 2027."""
    d = dt.date.fromisoformat(iso)
    return f"{d.day} {MONTHS[d.month - 1]}" + ("" if iso[:4] == ref[:4] else f" {d.year}")


def date_long(iso: str) -> str:
    """17 Mart 2027 (tarihli deneme başlığı)."""
    d = dt.date.fromisoformat(iso)
    return f"{d.day} {MONTHS_LONG[d.month - 1]} {d.year}"


# ------------------------------------------------------------------ tahvil / eurobond

def coupon_dates(b: dict) -> list[str]:
    """Kupon günleri (Analiz bonds.js couponDates ve app.js ile aynı): TL devlet tahvilinde ihraçtan itibaren eşit
    dönemler (sonuncusu vade günü; ihraç günü bilinmiyorsa vadeden geriye 182'şer gün), dövizde vadeden geriye 6'şar ay."""
    maturity = b.get("maturity")
    if not num(b.get("couponRate")) > 0 or not is_iso(maturity):
        return []
    issue = b.get("issueDate")
    if b.get("currency") == "TRY" and is_iso(issue):
        total = days_between(issue, maturity)
        count = num(b.get("couponCount"))
        count = int(count) if count > 0 else max(1, js_round(total / 182))
        return [maturity if k == count - 1 else add_days(issue, js_round(total * (k + 1) / count)) for k in range(count)]
    floor = issue or add_months(b.get("buyDate") or maturity, -6)
    out: list[str] = []
    for k in range(400):
        date = add_days(maturity, -182 * k) if b.get("currency") == "TRY" else add_months(maturity, -6 * k)
        if date <= floor:
            break
        out.insert(0, date)
    return out


def bond_payments(b: dict) -> list[dict]:
    """Alıştan sonraki kupon ve anapara ödemeleri (Analiz bondCashflows ile aynı): [{date, kind, amount}].
    Kupon dekontu varsa (±7 gün) onun günü ve tutarı kullanılır. Satıldıysa yalnızca satış gününden öncekiler kalır
    (satış tutarı girilmemiş olsa da: satılan tahvil için bildirim gelmez)."""
    nominal, rate = num(b.get("nominal")), num(b.get("couponRate"))
    coupon = nominal * (rate if rate > 0 else 0) / 100
    got = [c for c in b.get("coupons") or [] if isinstance(c, dict) and is_iso(c.get("date"))] \
        if isinstance(b.get("coupons"), list) else []
    flows = []
    for date in coupon_dates(b):
        if date <= b["buyDate"]:
            continue
        actual = next((c for c in got if abs(days_between(c["date"], date)) <= 7), None)
        amount = num(actual["amount"]) if actual and actual.get("amount") is not None else coupon
        flows.append({"date": actual["date"] if actual else date, "kind": "kupon", "amount": amount})
    flows.append({"date": b["maturity"], "kind": "anapara", "amount": nominal})
    sale = b.get("sale") if isinstance(b.get("sale"), dict) else {}
    if is_iso(sale.get("date")) and sale["date"] < b["maturity"]:
        flows = [f for f in flows if f["date"] < sale["date"]]
    return sorted(flows, key=lambda f: f["date"])


def valid_bond(b) -> bool:
    return (isinstance(b, dict) and num(b.get("nominal")) > 0 and is_iso(b.get("buyDate"))
            and is_iso(b.get("maturity")) and b.get("currency") in CUR)


def bond_labels(bonds: list[dict]) -> list[str]:
    """Temettü sitesindeki kısa adlar (app.js bondHolding): TL'de TRT + vade yılı, dövizde EB + vade yılı; aynı ad
    varsa vade ayı eklenir. Sitede görünmeyen tahvil (ör. EUR) ISIN'iyle anılır."""
    labels = [str(b.get("isin") or b.get("name") or "Tahvil") for b in bonds]
    on_site = sorted((i for i, b in enumerate(bonds)
                      if b.get("id") and num(b.get("paid")) > 0 and b.get("currency") in ("USD", "TRY")),
                     key=lambda i: (bonds[i]["maturity"], bonds[i]["buyDate"]))
    taken: set[str] = set()
    for i in on_site:
        maturity = bonds[i]["maturity"]
        pre, yy, mm = ("TRT" if bonds[i]["currency"] == "TRY" else "EB"), maturity[2:4], maturity[5:7]
        label = pre + yy
        if label in taken:
            label = f"{pre}{yy}{mm}"
        k = 2
        while label in taken:
            label = f"{pre}{yy}{mm}-{k}"
            k += 1
        taken.add(label)
        labels[i] = label
    return labels


def bond_items(b: dict, label: str, day: str) -> list[dict]:
    """day günü (iş günü) yapılacak kupon / vade ödemesi: tek kayıt (vade günü anapara + son kupon birlikte)."""
    flows = [f for f in bond_payments(b) if business_day(f["date"]) == day]
    if not flows:
        return []
    principal = sum(f["amount"] for f in flows if f["kind"] == "anapara")
    coupon = sum(f["amount"] for f in flows if f["kind"] == "kupon")
    item = {"label": label, "isin": str(b.get("isin") or ""), "currency": b["currency"], "date": flows[0]["date"]}
    if principal > 0:
        return [{**item, "kind": "vade", "amount": principal, "coupon": coupon}]
    return [{**item, "kind": "kupon", "amount": coupon}]


# ------------------------------------------------------------------ ETF

def qty_at(h: dict, iso: str) -> float:
    """O gün elde tutulan adet (app.js qtyAt): adet geçmişi tarihe göre sıralıdır."""
    q = 0.0
    for entry in h.get("log") or []:
        d = entry.get("d") if isinstance(entry, dict) else None
        if not (isinstance(d, str) and d <= iso):
            break
        q = num(entry.get("q"))
        q = 0.0 if math.isnan(q) else q
    return q


def tax_rate(market: str, name: str, symbol: str, iso: str) -> int:
    if market == "TR" and (INVESTMENT_TRUST.search(name or "") or symbol.removesuffix(".IS").endswith("GYO")):
        return 0
    rate = 0
    for start, value in TAX_RULES.get(market, []):
        if iso >= start:
            rate = value
    return rate


def mark_specials(events: list[dict]) -> None:
    """Tek seferlik (ekstra) temettü (app.js markSpecials): çevresindeki ödemelerin medyanının 2,5 katını aşan tutar."""
    for e in events:
        around = sorted(x["amt"] for x in events if abs(days_between(x["ex"], e["ex"])) <= 400)
        if len(around) >= 6:
            e["special"] = e["amt"] > around[len(around) >> 1] * 2.5


def dividend_events(info: dict) -> list[dict]:
    """Kalemin temettüleri (app.js events): ex-tarihi, hisse başı tutar ve ödeme günü (bilinmiyorsa ex + tipik
    gecikme). Açıklanmış ama listede henüz olmayan sıradaki temettü son olağan tutarla eklenir (tahmini)."""
    lag = num(info.get("lag"))
    lag = int(lag) if lag >= 0 else 4
    next_ex = info.get("nextEx") if is_iso(info.get("nextEx")) else None
    next_pay = info.get("nextPay") if is_iso(info.get("nextPay")) else None
    events = []
    for x in info.get("divs") or []:
        amt = num(x.get("amt")) if isinstance(x, dict) else math.nan
        if not (amt > 0 and is_iso(x.get("ex"))):
            continue
        pay = x.get("pay") if is_iso(x.get("pay")) else next_pay if next_pay and next_ex == x["ex"] else None
        events.append({"ex": x["ex"], "amt": amt, "pay": pay or add_days(x["ex"], lag), "pay_known": bool(pay)})
    events.sort(key=lambda e: e["ex"])
    mark_specials(events)
    last = events[-1] if events else None
    if next_ex and last and next_ex > last["ex"] and days_between(last["ex"], next_ex) > 20:
        amt = next((e for e in reversed(events) if not e.get("special")), last)["amt"]
        events.append({"ex": next_ex, "amt": amt, "pay": next_pay or add_days(next_ex, lag),
                       "pay_known": bool(next_pay), "est_amt": True})
    return events


def maybe_etf(h) -> bool:
    """Temettü verisi istenecek kalem: tahvil değil ve türü ETF (ya da eski kayıtta türü yazılmamış)."""
    return (isinstance(h, dict) and isinstance(h.get("symbol"), str) and not h.get("bond")
            and not h["symbol"].startswith("BOND:") and str(h.get("type") or "ETF").upper() == "ETF")


def is_etf(h: dict, info: dict | None) -> bool:
    return maybe_etf(h) and str(h.get("type") or (info or {}).get("type") or "").upper() == "ETF"


def etf_items(h: dict, info: dict, day: str) -> list[dict]:
    """day günü (iş günü) ödenecek temettü: ex-tarihten önceki gün elde tutulan adet × hisse başı tutar, net."""
    symbol = h["symbol"]
    market = h.get("market") or ("TR" if symbol.endswith(".IS") else "US")
    currency = info.get("currency") or ("TRY" if market == "TR" else "USD")
    amount = qty = 0.0
    tax, estimated = 0, False
    for e in dividend_events(info):
        if business_day(e["pay"]) != day:
            continue
        held = qty_at(h, add_days(e["ex"], -1))
        if held <= 0:
            continue
        tax = tax_rate(market, info.get("name") or h.get("name") or "", symbol, e["pay"])
        amount += held * e["amt"] * (1 - tax / 100)
        qty = max(qty, held)
        estimated = estimated or not e["pay_known"] or bool(e.get("est_amt"))
    if not qty:
        return []
    return [{"kind": "etf", "label": symbol.removesuffix(".IS"), "currency": currency, "amount": amount,
             "qty": qty, "tax": tax, "estimated": estimated}]


# ------------------------------------------------------------------ bir kullanıcının günü

def today_items(etfs: list[dict], data: dict, bonds: list[dict], day: str) -> tuple[list[dict], int]:
    """(o günün ödemeleri, okunamayan kalem sayısı). Bozuk bir kayıt diğerlerini engellemez."""
    items, bad = [], 0
    for h in etfs:
        try:
            items += etf_items(h, data[h["symbol"]], day)
        except (KeyError, TypeError, ValueError, AttributeError):
            bad += 1
    for b, label in zip(bonds, bond_labels(bonds)):
        try:
            items += bond_items(b, label, day)
        except (KeyError, TypeError, ValueError, AttributeError):
            bad += 1
    return items, bad


def upcoming(etfs: list[dict], data: dict, bonds: list[dict], day: str, limit: int = 3) -> list[str]:
    """Denemede o gün ödeme yoksa gösterilen sıradaki ödemeler, her kalemin yalnızca ilki:
    ["AAA 15 Ara", "TRT27 kupon 16 Eyl"]."""
    found: dict[tuple[str, str], str] = {}
    for h in etfs:
        try:
            for e in dividend_events(data[h["symbol"]]):
                d = business_day(e["pay"])
                if d > day and qty_at(h, min(add_days(e["ex"], -1), day)) > 0:
                    found.setdefault((d, h["symbol"].removesuffix(".IS")), "")
        except (KeyError, TypeError, ValueError, AttributeError):
            continue
    for b, label in zip(bonds, bond_labels(bonds)):
        try:
            for f in bond_payments(b):
                d = business_day(f["date"])
                if d > day and found.get((d, label)) != "vade":
                    found[(d, label)] = "vade" if f["kind"] == "anapara" else "kupon"
        except (KeyError, TypeError, ValueError, AttributeError):
            continue
    seen: set[str] = set()
    out: list[str] = []
    for (d, label), kind in sorted(found.items()):
        if label not in seen and len(out) < limit:
            seen.add(label)
            out.append(" ".join(filter(None, [label, kind, date_tr(d, day)])))
    return out


def item_title(it: dict, today: bool = True) -> str:
    when = "bugün " if today else ""  # tarihli denemede "bugün" yazılmaz
    return {"etf": f"{it['label']} temettüsü {when}ödeniyor",
            "kupon": f"{it['label']} kuponu {when}ödeniyor",
            "vade": f"{it['label']} vadesi {when}doluyor"}[it["kind"]]


def item_body(it: dict, day: str) -> str:
    cur = it["currency"]
    if it["kind"] == "etf":
        text = f"~{money(it['amount'], cur)} net · {qty_text(it['qty'])} adet"  # stopaj tutardan düşülmüş, oranı yazılmaz
        return text + (" · tahmini" if it["estimated"] else "")
    if it["kind"] == "kupon":
        text = f"{money(it['amount'], cur)} brüt kupon"  # günü ve tutarı bellidir, "~" yazılmaz
    else:
        text = f"Anapara {money(it['amount'], cur)}"
        text += f" + son kupon {money(it['coupon'], cur)}" if it["coupon"] > 0 else ""
        text += " hesaba geçer"
    if it["date"] != day:
        text += f" · asıl gün {date_tr(it['date'], day)} {WEEKDAYS[dt.date.fromisoformat(it['date']).weekday()]}"
    return text


def item_short(it: dict) -> str:
    cur = it["currency"]
    if it["kind"] == "etf":
        return f"{it['label']} ~{money(it['amount'], cur)}"
    if it["kind"] == "kupon":
        return f"{it['label']} kupon {money(it['amount'], cur)}"
    return f"{it['label']} vade {money(it['amount'] + it['coupon'], cur)}"


def build_payload(items: list[dict], next_items: list[str], day: str, test: bool, override: bool) -> dict | None:
    """Bir kullanıcının o günkü bildirimi; ödeme yoksa (deneme dışında) None."""
    order = {"etf": 0, "kupon": 1, "vade": 2}
    items = sorted(items, key=lambda it: (order[it["kind"]], it["label"]))
    if len(items) == 1:
        title, body = item_title(items[0], today=not override), item_body(items[0], day)
    elif items:
        shown = [item_short(it) for it in items[:MAX_ITEMS]]
        more = len(items) - len(shown)
        title = f"{'O gün' if override else 'Bugün'} {len(items)} ödeme var"
        body = " · ".join(shown) + (f" · +{more} kalem daha" if more else "")
    elif test:
        title = ""
        body = f"{'O gün' if override else 'Bugün'} ödeme yok. " + (
            f"Sıradaki: {' · '.join(next_items)}" if next_items else "Yaklaşan ödeme bulunamadı.")
    else:
        return None
    if test:  # denemede başlık sade; asıl başlık metnin başına geçer
        body = f"{title} · {body}" if title else body
        title = f"Deneme · {date_long(day)} bildirimi" if override else "Deneme bildirimi"
    return {"title": title, "body": body, "url": "./",
            "tag": f"temettu-deneme-{int(time.time())}" if test else f"temettu-{day}"}


# ------------------------------------------------------------------ dış kaynaklar

def supabase(method: str, table: str, params: dict) -> list:
    """Supabase REST (servis anahtarı RLS'yi aşar). Hata mesajına adres ya da sorgu yazılmaz."""
    key = os.environ["SUPABASE_SERVICE_ROLE_KEY"]
    try:
        res = requests.request(method, f"{os.environ['SUPABASE_URL'].rstrip('/')}/rest/v1/{table}", params=params,
                               timeout=30, headers={"apikey": key, "Authorization": f"Bearer {key}"})
    except requests.RequestException as error:
        raise RuntimeError(f"Supabase'e ulaşılamadı ({table}, {type(error).__name__})") from None
    if res.status_code >= 300:
        hint = f"; supabase/{table}.sql çalıştırıldı mı?" if res.status_code == 404 and table.startswith("temettu_push") else ""
        raise RuntimeError(f"Supabase {table} okunamadı (HTTP {res.status_code}{hint})")
    return res.json() if method == "GET" else []


def incomplete(symbols: list[str], data: dict) -> list[str]:
    """Verisi hiç gelmeyen ya da ödeme günü bilinmeyen kaynaktan (yalnızca Yahoo: ödeme günü tahmini) gelen semboller.
    Hiç temettü dağıtmayan ETF'de (ör. altın) kaynak hep Yahoo'dur; bilinmeyen bir ödeme günü olmadığından eksik sayılmaz."""
    return [s for s in symbols if s not in data or (data[s].get("source") == "yahoo" and data[s].get("divs"))]


def fetch_dividends(symbols: list[str]) -> dict:
    """Temettü verisi. Fonksiyon tek bir sembolün kaynağına ulaşamadığında yanıt yine "tamam" gelir ama o sembol eksiktir ya da
    ödeme günü tahminidir: eksikler birkaç kez yeniden sorulur, elde kalan en iyi yanıt kullanılır."""
    data = fetch_batch(symbols, 0)
    for attempt in range(1, 4):
        missing = incomplete(symbols, data)
        if not missing:
            break
        time.sleep(20 * attempt)
        try:
            again = fetch_batch(missing, attempt)
        except RuntimeError:
            continue
        data.update({s: d for s, d in again.items() if s not in data or d.get("source") != "yahoo"})
    return data


def fetch_batch(symbols: list[str], attempt_no: int) -> dict:
    """Sitenin kullandığı fonksiyondan temettü verisi (20'şer sembol). Alınamazsa hata: hiçbir şey gönderilmez,
    sonraki yedek çalışma yeniden dener."""
    data: dict = {}
    # Site gibi: aynı 15 dakikada aynı adres. Yeniden sorarken adres değişir, yoksa önbellekteki eksik yanıt geri gelir.
    bucket = f"{int(time.time() // 900)}" + (f"-{attempt_no}" if attempt_no else "")
    for i in range(0, len(symbols), 20):
        part = symbols[i:i + 20]
        for attempt in range(3):
            try:
                res = requests.get(FUNCTION_URL, params={"symbols": ",".join(part), "v": 2, "t": bucket},
                                   timeout=90, headers={"User-Agent": "temettu-bildirim", "Origin": SITE_ORIGIN})
                body = res.json()
                if res.ok and body.get("ok"):
                    data.update(body.get("data") or {})
                    break
            except (requests.RequestException, ValueError):
                pass
            if attempt == 2:
                raise RuntimeError("Temettü verisi alınamadı (TEMETTU fonksiyonu yanıt vermedi)")
            time.sleep(5 * (attempt + 1))
    return data


def push(subscription: dict, payload: dict, key_path: str) -> int:
    """Tek cihaza gönderir; HTTP durum kodunu döner (ağ hatasında 0)."""
    from pywebpush import WebPushException, webpush
    try:
        # vapid_claims her çağrıda yeni: pywebpush içine aud/exp yazar; başka push servisinde yeniden kullanılamaz.
        res = webpush(subscription_info=subscription, data=json.dumps(payload, ensure_ascii=False),
                      vapid_private_key=key_path, vapid_claims={"sub": VAPID_SUBJECT}, ttl=TTL, timeout=30)
        return getattr(res, "status_code", 201)
    except WebPushException as error:
        return getattr(error.response, "status_code", None) or 0
    except Exception:  # ağ hatası ya da bozuk abonelik anahtarı: diğer cihazlar engellenmesin
        return 0


def now_tr() -> dt.datetime:
    return dt.datetime.now(TR)


def wait_until(target: dt.datetime, max_wait_s: int = 5 * 3600) -> None:
    wait = (target - now_tr()).total_seconds()
    if 0 < wait <= max_wait_s:
        print(f"{target:%H:%M}'a {int(wait)} sn var, bekleniyor")
        time.sleep(wait)


# ------------------------------------------------------------------ çalıştır

def main() -> int:
    test = os.environ.get("MOD", "").strip() == "deneme"
    absent = [name for name in ("SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "VAPID_PRIVATE_KEY") if not os.environ.get(name)]
    if absent:
        print(f"Eksik ayar: {', '.join(absent)} (GitHub → Settings → Secrets and variables → Actions)")
        return 1
    now = now_tr()
    if not test:
        if now.weekday() >= 5:
            print("Hafta sonu; bildirim yok (hafta sonuna düşen kuponlar Pazartesi bildirilir)")
            return 0
        if now.hour < EARLIEST_HOUR:
            print(f"Gönderim penceresi dışında ({now:%H:%M} TR); bir şey yapılmadı")
            return 0
        wait_until(dt.datetime.combine(now.date(), SEND_AT, TR))
    day = now_tr().date().isoformat()
    override =os.environ.get("TARIH", "").strip() if test else ""
    if override:
        try:
            day = dt.date.fromisoformat(override).isoformat() if is_iso(override) else ""
        except ValueError:
            day = ""
        if not day:
            print("TARIH YYYY-AA-GG biçiminde olmalı (ör. 2027-03-17)")
            return 1

    try:
        subs = supabase("GET", "temettu_push_subscriptions", {"select": "user_id,endpoint,subscription"})
        users = sorted({row["user_id"] for row in subs})
        holdings: dict = {}
        bonds: dict = {}
        if users:
            ids = f"in.({','.join(users)})"
            for row in supabase("GET", "temettu_state", {"select": "user_id,state", "user_id": ids}):
                state = row.get("state") if isinstance(row.get("state"), dict) else {}
                holdings[row["user_id"]] = state.get("holdings") if isinstance(state.get("holdings"), list) else []
            for row in supabase("GET", "portfolio_state", {"select": "user_id,bonds:state_json->bonds", "user_id": ids}):
                bonds[row["user_id"]] = [b for b in row.get("bonds") or [] if valid_bond(b)] \
                    if isinstance(row.get("bonds"), list) else []
        candidates = {uid: [h for h in holdings.get(uid, []) if maybe_etf(h)] for uid in users}
        symbols = sorted({h["symbol"] for hs in candidates.values() for h in hs})
        data = fetch_dividends(symbols) if symbols else {}
    except RuntimeError as error:
        print(f"Hata: {error}")
        return 1

    if not subs:
        print("Abonelik yok (sitede bildirim zili açılmamış)")
        if test:
            return 1  # elle denemede kırmızı görünsün: gönderilecek cihaz yok
    sent = failed = expired = events = bad = 0
    etf_count = bond_count = 0
    key_path = None
    try:
        for uid in users:
            etfs = [h for h in candidates[uid] if h["symbol"] in data and is_etf(h, data[h["symbol"]])]
            user_bonds = bonds.get(uid, [])
            etf_count += len(etfs)
            bond_count += len(user_bonds)
            items, broken = today_items(etfs, data, user_bonds, day)
            events += len(items)
            bad += broken
            payload = build_payload(items, upcoming(etfs, data, user_bonds, day) if test and not items else [],
                                    day, test, bool(override))
            if not payload:
                continue
            if key_path is None:
                with tempfile.NamedTemporaryFile("w", suffix=".pem", delete=False) as key_file:
                    key_file.write(os.environ["VAPID_PRIVATE_KEY"].replace("\\n", "\n"))
                key_path = key_file.name
            for row in (r for r in subs if r["user_id"] == uid):
                status = push(row["subscription"], payload, key_path)
                for wait in (5, 20):  # ağ hatası ya da servisin geçici hatası: o cihaz yeniden denenir
                    if status and status != 429 and status < 500:
                        break
                    time.sleep(wait)
                    status = push(row["subscription"], payload, key_path)
                if status in (404, 410):
                    try:
                        supabase("DELETE", "temettu_push_subscriptions", {"endpoint": f"eq.{row['endpoint']}"})
                        expired += 1
                    except RuntimeError as error:
                        print(f"Süresi dolmuş abonelik silinemedi: {error}")
                elif 200 <= status < 300:
                    sent += 1
                else:
                    failed += 1
                    print(f"Bir cihaza gönderilemedi (HTTP {status or 'yok'})")
    finally:
        if key_path:
            os.unlink(key_path)

    lacking = incomplete(symbols, data)
    print(f"{day}: {len(subs)} cihaz, {len(users)} hesap · {etf_count} ETF ({len(lacking)} sembolün verisi eksik) · "
          f"{bond_count} tahvil · {events} ödeme" + (f" · {bad} kayıt okunamadı" if bad else ""))
    print(f"{sent} bildirim gönderildi, {failed} hata, {expired} süresi dolmuş abonelik silindi")
    # Yedek çalışmalar günün işlendiğini işaretten anlar. Veri eksikken hiçbir şey gönderilmediyse işaret konmaz: o günün ödemesi
    # eksik sembolde olabilir, sonraki yedek çalışma yeniden bakar. Bildirim gittiyse konur (aynı bildirim iki kez gelmesin).
    if not test and (sent or not (failed or lacking)):
        FLAG.write_text(day, encoding="utf-8")
    elif not test and lacking:
        print("Veri eksik olduğu için gün işlendi sayılmadı; sonraki çalışma yeniden dener")
    return 1 if failed and not sent else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:  # depo herkese açık: ayrıntı (sembol, tutar, adres) çıktıya yazılmaz
        print(f"Beklenmeyen hata: {type(error).__name__}")
        sys.exit(1)
