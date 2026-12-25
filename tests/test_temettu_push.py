"""scripts/temettu_push.py testleri: hangi gün kime ne bildirileceği ve gönderimin kendisi.

    python -m unittest discover -s tests        (pip install requests pywebpush)

Veriler uydurmadır (AAA, TRT000000T00 …): depo herkese açık, gerçek portföy bilgisi yazılmaz. Gönderim testi gerçek
anahtara dokunmaz: her çalıştırmada geçici bir VAPID anahtarı ve bilgisayarda sahte bir push sunucusu kullanılır;
bildirim cihazın anahtarıyla çözülüp içeriği, imzası ve başlıkları doğrulanır. Node varsa kupon günleri ve temettü
olayları sitenin kendi kodundan (app.js) da hesaplanıp karşılaştırılır.
"""
import base64
import contextlib
import datetime as dt
import http.server
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import temettu_push as tp  # noqa: E402

try:
    import http_ece
    import pywebpush  # noqa: F401
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
    HAVE_PUSH = True
except ImportError:
    HAVE_PUSH = False


def etf(symbol="AAA", log=(("2026-01-05", 50),), market="US", type_="ETF"):
    return {"symbol": symbol, "name": symbol, "market": market, "type": type_, "log": [{"d": d, "q": q} for d, q in log]}


def info(divs, currency="USD", lag=4, next_ex=None, next_pay=None, type_="ETF", name="Uydurma ETF"):
    return {"currency": currency, "type": type_, "name": name, "lag": lag, "nextEx": next_ex, "nextPay": next_pay,
            "divs": [{"ex": ex, "amt": amt, "pay": pay} for ex, amt, pay in divs]}


# Kuponları 18 Mar 2026, 16 Eyl 2026, 17 Mar 2027 ve vadede 15 Eyl 2027 (hepsi Çarşamba); dönemlik %12,5.
TL_BOND = {"id": "b1", "isin": "TRT000000T00", "kind": "tahvil", "currency": "TRY", "nominal": 100000, "paid": 98000,
           "buyDate": "2025-10-01", "issueDate": "2025-09-17", "maturity": "2027-09-15", "couponRate": 12.5,
           "couponCount": 4, "coupons": []}
# Ocak/Temmuz 15'te kupon; 15 Oca 2028 Cumartesi.
EUROBOND = {"id": "b2", "isin": "XS0000000000", "kind": "eurobond", "currency": "USD", "nominal": 2000, "paid": 1950,
            "buyDate": "2026-02-10", "issueDate": "2020-01-15", "maturity": "2030-01-15", "couponRate": 3.25}


class TestDates(unittest.TestCase):
    def test_month_end_and_rounding(self):
        self.assertEqual(tp.add_months("2030-08-31", -6), "2030-02-28")
        self.assertEqual(tp.add_months("2028-08-31", -6), "2028-02-29")
        self.assertEqual(tp.add_months("2026-01-31", 1), "2026-02-28")
        self.assertEqual(tp.js_round(182.5), 183)  # Math.round; Python round() 182 verirdi

    def test_weekend_moves_to_monday(self):
        self.assertEqual(tp.business_day("2028-01-15"), "2028-01-17")  # Cumartesi
        self.assertEqual(tp.business_day("2028-01-16"), "2028-01-17")  # Pazar
        self.assertEqual(tp.business_day("2028-01-14"), "2028-01-14")  # Cuma

    def test_turkish_numbers(self):
        self.assertEqual(tp.money(12.4, "USD"), "$12,40")
        self.assertEqual(tp.money(12500, "TRY"), "₺12.500,00")
        self.assertEqual(tp.money(1000, "EUR"), "€1.000,00")
        self.assertEqual(tp.qty_text(3.555483), "3,56")
        self.assertEqual(tp.qty_text(1500), "1.500")
        self.assertEqual(tp.qty_text(50), "50")
        self.assertEqual(tp.qty_text(0.008949), "0,0089")


