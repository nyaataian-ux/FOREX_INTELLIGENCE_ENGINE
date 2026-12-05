"""Unit tests for signal fusion, technical rationale, HOLD abstention, and news blackout."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from config import AppConfig
from core.types import MarketRegime, MLAssessment, SignalAction, TickData
from data.news_adapter import TimestampedNewsAdapter
from intelligence.fusion import fuse_signals
from tests.helpers import make_ranging_candles, make_trending_candles


def _no_ml() -> MLAssessment:
    return MLAssessment(
        available=False,
        model_version="untrained",
        feature_schema_version="v1.0.0",
        prob_up=None,
        prob_down=None,
        uncertainty_entropy=None,
        data_sufficient=True,
        sample_count=200,
        calibration_method="none",
        brier_score_val=None,
        meaning_note="Calibrated directional probability (not profit probability).",
    )


class TestSignalFusion(unittest.TestCase):
    def test_bullish_trend_produces_buy_with_rationale_and_repro_hash(self) -> None:
        cfg = AppConfig()
        candles = make_trending_candles(count=200, direction=1, step_pips=2.0)
        last_close = candles[-1].close
        tick = TickData("EURUSD", last_close - 0.00005, last_close + 0.00005, last_close, 10, 1.0, candles[-1].time_utc)
        sig = fuse_signals(
            canonical_symbol="EURUSD",
            broker_symbol="EURUSD",
            timeframe="H1",
            candles=candles,
            tick=tick,
            digits=5,
            pip_size=0.0001,
            ml_assessment=_no_ml(),
            news_assessment=None,
            config=cfg,
        )
        self.assertEqual(sig.action, SignalAction.BUY)
        self.assertEqual(sig.regime.regime, MarketRegime.TRENDING_BULL)
        self.assertIsNotNone(sig.stop_loss)
        self.assertIsNotNone(sig.take_profit)
        self.assertGreater(len(sig.technical_rationale), 0)
        self.assertTrue(sig.reproducibility_hash)

    def test_ranging_market_abstains_with_hold(self) -> None:
        cfg = AppConfig()
        candles = make_ranging_candles(count=200)
        last_close = candles[-1].close
        tick = TickData("EURUSD", last_close - 0.00005, last_close + 0.00005, last_close, 10, 1.0, candles[-1].time_utc)
        sig = fuse_signals(
            canonical_symbol="EURUSD",
            broker_symbol="EURUSD",
            timeframe="H1",
            candles=candles,
            tick=tick,
            digits=5,
            pip_size=0.0001,
            ml_assessment=_no_ml(),
            news_assessment=None,
            config=cfg,
        )
        self.assertEqual(sig.action, SignalAction.HOLD)
        self.assertGreater(len(sig.abstention_reasons), 0)

    def test_ml_contradiction_or_news_blackout_forces_hold(self) -> None:
        cfg = AppConfig()
        candles = make_trending_candles(count=200, direction=1, step_pips=2.0)
        last_close = candles[-1].close
        tick = TickData("EURUSD", last_close - 0.00005, last_close + 0.00005, last_close, 10, 1.0, candles[-1].time_utc)

        weak_ml = MLAssessment(
            available=True,
            model_version="v1",
            feature_schema_version="v1.0.0",
            prob_up=0.45,
            prob_down=0.55,
            uncertainty_entropy=0.99,
            data_sufficient=True,
            sample_count=200,
            calibration_method="sigmoid",
            brier_score_val=0.22,
            meaning_note="Directional prob",
        )
        sig_ml_block = fuse_signals(
            "EURUSD", "EURUSD", "H1", candles, tick, 5, 0.0001, weak_ml, None, cfg
        )
        self.assertEqual(sig_ml_block.action, SignalAction.HOLD)

        # News blackout test
        now = datetime(2026, 4, 15, 12, 30, tzinfo=timezone.utc)
        with tempfile.TemporaryDirectory() as tmpdir:
            feed = Path(tmpdir) / "news.json"
            feed.write_text(
                json.dumps(
                    {
                        "fetched_at_utc": now.isoformat(),
                        "events": [
                            {
                                "event_id": "nfp1",
                                "currency": "USD",
                                "title": "US CPI Release",
                                "impact": "HIGH",
                                "scheduled_utc": (now + timedelta(minutes=10)).isoformat(),
                                "source": "verified_calendar",
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            news = TimestampedNewsAdapter(feed_path=feed, blackout_minutes=30).evaluate_symbol(
                "EURUSD", now
            )
            self.assertTrue(news.active_blackout)
            sig_news = fuse_signals(
                "EURUSD", "EURUSD", "H1", candles, tick, 5, 0.0001, _no_ml(), news, cfg
            )
            self.assertEqual(sig_news.action, SignalAction.HOLD)


if __name__ == "__main__":
    unittest.main()
