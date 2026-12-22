"""app.js: Midas ETF'lerinin işlemlerden kurulması ve yıl eki (Node ile, app.js'teki fonksiyonların kendisi çalıştırılır).

Çalıştır: python -m unittest discover -s tests
"""
from __future__ import annotations

import json
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
NODE = shutil.which("node")


def run_app(names: list[str], consts: list[str], body: str, cases) -> dict:
    src = (ROOT / "app.js").read_text(encoding="utf-8")
    fns = [re.search(rf"^function {n}\(.*?^\}}$", src, re.M | re.S).group(0) for n in names]
    cs = [re.search(rf"^const {n} = .*;$", src, re.M).group(0) for n in consts]
    harness = "\n".join([*cs, *fns, "const cases = JSON.parse(require('fs').readFileSync(0, 'utf8'));", body])
    tmp = Path(tempfile.mkdtemp())
    try:
        (tmp / "harness.cjs").write_text(harness, encoding="utf-8")
        out = subprocess.run([NODE, str(tmp / "harness.cjs")], input=json.dumps(cases), text=True,
                             capture_output=True, check=True, encoding="utf-8").stdout
    finally:
        shutil.rmtree(tmp, True)
    return json.loads(out)


def tx(date, kind, units, price):
    return {"date": date, "type": kind, "units": units, "price": price, "currency": "USD", "code": "SCHD"}


@unittest.skipUnless(NODE, "node yok")
class TestMidasHolding(unittest.TestCase):
    def build(self, cases):
        return run_app(["lastAt", "logFromTrades", "openLotPrice", "midasHolding"], ["r6", "txSecs"],
                       "process.stdout.write(JSON.stringify(cases.map((c) => "
                       "midasHolding('SCHD', c.info, c.rows, c.p, c.capDay, c.since, c.openPrice))));", cases)

    def test_sale_larger_than_read_buys_adds_unread_lot(self):
        # Gerçek durum: 3,555483 adet eski alış Midas işlemlerinde yok; 15 Ara'da 0,4358 alınıp 16 Ara'da hepsi satıldı.
        # Pozisyon kapandığı için Midas pozisyon tablosunda da yok.
        rows = [tx("2026-12-15", "AL", 0.435757575, 33), tx("2026-12-16", "SAT", 3.991240438, 32.86)]
        px = [["2026-12-12", 32.5], ["2026-12-15", 33.1], ["2026-12-16", 32.9]]
        base = {"rows": rows, "p": None, "capDay": "2026-12-18", "info": {"name": "SCHD", "px": px}}
        h_close, h_prev, h_early = self.build([
            {**base, "since": "2026-12-15", "openPrice": None},
            {**base, "since": "2026-12-15", "openPrice": 30.25},
            {**base, "since": "2025-03-03", "openPrice": None},
        ])
        lot = h_close["trades"][0]
        self.assertEqual(lot["d"], "2026-12-15")
        self.assertAlmostEqual(lot["q"], 3.555483, places=5)  # logFromTrades gibi adım adım yuvarlanır; son adet tam 0 çıkar
        self.assertEqual(lot["p"], 33.1)  # o günün kapanışı
        self.assertTrue(h_close["posOnly"])
        self.assertAlmostEqual(sum(t["q"] for t in h_close["trades"]), 0, places=5)
        self.assertEqual(h_close["log"][-1], {"d": "2026-12-16", "q": 0})
        self.assertAlmostEqual(max(e["q"] for e in h_close["log"]), 3.99124, places=5)

        self.assertEqual(h_prev["trades"][0]["p"], 30.25)  # önceki açılış kaydının fiyatı korunur
        self.assertEqual(h_early["trades"][0]["d"], "2025-03-03")  # kullanıcının seçtiği ilk alış günü
        self.assertEqual(h_early["trades"][0]["p"], 32.5)  # kapanış geçmişi o günden önce başlıyorsa ilk kapanış

    def test_no_oversell_keeps_trades(self):
        rows = [tx("2026-10-16", "AL", 0.5, 30), tx("2026-11-02", "SAT", 0.2, 31)]
        (h,) = self.build([{"rows": rows, "p": {"units": 0.3, "avgCost": 30}, "capDay": "2026-12-18",
                            "since": None, "openPrice": None, "info": {"px": []}}])
        self.assertEqual([t["q"] for t in h["trades"]], [0.5, -0.2])
        self.assertNotIn("posOnly", h)
        self.assertNotIn("midasUnits", h)

    def test_unread_lot_cost_uses_average_cost_not_sale_price(self):
        # Okunmamış eski alış 5 @ 20, okunan alış 10 @ 30, okunan satış 5 @ 40. Ortalama maliyetle satış toplam maliyetin
        # 1/3'ünü düşer: Midas'ta 10 adet, ortalama 26,67. Eski lotun fiyatı 20 çıkmalı (satış fiyatıyla hesap 33,33 veriyordu).
        rows = [tx("2026-10-01", "AL", 10, 30), tx("2026-11-01", "SAT", 5, 40)]
        (h,) = self.build([{"rows": rows, "p": {"units": 10, "avgCost": 400 / 15}, "capDay": "2026-12-18",
                            "since": "2026-09-01", "openPrice": None, "info": {"px": []}}])
        lot = h["trades"][0]
        self.assertEqual((lot["d"], lot["q"]), ("2026-09-01", 5))
        self.assertAlmostEqual(lot["p"], 20, places=6)
        self.assertTrue(h["posOnly"])


    def test_partly_sold_unread_position_has_one_stable_lot(self):
        # 5 adet okunmamış alış @30,55; 3'ü satıldı (okundu), 2'si duruyor: tek açılış kaydı, her okumada aynı fiyat.
        case = {"rows": [tx("2026-12-01", "SAT", 3, 32)], "p": {"units": 2, "avgCost": 30.55}, "capDay": "2026-12-18",
                "since": "2026-11-16", "openPrice": None, "info": {"px": [["2026-11-16", 28]]}}
        (h,) = self.build([case])
        self.assertEqual([t["q"] for t in h["trades"]], [5, -3])
        self.assertAlmostEqual(h["trades"][0]["p"], 30.55)
        (again,) = self.build([{**case, "openPrice": h["trades"][0]["p"]}])
        self.assertEqual(again, h)
        self.assertNotIn("midasUnits", h)
        # Pozisyon satıştan önce okunduysa da tek kayıt; işlemler Midas'takinden fazlaysa uyarı.
        early, more = self.build([{**case, "p": {"units": 5, "avgCost": 30.55}, "capDay": "2026-11-30"},
                                  {**case, "rows": [tx("2026-12-01", "AL", 3, 32)]}])
        self.assertEqual([t["q"] for t in early["trades"]], [5, -3])
        self.assertAlmostEqual(early["trades"][0]["p"], 30.55)
        self.assertEqual((more["midasUnits"], len(more["trades"])), (2, 1))


