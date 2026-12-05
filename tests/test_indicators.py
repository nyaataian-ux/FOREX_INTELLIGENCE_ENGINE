"""Unit tests for causal technical indicators (EMA, RSI, MACD, ATR, Bollinger Bands, ADX)."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from intelligence.indicators import adx, atr, bollinger_bands, ema, macd, rsi, sma
from tests.helpers import make_trending_candles


class TestIndicators(unittest.TestCase):
    def test_sma_and_ema_exact_values(self) -> None:
        vals = [1.0, 2.0, 3.0, 4.0, 5.0]
        s = sma(vals, 3)
        self.assertIsNone(s[0])
        self.assertIsNone(s[1])
        self.assertAlmostEqual(s[2], 2.0)
        self.assertAlmostEqual(s[3], 3.0)
        self.assertAlmostEqual(s[4], 4.0)

        e = ema(vals, 3)
        self.assertAlmostEqual(e[2], 2.0)  # SMA seed
        # alpha = 2/(3+1) = 0.5 -> e[3] = 0.5*4 + 0.5*2 = 3.0; e[4] = 0.5*5 + 0.5*3 = 4.0
        self.assertAlmostEqual(e[3], 3.0)
        self.assertAlmostEqual(e[4], 4.0)

    def test_rsi_bounds_and_directional_behavior(self) -> None:
        up = [1.0 + i * 0.01 for i in range(40)]
        r_up = rsi(up, 14)
        self.assertIsNone(r_up[13])
        self.assertIsNotNone(r_up[-1])
        self.assertGreater(r_up[-1], 90.0)
        self.assertLessEqual(r_up[-1], 100.0)

        dn = [2.0 - i * 0.01 for i in range(40)]
        r_dn = rsi(dn, 14)
        self.assertLess(r_dn[-1], 10.0)
        self.assertGreaterEqual(r_dn[-1], 0.0)

    def test_macd_atr_bb_adx_shapes_and_causality(self) -> None:
        candles = make_trending_candles(count=150, direction=1)
        closes = [c.close for c in candles]
        highs = [c.high for c in candles]
        lows = [c.low for c in candles]

        m_line, s_line, hist = macd(closes)
        self.assertIsNotNone(hist[-1])
        self.assertAlmostEqual(hist[-1], m_line[-1] - s_line[-1], places=10)

        a = atr(highs, lows, closes, 14)
        self.assertIsNotNone(a[-1])
        self.assertGreater(a[-1], 0.0)

        u, mid, l, w = bollinger_bands(closes, 20, 2.0)
        self.assertGreater(u[-1], mid[-1])
        self.assertLess(l[-1], mid[-1])
        self.assertGreater(w[-1], 0.0)

        adx_vals, pdi, mdi = adx(highs, lows, closes, 14)
        self.assertIsNotNone(adx_vals[-1])
        self.assertGreater(pdi[-1], mdi[-1])

        # Causality check: modifying future bars after index 100 must NOT change bar 100 values
        perturbed = list(closes)
        perturbed[120] = perturbed[120] * 1.5
        r_orig = rsi(closes, 14)[100]
        r_pert = rsi(perturbed, 14)[100]
        self.assertEqual(r_orig, r_pert)


if __name__ == "__main__":
    unittest.main()
