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
        return run_app(["lastAt", "logFromTrades", "midasHolding"], ["r6", "txSecs"],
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


@unittest.skipUnless(NODE, "node yok")
class TestYearSuffix(unittest.TestCase):
    def test_year_in(self):
        years = [2024, 2025, 2026, 2027, 2028, 2029, 2030, 2040, 2050, 2060, 2100]
        got = run_app(["yearIn"], [], "process.stdout.write(JSON.stringify(cases.map(yearIn)));", years)
        self.assertEqual(got, ["2024'te", "2025'te", "2026'da", "2027'de", "2028'de", "2029'da", "2030'da",
                               "2040'ta", "2050'de", "2060'ta", "2100'de"])


if __name__ == "__main__":
    unittest.main()
