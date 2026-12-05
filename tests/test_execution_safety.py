"""Unit tests for guarded DEMO-only order execution safety gates."""

from __future__ import annotations

import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from config import AppConfig
from core.mt5_client import MockBrokerClient
from core.types import AccountMode, OrderStatus, TickData
from data.market_data import MarketDataService
from data.persistence import AuditRepository
from execution.executor import DemoOrderExecutor
from intelligence.fusion import fuse_signals
from intelligence.ml_model import MLAssessment
from risk.risk_manager import RiskManager
from tests.helpers import make_trending_candles


def _no_ml() -> MLAssessment:
    return MLAssessment(
        False, "untrained", "v1.0.0", None, None, None, True, 200, "none", None, "Directional"
    )


class TestExecutionSafety(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.cfg = AppConfig()
        self.now = datetime(2026, 4, 15, 14, 20, tzinfo=timezone.utc)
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
        self.repo = AuditRepository(Path(self.tmpdir.name) / "exec.db")
        self.mkt = MarketDataService(self.broker, self.repo, self.cfg.market)
        self.snap = self.mkt.fetch_snapshot("EURUSD", "H1", now_utc=self.now)
        self.sig = fuse_signals(
            "EURUSD",
            "EURUSD",
            "H1",
            self.snap.candle_report.valid_closed_candles,
            self.snap.tick,
            self.snap.metadata.digits,
            self.snap.metadata.pip_size,
            _no_ml(),
            None,
            self.cfg,
            generated_at_utc=self.now,
        )
        self.repo.save_signal(self.sig)
        self.risk = RiskManager(self.cfg, self.broker, self.repo).evaluate(
            self.sig, self.snap, self.broker.get_account_info(), [], now_utc=self.now
        )
        self.executor = DemoOrderExecutor(self.cfg, self.broker, self.repo)

    def tearDown(self) -> None:
        self.tmpdir.cleanup()

    def test_execution_disabled_by_default_and_requires_confirmation(self) -> None:
        # Default execution_enabled=False
        res_default = self.executor.execute_demo_order(
            self.sig, self.risk, self.snap, user_confirmed=True, now_utc=self.now
        )
        self.assertEqual(res_default.status, OrderStatus.REJECTED_BY_SAFETY)

        # Enabled, but user_confirmed=False
        res_unconf = self.executor.execute_demo_order(
            self.sig,
            self.risk,
            self.snap,
            user_confirmed=False,
            execution_enabled_override=True,
            now_utc=self.now,
        )
        self.assertEqual(res_unconf.status, OrderStatus.REJECTED_BY_SAFETY)

    def test_refuses_real_account_even_if_enabled_and_confirmed(self) -> None:
        self.broker.set_account_mode(AccountMode.REAL)
        res = self.executor.execute_demo_order(
            self.sig,
            self.risk,
            self.snap,
            user_confirmed=True,
            execution_enabled_override=True,
            now_utc=self.now,
        )
        self.assertEqual(res.status, OrderStatus.REJECTED_BY_SAFETY)
        self.assertIn("DEMO", res.message)

    def test_automation_locked_until_acceptance_gate_passes(self) -> None:
        res = self.executor.execute_demo_order(
            self.sig,
            self.risk,
            self.snap,
            user_confirmed=True,
            execution_enabled_override=True,
            is_automated=True,
            now_utc=self.now,
        )
        self.assertEqual(res.status, OrderStatus.REJECTED_BY_SAFETY)
        self.assertIn("walk-forward", res.message.lower())

    def test_filled_and_uncertain_timeout_locks_further_orders(self) -> None:
        res_ok = self.executor.execute_demo_order(
            self.sig,
            self.risk,
            self.snap,
            user_confirmed=True,
            execution_enabled_override=True,
            now_utc=self.now,
        )
        self.assertEqual(res_ok.status, OrderStatus.FILLED)
        self.assertGreater(res_ok.filled_volume, 0.0)

        # Simulate timeout -> must mark UNCERTAIN_NEEDS_RECONCILIATION and block next order
        self.broker.set_simulated_send_mode("TIMEOUT")
        res_to = self.executor.execute_demo_order(
            self.sig,
            self.risk,
            self.snap,
            user_confirmed=True,
            execution_enabled_override=True,
            now_utc=self.now,
        )
        self.assertEqual(res_to.status, OrderStatus.UNCERTAIN_NEEDS_RECONCILIATION)
        self.assertTrue(self.repo.has_unreconciled_uncertain_orders())

        res_blocked = self.executor.execute_demo_order(
            self.sig,
            self.risk,
            self.snap,
            user_confirmed=True,
            execution_enabled_override=True,
            now_utc=self.now,
        )
        self.assertEqual(res_blocked.status, OrderStatus.REJECTED_BY_SAFETY)


if __name__ == "__main__":
    unittest.main()
