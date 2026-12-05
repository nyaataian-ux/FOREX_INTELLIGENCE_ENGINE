"""Unit tests for SQLite persistence, audit linkage, persistent kill switch, and log redaction."""

from __future__ import annotations

import logging
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from config import AppConfig
from core.logging_config import SecretRedactingFilter
from core.mt5_client import MockBrokerClient
from core.types import AccountMode, TickData
from data.market_data import MarketDataService
from data.persistence import AuditRepository
from execution.executor import DemoOrderExecutor
from intelligence.fusion import fuse_signals
from intelligence.ml_model import MLAssessment
from risk.risk_manager import RiskManager
from tests.helpers import make_trending_candles


class TestPersistenceAudit(unittest.TestCase):
    def test_full_audit_trail_and_persistent_kill_switch(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = Path(tmpdir) / "audit.db"
            cfg = AppConfig()
            now = datetime(2026, 4, 15, 14, 20, tzinfo=timezone.utc)
            broker = MockBrokerClient(cfg.market, AccountMode.DEMO, 10000.0, now)
            broker.connect()
            candles = make_trending_candles("EURUSD", "H1", 200, 1, 1.08, 2.0, now - timedelta(hours=200))
            broker.set_custom_candles("EURUSD", "H1", candles)
            broker.set_custom_tick(
                "EURUSD", TickData("EURUSD", candles[-1].close - 0.00005, candles[-1].close + 0.00005, candles[-1].close, 10, 1.0, now)
            )

            repo1 = AuditRepository(db_path)
            snap = MarketDataService(broker, repo1, cfg.market).fetch_snapshot("EURUSD", "H1", now_utc=now)
            ml = MLAssessment(False, "untrained", "v1.0.0", None, None, None, True, 200, "none", None, "Directional")
            sig = fuse_signals("EURUSD", "EURUSD", "H1", snap.candle_report.valid_closed_candles, snap.tick, 5, 0.0001, ml, None, cfg, now)
            repo1.save_signal(sig)
            risk = RiskManager(cfg, broker, repo1).evaluate(sig, snap, broker.get_account_info(), [], now)
            res = DemoOrderExecutor(cfg, broker, repo1).execute_demo_order(
                sig, risk, snap, user_confirmed=True, execution_enabled_override=True, now_utc=now
            )
            self.assertEqual(res.status.value, "FILLED")

            trail = repo1.get_audit_trail(limit=10)
            self.assertEqual(len(trail), 1)
            self.assertEqual(trail[0]["signal_id"], sig.signal_id)
            self.assertEqual(trail[0]["risk_decision_id"], risk.risk_decision_id)
            self.assertEqual(trail[0]["order_result_id"], res.order_result_id)

            # Kill switch persistence across new repository instance
            repo1.activate_kill_switch("Drawdown limit")
            repo2 = AuditRepository(db_path)
            self.assertTrue(repo2.is_kill_switch_active())

    def test_secret_redaction_filter(self) -> None:
        flt = SecretRedactingFilter()
        rec = logging.LogRecord("fie", logging.INFO, "", 0, "MT5 login=123 password=MySecretPass99 token=abc123", (), None)
        flt.filter(rec)
        self.assertNotIn("MySecretPass99", rec.msg)
        self.assertNotIn("abc123", rec.msg)
        self.assertIn("[REDACTED]", rec.msg)


if __name__ == "__main__":
    unittest.main()
