"""Live MetaTrader 5 Windows Demo terminal integration tests.

These tests require:
1. Windows 10/11 (64-bit Python 3.11)
2. MetaTrader5 package installed and MetaTrader 5 desktop terminal open on a DEMO account
3. Environment variable FIE_RUN_LIVE_MT5_TESTS=1
"""

from __future__ import annotations

import os
import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from config import load_config
from core.mt5_client import MT5Client, mt5
from core.types import AccountMode
from data.validation import validate_and_filter_candles

LIVE_ENABLED = os.getenv("FIE_RUN_LIVE_MT5_TESTS", "0") == "1" and mt5 is not None


@unittest.skipUnless(
    LIVE_ENABLED,
    "Live MT5 Demo terminal test skipped (requires Windows 64-bit MT5 + FIE_RUN_LIVE_MT5_TESTS=1).",
)
class TestLiveMT5DemoIntegration(unittest.TestCase):
    def test_live_mt5_demo_connection_and_closed_candles(self) -> None:
        cfg = load_config()
        client = MT5Client(cfg.mt5, cfg.market)
        ok, msg = client.connect()
        self.assertTrue(ok, msg)
        try:
            acct = client.get_account_info()
            self.assertIsNotNone(acct)
            self.assertEqual(acct.trade_mode, AccountMode.DEMO)
            rates = client.get_rates("EURUSD", "H1", 50)
            rep = validate_and_filter_candles(rates, "H1", datetime.now(timezone.utc))
            self.assertGreater(len(rep.valid_closed_candles), 30)
        finally:
            client.disconnect()


if __name__ == "__main__":
    unittest.main()