@unittest.skipUnless(NODE, "node yok")
class TestOnlyKnownTrades(unittest.TestCase):
    """Satılıp tablodan düşen ETF: okunan işlemlerde yenilik yoksa elimizdeki kayıt korunur."""

    def test_known_and_changed_rows(self):
        buy = tx("2026-12-15", "AL", 0.4358, 33)
        h = {"posOnly": True, "trades": [{"d": "2026-11-16", "q": 3.5, "p": 34.56, "f": 0}, {"d": "2026-12-15", "q": 0.4358, "p": 33, "f": 0},
                                         {"d": "2026-12-18", "q": -3.9358, "p": 32.9, "f": 0}]}
        sale = tx("2026-12-16", "SAT", 3.9358, 32.86)
        got = run_app(["onlyKnownTrades"], [], "process.stdout.write(JSON.stringify(cases.map((c) => onlyKnownTrades(c.h, c.rows))));", [
            {"h": h, "rows": [buy]},                                   # yenilik yok
            {"h": {**h, "trades": h["trades"][:2]}, "rows": [buy]},    # henüz satılmış sayılmamış
            {"h": h, "rows": [buy, sale]},                             # satış emri okundu
            {"h": h, "rows": [{**buy, "price": 34}]},                  # işlem düzeltildi
            {"h": h, "rows": []},                                      # işlem silindi
        ])
        self.assertEqual(got, [True, True, False, False, False])