class TestBonds(unittest.TestCase):
    def test_tl_coupon_dates_equal_periods_last_is_maturity(self):
        self.assertEqual(tp.coupon_dates(TL_BOND), ["2026-03-18", "2026-09-16", "2027-03-17", "2027-09-15"])
        no_count = {**TL_BOND, "couponCount": None}  # 728 gün / 182 = 4 dönem
        self.assertEqual(tp.coupon_dates(no_count), tp.coupon_dates(TL_BOND))

    def test_tl_coupon_dates_without_issue_day_step_182_days(self):
        # Dekontta ihraç günü yoksa: Hazine'nin 182 günlük dönemi, 6 takvim ayı değil (17 Mart, 15 Mart değil)
        no_issue = {**TL_BOND, "issueDate": None, "couponCount": None, "buyDate": "2026-12-10"}
        self.assertEqual(tp.coupon_dates(no_issue), ["2026-09-16", "2027-03-17", "2027-09-15"])

    def test_fx_coupon_dates_six_months_back_from_maturity(self):
        dates = tp.coupon_dates(EUROBOND)
        self.assertEqual(dates[0], "2020-07-15")
        self.assertEqual(dates[-1], "2030-01-15")
        self.assertEqual(len(dates), 20)
        no_issue = {**EUROBOND, "issueDate": None}  # alıştan 6 ay öncesine kadar
        self.assertEqual(tp.coupon_dates(no_issue)[0], "2026-01-15")

    def test_zero_coupon_only_principal(self):
        flows = tp.bond_payments({**TL_BOND, "couponRate": 0})
        self.assertEqual(flows, [{"date": "2027-09-15", "kind": "anapara", "amount": 100000}])

    def test_coupon_day(self):
        [item] = tp.bond_items(TL_BOND, "TRT27", "2026-03-18")
        self.assertEqual((item["kind"], item["amount"], item["currency"]), ("kupon", 12500, "TRY"))
        self.assertEqual(tp.bond_items(TL_BOND, "TRT27", "2026-03-19"), [])

    def test_maturity_day_principal_plus_last_coupon(self):
        [item] = tp.bond_items(TL_BOND, "TRT27", "2027-09-15")
        self.assertEqual((item["kind"], item["amount"], item["coupon"]), ("vade", 100000, 12500))

    def test_coupon_before_purchase_is_not_ours(self):
        later = {**TL_BOND, "buyDate": "2026-03-18"}  # alış günü kupon: önceki sahibinin
        self.assertEqual(tp.bond_items(later, "TRT27", "2026-03-18"), [])
        self.assertTrue(tp.bond_items(later, "TRT27", "2026-09-16"))

    def test_weekend_coupon_notified_monday(self):
        self.assertEqual(tp.bond_items(EUROBOND, "EB30", "2028-01-15"), [])
        [item] = tp.bond_items(EUROBOND, "EB30", "2028-01-17")
        self.assertEqual((item["kind"], item["date"], item["amount"]), ("kupon", "2028-01-15", 65))

    def test_sold_bond_stops_at_sale(self):
        sold = {**TL_BOND, "sale": {"date": "2026-08-01", "amount": 99000}}
        self.assertTrue(tp.bond_items(sold, "TRT27", "2026-03-18"))
        self.assertEqual(tp.bond_items(sold, "TRT27", "2026-09-16"), [])
        self.assertEqual(tp.bond_items(sold, "TRT27", "2027-09-15"), [])
        no_amount = {**TL_BOND, "sale": {"date": "2026-08-01"}}  # satış tutarı yazılmamış olsa da satılmıştır
        self.assertEqual(tp.bond_items(no_amount, "TRT27", "2026-09-16"), [])

    def test_coupon_receipt_amount_and_date(self):
        got = {**TL_BOND, "coupons": [{"date": "2026-03-19", "amount": 11875}]}
        self.assertEqual(tp.bond_items(got, "TRT27", "2026-03-18"), [])
        [item] = tp.bond_items(got, "TRT27", "2026-03-19")
        self.assertEqual(item["amount"], 11875)

    def test_labels_like_site(self):
        bonds = [
            {**TL_BOND, "id": "x", "maturity": "2027-09-15"},
            {**TL_BOND, "id": "y", "maturity": "2027-03-10"},
            {**TL_BOND, "id": "z", "maturity": "2027-09-20"},
            {**EUROBOND, "id": "e"},
            {**EUROBOND, "id": "f", "currency": "EUR", "isin": "XS1111111111"},
            {**TL_BOND, "id": None, "isin": "TRT222222T22"},
        ]
        self.assertEqual(tp.bond_labels(bonds), ["TRT2709", "TRT27", "TRT2709-2", "EB30", "XS1111111111", "TRT222222T22"])


