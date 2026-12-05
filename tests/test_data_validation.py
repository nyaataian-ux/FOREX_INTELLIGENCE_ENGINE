"""Unit tests for closed-candle enforcement, OHLC sanity, stale checks, and symbol mapping."""

from __future__ import annotations

import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from config import MarketSettings
from core.types import Candle, TickData
from data.validation import validate_and_filter_candles, validate_tick_freshness


class TestDataValidation(unittest.TestCase):
    def test_excludes_incomplete_forming_candle(self) -> None:
        now = datetime(2026, 4, 15, 14, 25, 0, tzinfo=timezone.utc)
        closed_bar = Candle(
            symbol="EURUSD",
            timeframe="H1",
            time_utc=datetime(2026, 4, 15, 13, 0, 0, tzinfo=timezone.utc),
            open=1.0800,
            high=1.0820,
            low=1.0790,
            close=1.0810,
            tick_volume=100,
        )
        forming_bar = Candle(
            symbol="EURUSD",
            timeframe="H1",
            time_utc=datetime(2026, 4, 15, 14, 0, 0, tzinfo=timezone.utc),
            open=1.0810,
            high=1.0815,
            low=1.0805,
            close=1.0812,
            tick_volume=42,
        )
        rep = validate_and_filter_candles([closed_bar, forming_bar], "H1", now)
        self.assertEqual(len(rep.valid_closed_candles), 1)
        self.assertEqual(rep.excluded_incomplete_count, 1)
        self.assertEqual(rep.valid_closed_candles[0].time_utc, closed_bar.time_utc)
        self.assertFalse(rep.is_stale)

    def test_rejects_corrupt_ohlc_and_deduplicates(self) -> None:
        now = datetime(2026, 4, 15, 15, 5, 0, tzinfo=timezone.utc)
        good = Candle("EURUSD", "H1", datetime(2026, 4, 15, 13, 0, tzinfo=timezone.utc), 1.08, 1.09, 1.07, 1.085, 100)
        dup = Candle("EURUSD", "H1", datetime(2026, 4, 15, 13, 0, tzinfo=timezone.utc), 1.08, 1.09, 1.07, 1.086, 110)
        bad_high = Candle("EURUSD", "H1", datetime(2026, 4, 15, 14, 0, tzinfo=timezone.utc), 1.08, 1.07, 1.06, 1.085, 100)
        bad_nan = Candle("EURUSD", "H1", datetime(2026, 4, 15, 12, 0, tzinfo=timezone.utc), float("nan"), 1.09, 1.07, 1.08, 100)

        rep = validate_and_filter_candles([good, dup, bad_high, bad_nan], "H1", now)
        self.assertEqual(len(rep.valid_closed_candles), 1)
        self.assertEqual(rep.rejected_corrupt_count, 2)
        self.assertEqual(rep.duplicates_removed, 1)

    def test_stale_candle_and_tick_detection(self) -> None:
        now = datetime(2026, 4, 15, 18, 0, 0, tzinfo=timezone.utc)
        old_bar = Candle("EURUSD", "H1", datetime(2026, 4, 15, 10, 0, tzinfo=timezone.utc), 1.08, 1.09, 1.07, 1.085, 100)
        rep = validate_and_filter_candles([old_bar], "H1", now, stale_max_seconds=180)
        self.assertTrue(rep.is_stale)

        stale_tick = TickData("EURUSD", 1.0849, 1.0851, 1.0850, 20, 2.0, now - timedelta(seconds=300))
        ok, age, _ = validate_tick_freshness(stale_tick, now, stale_max_seconds=180)
        self.assertFalse(ok)
        self.assertGreater(age, 180)

    def test_symbol_suffix_mapping(self) -> None:
        mkt = MarketSettings(symbol_suffix=".m")
        self.assertEqual(mkt.resolve_broker_symbol("EURUSD"), "EURUSD.m")
        self.assertEqual(mkt.resolve_canonical_symbol("EURUSD.m"), "EURUSD")


if __name__ == "__main__":
    unittest.main()