@unittest.skipUnless(NODE, "node yok")
class TestCloseUnlisted(unittest.TestCase):
    """Midas'ta artık görünmeyen (satış emri okunmamış) ETF pozisyon tablosunun okunduğu gün satılmış sayılır."""

    def run_cases(self, cases):
        return run_app(["qtyAt", "lastAt", "logFromTrades", "closeUnlisted"], ["r6"],
                       "const cache = { data: {} };\n"
                       "process.stdout.write(JSON.stringify(cases.map((c) => { cache.data[c.h.symbol] = c.info;"
                       " const once = closeUnlisted(c.h, c.capDay); const twice = closeUnlisted(once, c.capDay);"
                       " return { once, same: once === c.h, stable: twice === once }; })));", cases)

    def test_sold_position_closes_on_capture_day_and_keeps_history(self):
        vig = {"symbol": "VIG", "src": "midas", "posOnly": True, "log": [{"d": "2026-11-16", "q": 0.1}],
               "trades": [{"d": "2026-11-16", "q": 0.1, "p": 245.5, "f": 0}]}
        px = [["2026-12-17", 241.0], ["2026-12-18", 242.4]]
        (r,) = self.run_cases([{"h": vig, "capDay": "2026-12-18", "info": {"px": px, "price": 243}}])
        self.assertFalse(r["same"])
        self.assertTrue(r["stable"])  # ikinci kez satış eklenmez
        self.assertEqual(r["once"]["trades"][-1], {"d": "2026-12-18", "q": -0.1, "p": 242.4, "f": 0})
        self.assertEqual(r["once"]["log"], [{"d": "2026-11-16", "q": 0.1}, {"d": "2026-12-18", "q": 0}])
        self.assertTrue(r["once"]["posOnly"])  # ilk alış tarihi ve fiyatı korunur

    def test_unit_warning_is_dropped_when_sold(self):
        h = {"symbol": "VIG", "src": "midas", "midasUnits": 6, "log": [{"d": "2026-11-16", "q": 10}],
             "trades": [{"d": "2026-11-16", "q": 10, "p": 245.5, "f": 0}]}
        (r,) = self.run_cases([{"h": h, "capDay": "2026-12-18", "info": {"px": [["2026-12-18", 242.4]]}}])
        self.assertNotIn("midasUnits", r["once"])

    def test_already_closed_or_later_trade_is_left_alone(self):
        closed = {"symbol": "SCHD", "src": "midas", "log": [{"d": "2026-12-15", "q": 1}, {"d": "2026-12-16", "q": 0}],
                  "trades": [{"d": "2026-12-15", "q": 1, "p": 33, "f": 0}, {"d": "2026-12-16", "q": -1, "p": 32, "f": 0}]}
        later = {"symbol": "QQQ", "src": "midas", "log": [{"d": "2026-12-19", "q": 0.5}],
                 "trades": [{"d": "2026-12-19", "q": 0.5, "p": 600, "f": 0}]}
        no_price = {"symbol": "SPY", "src": "midas", "log": [{"d": "2026-10-16", "q": 0.01}],
                    "trades": [{"d": "2026-10-16", "q": 0.01, "p": 700, "f": 0}]}
        res = self.run_cases([
            {"h": closed, "capDay": "2026-12-18", "info": {"px": [["2026-12-18", 33]]}},
            {"h": later, "capDay": "2026-12-18", "info": {"px": [["2026-12-18", 610]]}},
            {"h": no_price, "capDay": "2026-12-18", "info": {}},
        ])
        self.assertEqual([r["same"] for r in res], [True, True, True])