class TestEtfs(unittest.TestCase):
    DAY = "2026-03-06"  # Cuma

    def test_paid_today_net_of_us_withholding(self):
        [item] = tp.etf_items(etf(), info([("2026-03-02", 0.31, "2026-03-06")]), self.DAY)
        self.assertEqual((item["label"], item["qty"], item["tax"]), ("AAA", 50, 20))
        self.assertAlmostEqual(item["amount"], 12.40)
        self.assertFalse(item["estimated"])

    def test_bought_on_ex_date_not_entitled(self):
        h = etf(log=(("2026-03-02", 10),))
        self.assertEqual(tp.etf_items(h, info([("2026-03-02", 0.31, "2026-03-06")]), self.DAY), [])

    def test_sold_after_ex_date_still_paid(self):
        h = etf(log=(("2026-01-05", 10), ("2026-03-03", 0)))
        [item] = tp.etf_items(h, info([("2026-03-02", 0.31, "2026-03-06")]), self.DAY)
        self.assertEqual(item["qty"], 10)

    def test_unknown_pay_date_uses_lag_and_weekend_shift(self):
        data = info([("2026-03-04", 0.5, None)], lag=4)  # 4 Mar + 4 gün = 8 Mar Pazar → 9 Mar Pazartesi
        self.assertEqual(tp.etf_items(etf(), data, "2026-03-08"), [])
        [item] = tp.etf_items(etf(), data, "2026-03-09")
        self.assertTrue(item["estimated"])

    def test_announced_next_dividend(self):
        data = info([("2026-01-02", 0.30, "2026-01-07"), ("2026-02-02", 0.31, "2026-02-05")],
                    next_ex="2026-03-02", next_pay="2026-03-06")
        [item] = tp.etf_items(etf(), data, self.DAY)
        self.assertAlmostEqual(item["amount"], 50 * 0.31 * 0.8)
        self.assertTrue(item["estimated"])

    def test_bist_etf_15_percent(self):
        h = etf("EEE.IS", log=(("2026-01-05", 100),), market="TR")
        [item] = tp.etf_items(h, info([("2026-03-02", 1.0, "2026-03-06")], currency="TRY"), self.DAY)
        self.assertEqual((item["label"], item["tax"], item["currency"]), ("EEE", 15, "TRY"))
        self.assertAlmostEqual(item["amount"], 85.0)

    def test_only_etfs(self):
        self.assertTrue(tp.is_etf(etf(), None))
        self.assertFalse(tp.is_etf(etf(type_="EQUITY"), None))
        self.assertTrue(tp.is_etf({**etf(), "type": None}, {"type": "ETF"}))  # eski kayıtta tür yok
        self.assertFalse(tp.is_etf({**etf(), "type": None}, {"type": "EQUITY"}))
        self.assertFalse(tp.maybe_etf({**etf("BOND:b1"), "bond": {}}))


