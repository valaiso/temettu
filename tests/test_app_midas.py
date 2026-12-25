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


RECORD_FNS = ["qtyAt", "lastAt", "logFromTrades", "heldFrom", "lowestQ", "poolCost", "midasTrades", "oldTables", "midasRecord"]


@unittest.skipUnless(NODE, "node yok")
class TestMidasRecord(unittest.TestCase):
    """Midas ETF'sinin kaydı okunan emirlerden ve pozisyon tablosu okumalarından kurulur; eşitlemeler art arda çalıştırılır."""

    PX = [["2026-11-16", 34.5], ["2026-12-15", 33.1], ["2026-12-18", 32.9], ["2026-12-21", 33.0], ["2027-01-05", 36.0], ["2027-02-01", 37.0]]
    BUY = tx("2026-12-15", "AL", 0.4, 33)
    # Önceki sürümün kaydı (obs yok): 3,6 adet okunmamış alış, 0,4 okunmuş; Midas'ta 4 adet, ortalama 33,9.
    OLD = {"symbol": "SCHD", "name": "SCHD", "market": "US", "type": "ETF", "src": "midas", "posOnly": True,
           "log": [{"d": "2026-11-16", "q": 3.6}, {"d": "2026-12-15", "q": 4}],
           "trades": [{"d": "2026-11-16", "q": 3.6, "p": 34, "f": 0}, {"d": "2026-12-15", "q": 0.4, "p": 33, "f": 0}]}
    HELD = ("2026-12-16", [BUY], (4, 33.9))

    def sync(self, old, *steps):
        """steps: (tablo günü, işlemler, tablodaki (adet, ortalama) ya da None[, saat][, boş tablo]). Her adım iki kez çalışır: ikincisi
        kaydı değiştirmemeli."""
        cases = [{"day": s[0], "rows": s[1], "p": s[2] and {"units": s[2][0], "avgCost": s[2][1]},
                  "secs": s[3] if len(s) > 3 else None, "empty": len(s) > 4 and s[4]} for s in steps]
        res = run_app(RECORD_FNS, ["r6", "EPS", "sumQ", "txSecs", "stable", "sameData"],
                      "let old = cases.old ?? undefined; const out = [];\n"
                      "for (const c of cases.steps) { const run = (o) => midasRecord('SCHD', { name: 'SCHD', px: cases.px }, c.rows, c.p,"
                      " { day: c.day, secs: c.secs, empty: c.empty }, o);"
                      " old = JSON.parse(JSON.stringify(run(old))); out.push({ h: old, stable: sameData(old, run(old)) }); }\n"
                      "process.stdout.write(JSON.stringify(out));", {"old": old, "steps": cases, "px": self.PX})
        self.assertTrue(all(r["stable"] for r in res), res)
        return [r["h"] for r in res]

    def last(self, *steps):
        return self.sync(self.OLD, self.HELD, *steps)[-1]

    def trades(self, h):
        return [(t["d"][2:], round(t["q"], 5)) for t in h["trades"]]

    def qty(self, h, day):
        return next((e["q"] for e in reversed(h["log"]) if e["d"] <= day), 0)

    LOT, READ = ("26-11-16", 3.6), ("26-12-15", 0.4)

    # ---- Okunmamış alışların açılış kaydı ----
    def test_old_record_keeps_its_first_day_and_cost(self):
        (h,) = self.sync(self.OLD, self.HELD)
        self.assertEqual((self.trades(h), h["log"], h["posOnly"]), ([self.LOT, self.READ], self.OLD["log"], True))
        self.assertAlmostEqual(h["trades"][0]["p"], 34, places=6)

    def test_unread_lot_cost_uses_average_cost_not_sale_price(self):
        # Okunmamış eski alış 5 @ 20, okunan alış 10 @ 30, okunan satış 5 @ 40: Midas'ta 10 adet, ortalama 26,67.
        rows = [tx("2026-10-01", "AL", 10, 30), tx("2026-11-01", "SAT", 5, 40)]
        (h,) = self.sync({"log": [{"d": "2026-09-01", "q": 1}]}, ("2026-12-18", rows, (10, 400 / 15)))
        self.assertEqual(self.trades(h)[0], ("26-09-01", 5))
        self.assertAlmostEqual(h["trades"][0]["p"], 20, places=6)

    def test_partly_sold_unread_position_has_one_lot(self):
        # 5 adet okunmamış alış @30,55; 3'ü satıldı (okundu), 2'si duruyor.
        manual, sale = {"log": [{"d": "2026-11-16", "q": 5}]}, tx("2026-12-01", "SAT", 3, 32)
        (h,) = self.sync(manual, ("2026-12-18", [sale], (2, 30.55)))
        self.assertEqual(self.trades(h), [("26-11-16", 5), ("26-12-01", -3)])
        self.assertAlmostEqual(h["trades"][0]["p"], 30.55)
        (early,) = self.sync(manual, ("2026-11-30", [sale], (5, 30.55)))  # tablo satıştan önce okunmuş
        self.assertEqual(self.trades(early), self.trades(h))

    def test_more_units_in_orders_than_in_the_first_table_is_a_warning(self):
        (h,) = self.sync(None, ("2026-12-18", [tx("2026-12-01", "AL", 3, 32)], (2, 32)))
        self.assertEqual((h["midasUnits"], self.trades(h)), (2, [("26-12-01", 3)]))

    def test_fully_read_orders_need_no_lot(self):
        rows = [tx("2026-10-16", "AL", 0.5, 30), tx("2026-11-02", "SAT", 0.2, 31)]
        (h,) = self.sync(None, ("2026-12-18", rows, (0.3, 30)))
        self.assertEqual([t["q"] for t in h["trades"]], [0.5, -0.2])
        self.assertNotIn("posOnly", h)
        self.assertNotIn("midasUnits", h)

    def test_position_only_and_manual_first_day(self):
        manual = {"symbol": "SCHD", "name": "SCHD", "market": "US", "log": [{"d": "2026-11-20", "q": 3}]}
        (h,) = self.sync(manual, ("2026-12-18", [], (4, 33.9)))
        self.assertEqual((self.trades(h), h["src"], h["posOnly"]), ([("26-11-20", 4)], "midas", True))
        (new,) = self.sync(None, ("2026-12-18", [], (4, 33.9)))
        self.assertEqual(self.trades(new), [("26-12-18", 4)])

    # ---- Satış ----
    def test_read_sale_larger_than_read_buys(self):
        # Gerçek durum: 3,555483 adet eski alış okunmamış; 15 Ara'da 0,4358 alınıp 16 Ara'da hepsi satıldı.
        rows = [tx("2026-12-15", "AL", 0.435757575, 33), tx("2026-12-16", "SAT", 3.991240438, 32.86)]
        old = {**self.OLD, "trades": [{"d": "2026-11-16", "q": 3.555483, "p": 34.56, "f": 0}, {"d": "2026-12-15", "q": 0.435757575, "p": 33, "f": 0},
                                      {"d": "2026-12-16", "q": -3.991240438, "p": 32.86, "f": 0}]}
        for h in self.sync(old, ("2026-12-18", rows, None), ("2027-01-05", rows, None)):
            self.assertEqual([{k: v for k, v in t.items() if k != "k"} for t in h["trades"]], old["trades"])
            self.assertEqual((h["log"][-1], h["posOnly"]), ({"d": "2026-12-16", "q": 0}, True))
        h = self.sync(old, ("2026-12-18", rows, None), ("2027-01-05", rows, (2, 36.1)))[-1]
        self.assertEqual(self.trades(h)[2:], [("26-12-16", -3.99124), ("27-01-05", 2)])

    def test_vanished_position_is_sold_on_the_table_day(self):
        sold, later = self.sync(self.OLD, self.HELD, ("2026-12-18", [self.BUY], None), ("2027-01-05", [self.BUY], None))[1:]
        self.assertEqual(self.trades(sold), [self.LOT, self.READ, ("26-12-18", -4)])
        self.assertEqual((sold["trades"][2]["p"], sold["log"][-1]["q"]), (32.9, 0))
        self.assertEqual(later, sold)
        # Fiyat bilinmiyorsa ya da tablo bütünüyle boşsa beklenir; tablodan sonraki alışa dokunulmaz.
        (empty,) = self.sync(self.OLD, ("2026-12-18", [self.BUY], None, None, True))
        self.assertEqual(self.trades(empty), [self.LOT, self.READ])
        (bought,) = self.sync(None, ("2026-12-18", [{**tx("2026-12-18", "AL", 1, 33), "time": "17:40"}], None, 12 * 3600))
        self.assertEqual(self.trades(bought), [("26-12-18", 1)])

    def test_unread_partial_sale_does_not_shrink_the_past(self):
        h = self.last(("2026-12-18", [self.BUY], (2, 33.9)))
        self.assertEqual(self.trades(h), [self.LOT, self.READ, ("26-12-18", -2)])
        h = self.last(("2026-12-18", [self.BUY], (2, 33.9)), ("2026-12-18", [self.BUY, tx("2026-12-17", "SAT", 2, 33)], (2, 33.9)))
        self.assertEqual(self.trades(h), [self.LOT, self.READ, ("26-12-17", -2)])

    def test_old_record_already_shrunk_by_an_unread_sale_recovers(self):
        shrunk = {**self.OLD, "trades": [{"d": "2026-11-16", "q": 1.6, "p": 34.1, "f": 0}, self.OLD["trades"][1]]}
        (h,) = self.sync(shrunk, ("2026-12-18", [self.BUY, tx("2026-12-16", "SAT", 2, 33)], (2, 33.9)))
        self.assertEqual(self.trades(h), [self.LOT, self.READ, ("26-12-16", -2)])

    # ---- Satılıp yeniden alma: eski dönem değişmez ----
    def assert_old_period(self, h, *rest, end="26-12-18", price=None):
        self.assertEqual(self.trades(h), [self.LOT, self.READ, (end, -4), *rest])
        self.assertAlmostEqual(h["trades"][0]["p"], 34, places=6)
        if price:
            self.assertEqual(h["trades"][2]["p"], price)

    def test_rebuy_seen_only_in_the_table(self):
        gone = ("2026-12-18", [self.BUY], None)
        back = self.last(gone, ("2027-01-05", [self.BUY], (2, 36.1)))
        self.assert_old_period(back, ("27-01-05", 2))
        self.assertEqual((back["trades"][3]["p"], back["posOnly"]), (36.1, True))
        self.assert_old_period(self.last(gone, ("2027-01-05", [self.BUY], (2, 36.1)), ("2027-02-01", [self.BUY], None)), ("27-01-05", 2), ("27-02-01", -2))
        # Kullanıcının kartta seçtiği yeniden alış günü korunur
        back["trades"][3]["d"] = "2026-12-28"
        (h,) = self.sync(back, ("2027-02-01", [self.BUY], (2.5, 36.3)))
        self.assert_old_period(h, ("26-12-28", 2), ("27-02-01", 0.5))
        # Satış emri okunmuş, yeniden alış okunmamışsa da
        rows = [self.BUY, tx("2026-12-17", "SAT", 4, 32.5)]
        h = self.last(("2027-01-05", rows, (2, 36)))
        for day, want in (("2026-12-28", "26-12-28"), ("2026-12-01", "26-12-17")):
            h["trades"][3]["d"] = day
            self.assert_old_period(self.sync(h, ("2027-01-06", rows, (2, 36)))[0], (want, 2), end="26-12-17")

    def test_orders_read_late_in_any_order(self):
        gone, rebuy, sale = ("2026-12-18", [self.BUY], None), tx("2027-01-04", "AL", 2, 36), tx("2026-12-17", "SAT", 4, 32.5)
        table = (2, 36)
        for steps in ([gone, ("2026-12-18", [self.BUY, rebuy], None), ("2027-01-05", [self.BUY, rebuy], table)],
                      [gone, ("2027-01-05", [self.BUY], table), ("2027-01-06", [self.BUY, rebuy], table)],
                      [gone, ("2027-01-05", [self.BUY, rebuy], table)]):
            h = self.last(*steps)
            self.assert_old_period(h, ("27-01-04", 2))
            self.assertNotIn("posOnly", h)
            self.assert_old_period(self.sync(h, ("2027-01-07", [self.BUY, sale, rebuy], table))[0], ("27-01-04", 2), end="26-12-17", price=32.5)

    def test_sale_and_rebuy_between_two_tables(self):
        rebuy, sale = tx("2026-12-21", "AL", 2, 33), tx("2026-12-17", "SAT", 4, 32.5)
        self.assert_old_period(self.last(("2026-12-22", [self.BUY, rebuy], (2, 33))), ("26-12-21", 2), end="26-12-21")  # satış okunmadı
        self.assert_old_period(self.last(("2027-01-05", [self.BUY], (2, 36))), ("27-01-05", 2), end="27-01-05")  # ikisi de okunmadı
        self.assert_old_period(self.last(("2027-01-05", [self.BUY, sale], (2, 36))), ("27-01-05", 2), end="26-12-17")  # alış okunmadı
        h = self.last(("2026-12-22", [self.BUY, rebuy], (2, 33)), ("2026-12-22", [self.BUY, sale, rebuy], (2, 33)))
        self.assert_old_period(h, ("26-12-21", 2), end="26-12-17", price=32.5)

    def test_rebuy_read_while_the_table_misses_the_etf(self):
        h = self.last(("2026-12-18", [self.BUY, tx("2026-12-21", "AL", 2, 33)], None))
        self.assert_old_period(h, ("26-12-21", 2))

    def test_buy_and_full_sale_between_two_tables(self):
        extra = tx("2026-12-17", "AL", 0.5, 33)
        h = self.last(("2026-12-18", [self.BUY, extra], None))
        self.assertEqual(self.trades(h), [self.LOT, self.READ, ("26-12-17", 0.5), ("26-12-18", -4.5)])

    def test_same_day_buy_and_sale_after_an_incomplete_table(self):
        buy, sale = {**tx("2026-12-18", "AL", 2, 33), "time": "17:40"}, {**tx("2026-12-18", "SAT", 6, 33), "time": "18:10"}
        noon = 12 * 3600
        want = [self.LOT, self.READ, ("26-12-18", 2), ("26-12-18", -6)]
        self.assertEqual(self.trades(self.last(("2026-12-18", [self.BUY, buy, sale], None, 20 * 3600))), want)
        self.assertEqual(self.trades(self.last(("2026-12-18", [self.BUY], None, 20 * 3600), ("2026-12-21", [self.BUY, buy, sale], None))), want)
        self.assertEqual(self.qty(self.last(("2026-12-18", [self.BUY], None, noon), ("2026-12-21", [self.BUY, buy, sale], None)), "2026-12-17"), 4)

    def test_table_read_before_the_sale_on_the_same_day(self):
        sale = {**tx("2026-12-18", "SAT", 4, 32.9), "time": "17:45"}
        for row in (sale, {**sale, "time": ""}):
            for h in self.sync(self.OLD, self.HELD, ("2026-12-18", [self.BUY, row], (4, 33.9), 12 * 3600), ("2026-12-21", [self.BUY, row], None))[1:]:
                self.assert_old_period(h)
            self.assert_old_period(self.last(("2026-12-18", [self.BUY, row], (2, 33), 18 * 3600)), ("26-12-18", 2))  # aynı gün yeniden alınmış

    def test_many_small_orders_leave_no_rounding_residue(self):
        buys = [tx(f"2026-10-{i + 1:02d}", "AL", 0.123456789 + i / 7e6, 30) for i in range(30)]
        sale = tx("2026-12-17", "SAT", round(sum(b["units"] for b in buys), 9), 33)
        h = self.sync(None, ("2026-12-16", buys, (sale["units"], 30)), ("2027-01-05", [*buys, sale], (2, 36)))[-1]
        self.assertEqual((h["log"][-2]["q"], self.trades(h)[-1]), (0, ("27-01-05", 2)))

    # ---- Eksik okunan tablo ----
    def test_same_position_back_in_the_table_was_never_sold(self):
        gone = ("2026-12-18", [self.BUY], None)
        self.assertEqual(self.trades(self.last(gone, ("2026-12-21", [self.BUY], (4, 33.9)))), [self.LOT, self.READ])
        # Bu arada küçük bir alış: önce okunmamış, sonra okunmuş; tarihi satılmış sayılan günden önce de olabilir.
        avg = (4 * 33.9 + 0.1 * 33) / 4.1
        unread = self.last(gone, ("2026-12-23", [self.BUY], (4.1, avg)))
        self.assertEqual(self.trades(unread), [self.LOT, self.READ, ("26-12-23", 0.1)])
        for day in ("2026-12-21", "2026-12-17"):
            drip = tx(day, "AL", 0.1, 33)
            want = [self.LOT, self.READ, (day[2:], 0.1)]
            self.assertEqual(self.trades(self.sync(unread, ("2026-12-24", [self.BUY, drip], (4.1, avg)))[0]), want)
            self.assertEqual(self.trades(self.last(gone, ("2026-12-23", [self.BUY, drip], (4.1, avg)))), want)

    def test_sale_read_after_an_incomplete_table(self):
        gone, part = ("2026-12-18", [self.BUY], None), tx("2026-12-22", "SAT", 1, 33)
        for steps in ([gone, ("2026-12-18", [self.BUY, part], None)], [gone, ("2026-12-23", [self.BUY, part], (3, 33.9))]):
            self.assertEqual(self.trades(self.last(*steps)), [self.LOT, self.READ, ("26-12-22", -1)])

    def test_unusable_table_row_keeps_the_record(self):
        for h in self.sync(self.OLD, self.HELD, ("2026-12-21", [self.BUY], (4, 0)), ("2026-12-22", [self.BUY], None, None, True))[1:]:
            self.assertEqual(self.trades(h), [self.LOT, self.READ])

    # ---- Düzeltmeler ----
    def test_corrected_rows_are_followed(self):
        rebuy = tx("2027-01-04", "AL", 2, 36)
        h = self.last(("2026-12-18", [self.BUY], None), ("2027-01-05", [self.BUY, rebuy], (2, 36)), ("2027-01-06", [{**self.BUY, "price": 33.5}, rebuy], (2, 36)))
        self.assertEqual((self.trades(h), h["trades"][1]["p"]), ([self.LOT, self.READ, ("26-12-18", -4), ("27-01-04", 2)], 33.5))

    def test_split_converts_the_held_period(self):
        # 2'ye 1 bölünme: Yahoo eski temettüleri de bölünmeye göre düzeltir, bu yüzden geçmiş adetler de çevrilir; maliyet aynı kalır.
        h = self.last(("2027-01-05", [self.BUY], (8, 16.95)))
        self.assertEqual((self.qty(h, "2026-12-01"), self.qty(h, "2026-12-16")), (7.2, 8))
        self.assertAlmostEqual(sum(t["q"] * t["p"] for t in h["trades"]), 135.6, places=4)
        h["trades"][0]["d"] = "2026-11-10"  # kullanıcının seçtiği gün sonraki okumada da kalır
        sold = self.sync(h, ("2027-02-01", [self.BUY, tx("2027-01-20", "SAT", 4, 18)], (4, 16.95)))[0]
        self.assertEqual(self.trades(sold), [("26-11-10", 7.2), ("26-12-15", 0.8), ("27-01-20", -4)])
        self.assertAlmostEqual(sold["trades"][0]["p"], 17, places=4)

    def test_partial_sale_is_not_mistaken_for_a_rebuy_of_the_same_size(self):
        buy = tx("2027-01-04", "AL", 2, 36)
        rows, avg = [self.BUY, buy], (4 * 33.9 + 72) / 6
        h = self.last(("2027-01-05", rows, (6, avg)), ("2027-02-01", rows, (2, avg)))
        self.assertEqual(self.trades(h), [self.LOT, self.READ, ("27-01-04", 2), ("27-02-01", -4)])

    # ---- Uzun süre eşitleme ----
    def test_incomplete_table_long_after_a_rebuy(self):
        rebuy = tx("2027-01-04", "AL", 2, 33.2)
        rows, table = [self.BUY, rebuy], (2, 33.2)
        h = self.last(("2026-12-18", [self.BUY], None), *[(f"2027-01-{d:02d}", rows, table) for d in range(5, 20)], ("2027-01-20", rows, None), ("2027-01-21", rows, table))
        self.assert_old_period(h, ("27-01-04", 2))
        # Hiç elde yokken okunmuş ilk tablodan sonra alınan ETF de
        h = self.sync(None, ("2027-01-05", [rebuy], table), ("2027-01-20", [rebuy], None), ("2027-01-21", [rebuy], table))[-1]
        self.assertEqual(self.trades(h), [("27-01-04", 2)])
        h = self.sync(None, ("2027-01-05", [rebuy], None), ("2027-01-06", [rebuy], table))[-1]  # ilk tablo eksik
        self.assertEqual(self.trades(h), [("27-01-04", 2)])

    def test_readings_do_not_pile_up(self):
        rows = [tx("2026-12-15", "AL", 0.435757575, 33)]
        old = {**self.OLD, "trades": [{"d": "2026-11-16", "q": 3.555483, "p": 34, "f": 0}, {"d": "2026-12-15", "q": 0.435757575, "p": 33, "f": 0}]}
        first = ("2026-12-16", rows, (3.991241, 33.9))
        for units, count in ((3.9912, 1), (3.994441, 2)):  # tablo 4 haneye yuvarlanmış; okunmamış çok küçük alış
            days = self.sync(old, first, *[(f"2027-01-{d:02d}", rows, (units, 33.9)) for d in range(1, 29)])
            self.assertEqual((len(days[-1]["obs"]), days[-1]), (count, days[1]))

    # ---- Saati bilinmeyen, tablodan sonra yapılmış aynı gün işlemi ----
    def test_untimed_order_after_the_first_table_of_the_day(self):
        noon, day = 12 * 3600, "2026-12-21"
        first = (day, [self.BUY], (4, 33.9), noon)
        for order, table, want in ((tx(day, "AL", 1, 33), (5, 33.72), ("26-12-21", 1)), (tx(day, "SAT", 4, 33), None, ("26-12-21", -4)),
                                   (tx(day, "AL", 5, 33), (9, 33.4), ("26-12-21", 5))):
            h = self.sync(self.OLD, first, ("2027-01-05", [self.BUY, order], table))[-1]
            self.assertEqual(self.trades(h), [self.LOT, self.READ, want])
            self.assertNotIn("midasUnits", h)

    # ---- Fiyat ----
    def test_lot_price_is_not_taken_from_rounding_noise(self):
        rows = [tx("2026-12-15", "AL", 0.435757575, 33), tx("2026-12-16", "SAT", 3.991240438, 32.86), tx("2027-01-04", "AL", 1.123456789, 33.2)]
        old = {**self.OLD, "trades": [{"d": "2026-11-16", "q": 3.555483, "p": 32.5, "f": 0}, {"d": "2026-12-15", "q": 0.435757575, "p": 33, "f": 0}]}
        (h,) = self.sync(old, ("2027-01-05", rows, (1.123457, 33.2)))
        self.assertEqual((h["trades"][0]["p"], len(h["trades"])), (32.5, 4))
        # Okunmamış alışı da olan tam satış bölünme sanılmaz
        rows = [tx("2027-01-04", "SAT", 6.729755692, 36), tx("2027-01-05", "AL", 1.687998213, 36)]
        h = self.sync(self.OLD, self.HELD, ("2027-01-06", [self.BUY, *rows], (1.687998, 36)))[-1]
        self.assertEqual((self.qty(h, "2026-12-01"), min(t["p"] for t in h["trades"]) > 30), (3.6, True))

    def test_later_sale_does_not_erase_an_earlier_rebuy_at_another_cost(self):
        rows = [self.BUY, tx("2027-02-01", "SAT", 4, 41)]
        h = self.last(("2026-12-18", [self.BUY], None), ("2027-01-05", [self.BUY], (4, 40)), ("2027-02-02", rows, None))
        self.assert_old_period(h, ("27-01-05", 4), ("27-02-01", -4))

    def test_sale_slightly_larger_than_known_leaves_nothing(self):
        rows = [self.BUY, tx("2026-12-21", "SAT", 4.003, 33), tx("2027-01-04", "AL", 2, 36)]
        h = self.last(("2027-01-05", rows, (2, 36)), ("2027-02-01", [*rows, tx("2027-01-20", "SAT", 2, 37)], None))
        self.assertEqual(h["log"][-1]["q"], 0)
        self.assertAlmostEqual(sum(t["q"] for t in h["trades"]), 0, places=6)

    # ---- Önceki sürümün kaydı ----
    def test_old_position_only_records(self):
        lot = {"d": "2026-11-16", "q": 4, "p": 34, "f": 0}
        held = {**self.OLD, "log": [{"d": "2026-11-16", "q": 4}], "trades": [lot]}
        sold = {**held, "log": [*held["log"], {"d": "2026-12-18", "q": 0}], "trades": [lot, {"d": "2026-12-18", "q": -4, "p": 32.9, "f": 0}]}
        want = [("26-11-16", 4), ("26-12-18", -4), ("27-01-05", 2)]
        self.assertEqual(self.trades(self.sync(sold, ("2026-12-21", [], None), ("2027-01-05", [], (2, 36)))[-1]), want)
        self.assertEqual(self.trades(self.sync(sold, ("2027-01-05", [], (2, 36)))[-1]), want)
        # Eski emirler sonradan okunursa bilinen adedin üstüne eklenmez
        rows = [tx("2026-12-01", "AL", 1, 34), tx("2026-12-17", "SAT", 4, 33)]
        h = self.sync(held, ("2026-12-18", [], None), ("2026-12-21", rows, None))[-1]
        self.assertEqual(self.trades(h), [("26-11-16", 3), ("26-12-01", 1), ("26-12-17", -4)])


@unittest.skipUnless(NODE, "node yok")
class TestBondProjection(unittest.TestCase):
    def test_coupons_are_certain(self):
        body = ("const today = () => '2026-06-01', qtyAt = () => 2, events = () => cases;"
                "process.stdout.write(JSON.stringify(bondProjection({}).map((p) => [p.pay, p.cash, p.est])));")
        got = run_app(["bondProjection"], ["addYears"], body, [
            {"pay": "2026-05-15", "amt": 30}, {"pay": "2026-11-15", "amt": 30}, {"pay": "2027-05-15", "amt": 30}, {"pay": "2027-11-15", "amt": 30}])
        self.assertEqual(got, [["2026-11-15", 60, False], ["2027-05-15", 60, False]])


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