@unittest.skipUnless(NODE, "node yok")
class TestLastCycle(unittest.TestCase):
    """ABD kaleminde son bir yıllık ödeme döngüsü: ex-tarihi erkene kayınca geçen yılın aynı ödemesi ikinci kez sayılmaz."""

    def cycle(self, cases):
        return run_app(["lastCycle"], ["DAY", "addDays", "addYears", "daysBetween"],
                       "process.stdout.write(JSON.stringify(cases.map((exs) => lastCycle({ market: 'US' },"
                       " exs.map((ex) => ({ ex, amt: 1 })), '9999-12-31').map((e) => e.ex))));", cases)

    def test_earlier_ex_date_does_not_add_fifth_quarter(self):
        quarterly = ["2025-03-20", "2025-06-20", "2025-09-22", "2025-12-29", "2026-03-19", "2026-06-18",
                     "2026-09-21", "2026-12-12"]
        monthly = [f"2026-{m:02d}-01" for m in range(1, 13)]
        semi = ["2025-06-10", "2025-12-30", "2026-06-09", "2026-12-14"]
        q, m, s = self.cycle([quarterly, monthly, semi])
        self.assertEqual(q, ["2026-03-19", "2026-06-18", "2026-09-21", "2026-12-12"])
        self.assertEqual(len(m), 12)  # aylık ödemede komşu aylar atılmaz
        self.assertEqual(s, ["2026-06-09", "2026-12-14"])


    def test_bist_instalments(self):
        body = ("process.stdout.write(JSON.stringify(cases.map((c) => lastCycle({ market: 'TR' },"
                " c.exs.map((ex) => ({ ex, amt: 1 })), '9999-12-31', c.t).map((e) => e.ex))));")
        two = ["2023-11-24", "2024-09-02", "2025-05-20", "2026-04-13", "2026-08-13"]
        got = run_app(["lastCycle", "paysPerYear"], ["DAY", "addDays", "addYears", "daysBetween"], body, [
            {"exs": two, "t": "2026-12-22"},                               # bu yıl iki taksite geçti
            {"exs": two, "t": "2027-01-02"},
            {"exs": [*two, "2027-04-12"], "t": "2027-04-20"},              # ikinci taksit yine beklenir
            {"exs": ["2024-05-10", "2024-11-12", "2025-05-12", "2026-05-14"], "t": "2026-06-01"},  # tek ödemeye indi
            {"exs": ["2025-05-12", "2025-10-01", "2026-05-14"], "t": "2026-12-22"},  # ikinci taksit bu yıl yapılmadı
        ])
        self.assertEqual(got, [two[-2:], two[-2:], ["2026-08-13", "2027-04-12"], ["2026-05-14"], ["2026-05-14"]])
        # Birbirine yakın taksitler: Mart'ınki ödendi, Nisan'ınki hâlâ beklenir.
        close2 = [f"{y}-{m}-10" for y in (2023, 2024, 2025) for m in ("03", "04")] + ["2026-03-10"]
        close3 = [f"{y}-{m}-10" for y in (2023, 2024, 2025) for m in ("04", "05", "06")] + ["2026-04-10"]
        got = run_app(["lastCycle", "paysPerYear"], ["DAY", "addDays", "addYears", "daysBetween"], body, [
            {"exs": close2, "t": "2026-03-15"}, {"exs": close3, "t": "2026-04-15"}])
        self.assertEqual(got, [["2025-04-10", "2026-03-10"], ["2025-05-10", "2025-06-10", "2026-04-10"]])


@unittest.skipUnless(NODE, "node yok")
class TestGrowthAndCompare(unittest.TestCase):
    def test_monthly_payer_with_11_and_13_payments(self):
        (g,) = run_app(["dividendYears", "dividendGrowth"], [],
                       "const today = () => '2026-12-22';\nprocess.stdout.write(JSON.stringify(cases.map((evs) => dividendGrowth(dividendYears(evs), 1))));",
                       [[{"ex": f"{y}-{m:02d}-02", "amt": a} for y, n, a in ((2023, 12, .25), (2024, 11, .26), (2025, 12, .268)) for m in range(1, n + 1)]
                        + [{"ex": "2025-12-31", "amt": .268}]])
        self.assertAlmostEqual(g, (0.268 / 0.26 - 1) * 100, places=6)

    def test_field_order_does_not_matter(self):
        got = run_app([], ["stable", "sameData"], "process.stdout.write(JSON.stringify(cases.map(([a, b]) => sameData(a, b))));", [
            [[{"symbol": "X", "log": [{"d": "2026-01-01", "q": 1}]}], [{"log": [{"q": 1, "d": "2026-01-01"}], "symbol": "X"}]],
            [[{"symbol": "X", "q": 1}], [{"symbol": "X", "q": 2}]],
            [[1, 2], [2, 1]],
        ])
        self.assertEqual(got, [True, False, False])


@unittest.skipUnless(NODE, "node yok")
class TestYearSuffix(unittest.TestCase):
    def test_year_in(self):
        years = [2024, 2025, 2026, 2027, 2028, 2029, 2030, 2040, 2050, 2060, 2100]
        got = run_app(["yearIn"], [], "process.stdout.write(JSON.stringify(cases.map(yearIn)));", years)
        self.assertEqual(got, ["2024'te", "2025'te", "2026'da", "2027'de", "2028'de", "2029'da", "2030'da",
                               "2040'ta", "2050'de", "2060'ta", "2100'de"])


if __name__ == "__main__":
    unittest.main()