class TestMessages(unittest.TestCase):
    def test_single_etf(self):
        items = tp.etf_items(etf(), info([("2026-03-02", 0.31, "2026-03-06")]), "2026-03-06")
        payload = tp.build_payload(items, [], "2026-03-06", test=False, override=False)
        self.assertEqual(payload["title"], "AAA temettüsü bugün ödeniyor")
        self.assertEqual(payload["body"], "~$12,40 net · 50 adet")
        self.assertEqual(payload["tag"], "temettu-2026-03-06")
        test = tp.build_payload(items, [], "2026-03-06", test=True, override=False)  # o gün elle deneme
        self.assertEqual(test["title"], "Deneme bildirimi")
        self.assertEqual(test["body"], "AAA temettüsü bugün ödeniyor · ~$12,40 net · 50 adet")

    def test_coupon_maturity_and_weekend_texts(self):
        coupon = tp.build_payload(tp.bond_items(TL_BOND, "TRT27", "2026-03-18"), [], "2026-03-18", False, False)
        self.assertEqual(coupon["title"], "TRT27 kuponu bugün ödeniyor")
        self.assertEqual(coupon["body"], "₺12.500,00 brüt kupon")
        maturity = tp.build_payload(tp.bond_items(TL_BOND, "TRT27", "2027-09-15"), [], "2027-09-15", False, False)
        self.assertEqual(maturity["title"], "TRT27 vadesi bugün doluyor")
        self.assertEqual(maturity["body"], "Anapara ₺100.000,00 + son kupon ₺12.500,00 hesaba geçer")
        monday = tp.build_payload(tp.bond_items(EUROBOND, "EB30", "2028-01-17"), [], "2028-01-17", False, False)
        self.assertEqual(monday["title"], "EB30 kuponu bugün ödeniyor")
        self.assertEqual(monday["body"], "$65,00 brüt kupon · asıl gün 15 Oca Cumartesi")

    def test_several_payments_one_notification(self):
        day = "2026-03-18"
        items = tp.etf_items(etf(), info([("2026-03-12", 0.31, day)]), day) + tp.bond_items(TL_BOND, "TRT27", day)
        payload = tp.build_payload(items, [], day, False, False)
        self.assertEqual(payload["title"], "Bugün 2 ödeme var")
        self.assertEqual(payload["body"], "AAA ~$12,40 · TRT27 kupon ₺12.500,00")
        dated = tp.build_payload(items, [], day, True, True)
        self.assertEqual(dated["title"], "Deneme · 18 Mart 2026 bildirimi")
        self.assertEqual(dated["body"], "O gün 2 ödeme var · AAA ~$12,40 · TRT27 kupon ₺12.500,00")

    def test_nothing_today(self):
        self.assertIsNone(tp.build_payload([], [], "2026-03-19", test=False, override=False))
        nxt = tp.upcoming([etf()], {"AAA": info([("2026-04-01", 0.3, "2026-04-06")])}, [TL_BOND], "2026-03-19")
        self.assertEqual(nxt, ["AAA 6 Nis", "TRT27 kupon 16 Eyl"])
        payload = tp.build_payload([], nxt, "2026-03-19", test=True, override=False)
        self.assertEqual(payload["title"], "Deneme bildirimi")
        self.assertEqual(payload["body"], "Bugün ödeme yok. Sıradaki: AAA 6 Nis · TRT27 kupon 16 Eyl")
        last = tp.upcoming([], {}, [TL_BOND], "2027-03-18")  # vade günü kupon + anapara: "vade" yazılır
        self.assertEqual(last, ["TRT27 vade 15 Eyl"])
        dated = tp.build_payload(tp.bond_items(TL_BOND, "TRT27", "2027-03-17"), [], "2027-03-17", True, True)
        self.assertEqual(dated["title"], "Deneme · 17 Mart 2027 bildirimi")
        self.assertEqual(dated["body"], "TRT27 kuponu ödeniyor · ₺12.500,00 brüt kupon")

    def test_no_emoji_or_isin_in_texts(self):
        day = "2027-09-15"
        items = tp.bond_items(TL_BOND, "TRT27", day) + tp.bond_items({**EUROBOND, "maturity": day}, "EB27", day)
        for test, override in ((False, False), (True, False), (True, True)):
            p = tp.build_payload(items, [], day, test, override)
            text = p["title"] + p["body"]
            self.assertFalse(re.search(r"[\U0001F300-\U0001FAFF☀-➿]", text), text)
            self.assertNotIn("TRT000000T00", text)
            self.assertNotIn("XS0000000000", text)


# ------------------------------------------------------------------ gönderim (uçtan uca, sahte sunucuyla)

