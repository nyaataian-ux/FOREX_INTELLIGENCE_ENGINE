"""Unit tests for event-driven backtester, latency/cost realism, and walk-forward gate."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from backtesting.engine import EventDrivenBacktester
from backtesting.walk_forward import evaluate_acceptance, run_walk_forward_validation
from config import AcceptanceCriteria, AppConfig
from core.mt5_client import MockBrokerClient
from core.types import BacktestConfig
from tests.helpers import make_trending_candles


class TestBacktesting(unittest.TestCase):
    def test_zero_lookahead_latency_and_transaction_costs(self) -> None:
        candles = make_trending_candles(count=260, direction=1, step_pips=2.0)
        cfg = AppConfig()
        bt = EventDrivenBacktester(cfg)

        zero_cost = BacktestConfig("EURUSD", "H1", spread_pips=0.0, slippage_pips=0.0, commission_per_lot_roundtrip=0.0, swap_long_per_lot_night=0.0)
        with_cost = BacktestConfig("EURUSD", "H1", spread_pips=1.8, slippage_pips=0.5, commission_per_lot_roundtrip=7.0, swap_long_per_lot_night=-3.5)

        res_free = bt.run_fie_strategy(candles, zero_cost)
        res_cost = bt.run_fie_strategy(candles, with_cost)

        self.assertGreater(res_free.num_trades, 0)
        # Execution latency guarantee: entry_time must be strictly AFTER signal_bar_time
        for tr in res_cost.trades:
            self.assertGreater(tr.entry_time, tr.signal_bar_time)
        self.assertLessEqual(res_cost.final_balance, res_free.final_balance)

    def test_walk_forward_and_acceptance_gate(self) -> None:
        cfg = AppConfig()
        broker = MockBrokerClient(cfg.market)
        broker.connect()
        candles = broker.get_rates("EURUSD", "H1", 600)[:-1]
        bt_cfg = BacktestConfig("EURUSD", "H1")
        wf = run_walk_forward_validation(candles, bt_cfg, cfg, folds=3, warmup_bars=120)
        self.assertEqual(wf.folds_count, 3)
        self.assertEqual(len(wf.fold_summaries), 3)
        self.assertIsInstance(wf.acceptance_passed, bool)

        # Strict acceptance failure check
        strict = AcceptanceCriteria(min_oos_trades=9999)
        passed, reasons = evaluate_acceptance(wf.oos_combined, strict)
        self.assertFalse(passed)
        self.assertGreater(len(reasons), 0)


if __name__ == "__main__":
    unittest.main()
