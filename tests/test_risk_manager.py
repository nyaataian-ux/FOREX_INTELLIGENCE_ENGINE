"""Unit tests for independent broker-aware RiskManager."""

from __future__ import annotations

import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from config import AppConfig
from core.mt5_client import MockBrokerClient
from core.types import AccountMode, PositionInfo, SignalAction, TickData
from data.market_data import MarketDataService
from data.persistence import AuditRepository
from intelligence.fusion import fuse_signals
from intelligence.ml_model import MLAssessment
from risk.risk_manager import RiskManager, floor_to_step
from tests.helpers import make_trending_candles


def _dummy_ml() -> MLAssessment:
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
        meaning_note="Directional",
    )


class TestRiskManager(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmpdir.name) / "test.db"
        self.cfg = AppConfig()
        self.now = datetime(2026, 4, 15, 14, 20, tzinfo=timezone.utc)  # Inside 06-21 UTC session
        self.broker = MockBrokerClient(
            market_settings=self.cfg.market,
            account_mode=AccountMode.DEMO,
            initial_balance=10000.0,
            now_utc=self.now,
        )
        self.broker.connect()
        candles = make_trending_candles(
            "EURUSD", "H1", count=200, direction=1, step_pips=2.0,
            start_utc=self.now - timedelta(hours=200)
        )
        self.broker.set_custom_candles("EURUSD", "H1", candles)
        last_close = candles[-1].close
        self.broker.set_custom_tick(
            "EURUSD",
            TickData("EURUSD", last_close - 0.00005, last_close + 0.00005, last_close, 10, 1.0, self.now),
        )
        self.repo = AuditRepository(self.db_path)
        self.mkt = MarketDataService(self.broker, self.repo, self.cfg.market)
        self.snap = self.mkt.fetch_snapshot("EURUSD", "H1", now_utc=self.now)
        self.signal = fuse_signals(
            "EURUSD",
            "EURUSD",
            "H1",
            self.snap.candle_report.valid_closed_candles,
            self.snap.tick,
            self.snap.metadata.digits,
            self.snap.metadata.pip_size,
            _dummy_ml(),
            None,
            self.cfg,
            generated_at_utc=self.now,
        )
        self.repo.save_signal(self.signal)
        self.risk_mgr = RiskManager(self.cfg, self.broker, self.repo)

    def tearDown(self) -> None:
        self.tmpdir.cleanup()

    def test_floor_to_step_rounding(self) -> None:
        self.assertEqual(floor_to_step(0.189, 0.01), 0.18)
        self.assertEqual(floor_to_step(0.009, 0.01), 0.0)

    def test_approves_valid_demo_trade_with_broker_aware_sizing(self) -> None:
        acct = self.broker.get_account_info()
        decision = self.risk_mgr.evaluate(self.signal, self.snap, acct, [], now_utc=self.now)
        self.assertTrue(decision.approved, f"Unexpected rejections: {decision.rejection_reasons}")
        self.assertGreaterEqual(decision.suggested_volume, 0.01)
        self.assertLessEqual(decision.risk_pct_of_equity, 0.51)

    def test_rejects_non_demo_account(self) -> None:
        self.broker.set_account_mode(AccountMode.REAL)
        acct = self.broker.get_account_info()
        decision = self.risk_mgr.evaluate(self.signal, self.snap, acct, [], now_utc=self.now)
        self.assertFalse(decision.approved)
        self.assertTrue(any("Non-DEMO" in r for r in decision.rejection_reasons))

    def test_rejects_when_kill_switch_active(self) -> None:
        self.repo.activate_kill_switch("Manual test halt")
        acct = self.broker.get_account_info()
        decision = self.risk_mgr.evaluate(self.signal, self.snap, acct, [], now_utc=self.now)
        self.assertFalse(decision.approved)
        self.assertTrue(any("kill switch" in r.lower() for r in decision.rejection_reasons))

    def test_rejects_oversized_spread_and_outside_session(self) -> None:
        wide_tick = TickData("EURUSD", 1.0800, 1.0805, 1.0802, 50, 5.0, self.now)
        self.broker.set_custom_tick("EURUSD", wide_tick)
        snap_wide = self.mkt.fetch_snapshot("EURUSD", "H1", now_utc=self.now)
        off_hour = datetime(2026, 4, 15, 2, 0, tzinfo=timezone.utc)
        acct = self.broker.get_account_info()
        decision = self.risk_mgr.evaluate(self.signal, snap_wide, acct, [], now_utc=off_hour)
        self.assertFalse(decision.approved)
        self.assertTrue(any("Spread" in r for r in decision.rejection_reasons))
        self.assertTrue(any("session" in r.lower() for r in decision.rejection_reasons))

    def test_rejects_correlated_exposure_and_small_balance_oversize(self) -> None:
        # 2 open USD-short positions (long EURUSD & long GBPUSD -> USD=-2)
        open_pos = [
            PositionInfo(1, "EURUSD", "EURUSD", SignalAction.BUY, 0.05, 1.08, 1.081, 1.07, 1.10, 5.0, 0.0, 0.0, 1, "", self.now),
            PositionInfo(2, "GBPUSD", "GBPUSD", SignalAction.BUY, 0.05, 1.26, 1.261, 1.25, 1.28, 5.0, 0.0, 0.0, 1, "", self.now),
        ]
        acct = self.broker.get_account_info()
        decision = self.risk_mgr.evaluate(self.signal, self.snap, acct, open_pos, now_utc=self.now)
        self.assertFalse(decision.approved)
        self.assertTrue(any("Correlated exposure" in r for r in decision.rejection_reasons))

        # Tiny balance ($200) -> 0.5% risk is $1 -> < 0.01 lot min -> MUST reject rather than oversize
        self.broker.set_equity(200.0)
        acct_small = self.broker.get_account_info()
        decision_small = self.risk_mgr.evaluate(self.signal, self.snap, acct_small, [], now_utc=self.now)
        self.assertFalse(decision_small.approved)
        self.assertTrue(any("below broker minimum" in r for r in decision_small.rejection_reasons))


if __name__ == "__main__":
    unittest.main()