def b64d(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def b64e(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


class TestFetch(unittest.TestCase):
    def test_etf_without_dividends_is_not_incomplete(self):
        data = {"GLD": {"divs": [], "source": "yahoo"}, "VIG": {"divs": [1], "source": "yahoo"}}
        self.assertEqual(tp.incomplete(["GLD", "VIG", "MGV"], data), ["VIG", "MGV"])

    def test_missing_symbols_are_asked_again_with_new_address(self):
        good, guess = {"divs": [1], "source": "stockanalysis"}, {"divs": [2], "source": "yahoo"}
        answers = [{"VIG": guess}, RuntimeError("yanıt yok"), {"MGV": good, "VIG": guess}, {"VIG": good}]
        asked = []

        def batch(symbols, no):
            asked.append((list(symbols), no))
            a = answers.pop(0)
            if isinstance(a, Exception):
                raise a
            return a
        with mock.patch.object(tp, "fetch_batch", side_effect=batch), mock.patch.object(tp.time, "sleep"):
            data = tp.fetch_dividends(["MGV", "VIG"])
        self.assertEqual(data, {"MGV": good, "VIG": good})
        self.assertEqual(asked, [(["MGV", "VIG"], 0), (["MGV", "VIG"], 1), (["MGV", "VIG"], 2), (["VIG"], 3)])


@unittest.skipUnless(HAVE_PUSH, "pywebpush kurulu değil")
class TestSend(unittest.TestCase):
    def setUp(self):
        self.vapid = ec.generate_private_key(ec.SECP256R1())  # yalnızca bu test için; gerçek anahtar kullanılmaz
        pem = self.vapid.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                       serialization.NoEncryption()).decode()
        self.device = ec.generate_private_key(ec.SECP256R1())
        self.auth = os.urandom(16)
        self.received = []
        received = self.received

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                status = 410 if self.path.startswith("/gone") else 201
                received.append({"path": self.path, "body": body, "status": status, "ttl": self.headers.get("TTL"),
                                 "encoding": self.headers.get("Content-Encoding"),
                                 "auth": self.headers.get("Authorization")})
                self.send_response(status)
                self.send_header("Content-Length", "0")
                self.end_headers()

            def log_message(self, *args):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.origin = f"http://127.0.0.1:{self.server.server_port}"
        keys = {"p256dh": b64e(self.device.public_key().public_bytes(serialization.Encoding.X962,
                                                                     serialization.PublicFormat.UncompressedPoint)),
                "auth": b64e(self.auth)}
        self.subs = [{"user_id": "u1", "endpoint": f"{self.origin}/ok/1",
                      "subscription": {"endpoint": f"{self.origin}/ok/1", "expirationTime": None, "keys": keys}},
                     {"user_id": "u1", "endpoint": f"{self.origin}/gone/2",
                      "subscription": {"endpoint": f"{self.origin}/gone/2", "expirationTime": None, "keys": keys}}]
        self.holdings = [etf(), etf("ZZZ", type_="EQUITY"), {**etf("BOND:b1"), "bond": {"id": "b1"}}]
        self.dividends = {"AAA": info([("2026-03-12", 0.31, "2026-03-18")])}
        self.calls = []
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        # GitHub secret'ı satır sonlarını "\n" olarak taşıyabilir; betik bunu çözer.
        self.env = {"SUPABASE_URL": "https://example.invalid", "SUPABASE_SERVICE_ROLE_KEY": "test-anahtari",
                    "VAPID_PRIVATE_KEY": pem.replace("\n", "\\n"), "NO_PROXY": "127.0.0.1,localhost", "MOD": "otomatik",
                    "TARIH": ""}

    def fake_supabase(self, method, table, params):
        self.calls.append((method, table, params))
        if method == "DELETE":
            return []
        # Bozuk kayıtlar: biri eksik alanlı (sessizce atlanır), biri geçersiz tarihli (okunamadı sayılır).
        broken = {"id": "b9", "currency": "TRY", "nominal": 1000, "paid": 990, "buyDate": "2026-01-01",
                  "issueDate": "2026-01-01", "maturity": "2029-02-30", "couponRate": 10}
        return {"temettu_push_subscriptions": self.subs,
                "temettu_state": [{"user_id": "u1", "state": {"holdings": self.holdings}}],
                "portfolio_state": [{"user_id": "u1", "bonds": [TL_BOND, {"bozuk": True}, broken]}]}[table]

    def run_main(self, now, fetch=None, **env):
        out = io.StringIO()
        with mock.patch.dict(os.environ, {**self.env, **env}), \
                mock.patch.object(tp, "now_tr", return_value=now), \
                mock.patch.object(tp, "supabase", side_effect=self.fake_supabase), \
                mock.patch.object(tp, "fetch_dividends", side_effect=fetch or (lambda symbols: {
                    s: self.dividends[s] for s in symbols if s in self.dividends})) as fetched, \
                mock.patch.object(tp, "FLAG", self.tmp / "temettu-push.flag"), \
                contextlib.redirect_stdout(out):
            code = tp.main()
        self.fetched = fetched
        return code, out.getvalue()

    def test_payment_day_end_to_end(self):
        code, out = self.run_main(dt.datetime(2026, 3, 18, 9, 30, tzinfo=tp.TR))
        self.assertEqual(code, 0)
        self.fetched.assert_called_once_with(["AAA"])  # hisse ve tahvil kalemi için veri istenmez
        ok = [r for r in self.received if r["path"] == "/ok/1"]
        self.assertEqual(len(ok), 1)
        self.assertEqual((ok[0]["ttl"], ok[0]["encoding"]), ("43200", "aes128gcm"))

        # Cihazın anahtarıyla çözülen bildirim: ETF temettüsü ve tahvil kuponu tek bildirimde.
        payload = json.loads(http_ece.decrypt(ok[0]["body"], private_key=self.device, auth_secret=self.auth,
                                              version="aes128gcm").decode("utf-8"))
        self.assertEqual(payload["title"], "Bugün 2 ödeme var")
        self.assertEqual(payload["body"], "AAA ~$12,40 · TRT27 kupon ₺12.500,00")
        self.assertEqual(payload["tag"], "temettu-2026-03-18")

        # VAPID imzası bu anahtarla atılmış, push servisinin adresine (aud) ve noreply adresine (sub) yazılmış.
        token, key = re.fullmatch(r"vapid t=([^,]+),\s*k=(.+)", ok[0]["auth"]).groups()
        head, claims_b64, sig = token.split(".")
        public = self.vapid.public_key()
        self.assertEqual(b64d(key), public.public_bytes(serialization.Encoding.X962,
                                                         serialization.PublicFormat.UncompressedPoint))
        raw = b64d(sig)
        public.verify(encode_dss_signature(int.from_bytes(raw[:32], "big"), int.from_bytes(raw[32:], "big")),
                      f"{head}.{claims_b64}".encode(), ec.ECDSA(hashes.SHA256()))
        claims = json.loads(b64d(claims_b64))
        self.assertEqual((claims["aud"], claims["sub"]), (self.origin, tp.VAPID_SUBJECT))

        # Süresi dolmuş cihaz (410) hesaptan silinir; gün işlendi işareti yazılır.
        self.assertIn(("DELETE", "temettu_push_subscriptions", {"endpoint": f"eq.{self.origin}/gone/2"}), self.calls)
        self.assertEqual((self.tmp / "temettu-push.flag").read_text(encoding="utf-8"), "2026-03-18")
        self.assertIn("1 bildirim gönderildi, 0 hata, 1 süresi dolmuş abonelik silindi", out)
        self.assertIn("1 kayıt okunamadı", out)  # bozuk tahvil kaydı diğerlerini engellemez

        # Depo herkese açık: çıktıda sembol, ISIN, tutar ya da kullanıcı yok.
        for secret in ("AAA", "ZZZ", "TRT", "XS0", "$", "₺", "12,40", "12.500", "u1", "example.invalid", "127.0.0.1"):
            self.assertNotIn(secret, out)

    def test_quiet_day_marks_done_without_sending(self):
        code, out = self.run_main(dt.datetime(2026, 3, 19, 9, 5, tzinfo=tp.TR))
        self.assertEqual((code, self.received), (0, []))
        self.assertTrue((self.tmp / "temettu-push.flag").exists())
        self.assertIn("0 ödeme", out)

    def test_waits_until_nine(self):
        with mock.patch.object(tp.time, "sleep") as sleep:
            code, _ = self.run_main(dt.datetime(2026, 3, 18, 7, 10, tzinfo=tp.TR))
        self.assertEqual(code, 0)
        sleep.assert_called_once_with(110 * 60)
        self.assertEqual(len([r for r in self.received if r["status"] == 201]), 1)

    def test_weekend_and_late_night_do_nothing(self):
        for now in (dt.datetime(2026, 3, 21, 9, 30, tzinfo=tp.TR), dt.datetime(2026, 3, 18, 0, 40, tzinfo=tp.TR)):
            code, _ = self.run_main(now)
            self.assertEqual(code, 0)
        self.assertEqual((self.calls, self.received), ([], []))
        self.assertFalse((self.tmp / "temettu-push.flag").exists())

    def test_data_failure_sends_nothing_and_leaves_day_open(self):
        def broken(symbols):
            raise RuntimeError("Temettü verisi alınamadı (TEMETTU fonksiyonu yanıt vermedi)")
        code, out = self.run_main(dt.datetime(2026, 3, 18, 9, 30, tzinfo=tp.TR), fetch=broken)
        self.assertEqual((code, self.received), (1, []))
        self.assertFalse((self.tmp / "temettu-push.flag").exists())  # yedek çalışma yeniden dener
        self.assertIn("Temettü verisi alınamadı", out)

    def test_missing_symbol_leaves_quiet_day_open(self):
        # Fonksiyon "tamam" der ama bir sembolün verisi yoktur ya da ödeme günü tahminidir: ödeme o sembolde olabilir.
        for lacking in ({}, {"AAA": {**self.dividends["AAA"], "source": "yahoo"}}):
            code, out = self.run_main(dt.datetime(2026, 3, 19, 9, 5, tzinfo=tp.TR), fetch=lambda symbols, d=lacking: d)
            self.assertEqual((code, self.received), (0, []))
            self.assertFalse((self.tmp / "temettu-push.flag").exists())
            self.assertIn("işlendi sayılmadı", out)

    def test_failed_device_is_retried(self):
        results = {"/ok/1": [0, 503, 201], "/gone/2": [410]}

        def fake_push(subscription, payload, key_path):
            return results["/" + "/".join(subscription["endpoint"].split("/")[-2:])].pop(0)
        with mock.patch.object(tp, "push", side_effect=fake_push), mock.patch.object(tp.time, "sleep") as sleep:
            code, out = self.run_main(dt.datetime(2026, 3, 18, 9, 5, tzinfo=tp.TR))
        self.assertEqual(code, 0)
        self.assertEqual([c.args[0] for c in sleep.call_args_list], [5, 20])  # 410 yeniden denenmez
        self.assertIn("1 bildirim gönderildi, 0 hata, 1 süresi dolmuş", out)

    def test_manual_test_with_date(self):
        code, _ = self.run_main(dt.datetime(2026, 12, 10, 14, 0, tzinfo=tp.TR), MOD="deneme", TARIH="2027-03-17")
        self.assertEqual(code, 0)
        ok = [r for r in self.received if r["path"] == "/ok/1"]
        payload = json.loads(http_ece.decrypt(ok[0]["body"], private_key=self.device, auth_secret=self.auth,
                                              version="aes128gcm").decode("utf-8"))
        self.assertEqual(payload["title"], "Deneme · 17 Mart 2027 bildirimi")
        self.assertEqual(payload["body"], "TRT27 kuponu ödeniyor · ₺12.500,00 brüt kupon")
        self.assertFalse((self.tmp / "temettu-push.flag").exists())  # deneme işaret bırakmaz

    def test_manual_test_without_payment_shows_next(self):
        code, _ = self.run_main(dt.datetime(2026, 3, 19, 22, 0, tzinfo=tp.TR), MOD="deneme")
        self.assertEqual(code, 0)
        ok = [r for r in self.received if r["path"] == "/ok/1"]
        payload = json.loads(http_ece.decrypt(ok[0]["body"], private_key=self.device, auth_secret=self.auth,
                                              version="aes128gcm").decode("utf-8"))
        self.assertEqual(payload["body"], "Bugün ödeme yok. Sıradaki: TRT27 kupon 16 Eyl")

    def test_missing_secret(self):
        code, out = self.run_main(dt.datetime(2026, 3, 18, 9, 30, tzinfo=tp.TR), VAPID_PRIVATE_KEY="")
        self.assertEqual((code, self.calls), (1, []))
        self.assertIn("Eksik ayar: VAPID_PRIVATE_KEY", out)


# ------------------------------------------------------------------ sitenin kendi koduyla aynı mı? (Node)

NODE = shutil.which("node")


@unittest.skipUnless(NODE, "node yok")
class TestSameAsSite(unittest.TestCase):
    """Kupon günleri, ödemeler, adet ve temettü olayları app.js'teki fonksiyonlarla aynı sonucu vermeli."""

    def test_matches_app_js(self):
        src = (ROOT / "app.js").read_text(encoding="utf-8")

        def fn(name):
            return re.search(rf"^function {name}\(.*?^\}}$", src, re.M | re.S).group(0)

        def const(name):
            return re.search(rf"^const {name} = .*;$", src, re.M).group(0)

        bonds = [
            TL_BOND, {**TL_BOND, "couponCount": None}, {**TL_BOND, "issueDate": "2025-09-10", "couponCount": None},
            # 365 gün / 2 dönem = 182,5: Math.round 183 verir (Python round 182 verirdi)
            {**TL_BOND, "issueDate": "2025-01-01", "maturity": "2026-01-01", "buyDate": "2025-02-01", "couponCount": None},
            {**TL_BOND, "issueDate": "2024-02-28", "maturity": "2029-02-21", "couponCount": None, "buyDate": "2026-05-05"},
            {**TL_BOND, "issueDate": None, "couponCount": None},
            EUROBOND, {**EUROBOND, "issueDate": None}, {**EUROBOND, "maturity": "2031-08-31", "issueDate": "2021-08-31"},
            {**EUROBOND, "currency": "EUR", "maturity": "2029-11-30", "issueDate": None, "buyDate": "2026-06-01"},
            {**TL_BOND, "coupons": [{"date": "2026-03-19", "amount": 11875}, {"date": "2026-09-16", "amount": 11900}]},
            {**TL_BOND, "sale": {"date": "2026-08-01", "amount": 99000}}, {**TL_BOND, "couponRate": 0},
        ]
        regular = [(f"2025-{m:02d}-03", 0.25 + m / 100, f"2025-{m:02d}-08") for m in range(1, 13)]
        special = regular[:6] + [("2025-07-03", 2.5, "2025-07-08")] + regular[7:]
        infos = [
            info(regular),
            info([("2025-11-03", 0.3, None), ("2025-12-03", 0.31, None)], lag=4, next_ex="2025-12-03",
                 next_pay="2025-12-09"),
            info([("2025-11-03", 0.3, None), ("2025-12-03", 0.31, None)], lag=21),
            info(regular, next_ex="2026-01-05", next_pay="2026-01-09"),
            info(special, next_ex="2026-01-05", next_pay=None),
        ]
        logs = [{"log": [{"d": "2025-01-02", "q": 5}, {"d": "2025-06-01", "q": 7.5}, {"d": "2025-09-01", "q": 0}]}]
        qty = [[logs[0], d] for d in ("2024-12-31", "2025-01-02", "2025-05-31", "2025-06-01", "2025-12-31")]
        cases = {"bonds": bonds, "etfs": [{"h": {"symbol": f"S{i}"}, "info": x} for i, x in enumerate(infos)], "qty": qty}

        harness = "\n".join([
            const("DAY"), const("addDays"), const("ISO_D"), const("daysBetween"), fn("addMonthsIso"),
            fn("couponDates"), fn("bondFlows"), fn("qtyAt"), fn("markSpecials"), fn("events"),
            "const cache = { data: {} };",
            "const cases = JSON.parse(require('fs').readFileSync(0, 'utf8'));",
            "process.stdout.write(JSON.stringify({",
            "  bonds: cases.bonds.map((b) => ({ dates: couponDates(b),",
            "    flows: bondFlows(b).filter((f) => f.kind !== 'satis').map((f) => [f.date, f.kind, f.amount]) })),",
            "  etfs: cases.etfs.map((c) => { cache.data[c.h.symbol] = c.info;",
            "    return events(c.h).map((e) => [e.ex, e.amt, e.pay, e.payKnown, !!e.estAmt]); }),",
            "  qty: cases.qty.map(([h, iso]) => qtyAt(h, iso)),",
            "}));",
        ])
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)
        (tmp / "harness.cjs").write_text(harness, encoding="utf-8")
        js = json.loads(subprocess.run([NODE, str(tmp / "harness.cjs")], input=json.dumps(cases), text=True,
                                       capture_output=True, check=True, encoding="utf-8").stdout)

        for b, site in zip(bonds, js["bonds"]):
            self.assertEqual(tp.coupon_dates(b), site["dates"])
            mine = [(f["date"], f["kind"], f["amount"]) for f in tp.bond_payments(b)]
            self.assertEqual(len(mine), len(site["flows"]))
            for (d1, k1, a1), (d2, k2, a2) in zip(mine, site["flows"]):
                self.assertEqual((d1, k1), (d2, k2))
                self.assertAlmostEqual(a1, a2, places=9)
        for x, site in zip(infos, js["etfs"]):
            mine = [[e["ex"], e["amt"], e["pay"], e["pay_known"], bool(e.get("est_amt"))] for e in tp.dividend_events(x)]
            self.assertEqual(mine, site)
        self.assertEqual([tp.qty_at(h, d) for h, d in qty], js["qty"])


if __name__ == "__main__":
    unittest.main()
