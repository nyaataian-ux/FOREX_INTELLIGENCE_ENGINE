"""CLI runner for event-driven walk-forward backtest and strategy acceptance gate."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from backtesting.walk_forward import run_walk_forward_validation
from config import load_config
from core.mt5_client import MT5Client, MockBrokerClient
from core.types import BacktestConfig
from data.market_data import MarketDataService
from data.persistence import AuditRepository


def main() -> int:
    parser = argparse.ArgumentParser(description="Run FIE walk-forward OOS backtest.")
    parser.add_argument("--symbol", default="EURUSD")
    parser.add_argument("--timeframe", default="H1")
    parser.add_argument("--bars", type=int, default=800)
    parser.add_argument("--folds", type=int, default=3)
    parser.add_argument("--mock", action="store_true", help="Use offline mock fixture.")
    args = parser.parse_args()

    cfg = load_config()
    repo = AuditRepository(cfg.storage.db_path)
    broker = MockBrokerClient(cfg.market) if args.mock else MT5Client(cfg.mt5, cfg.market)
    ok, msg = broker.connect()
    if not ok:
        print(f"Broker connection failed: {msg}")
        return 1

    try:
        mkt = MarketDataService(broker, repo, cfg.market)
        snap = mkt.fetch_snapshot(args.symbol, args.timeframe, count=args.bars)
        meta = snap.metadata
        assert meta is not None
        bt_cfg = BacktestConfig(
            canonical_symbol=args.symbol.upper(),
            timeframe=args.timeframe.upper(),
            initial_balance=10000.0,
            risk_per_trade_pct=cfg.risk.risk_per_trade_pct,
            pip_size=meta.pip_size,
            contract_size=meta.contract_size,
            volume_min=meta.volume_min,
            volume_max=meta.volume_max,
            volume_step=meta.volume_step,
        )
        wf = run_walk_forward_validation(
            snap.candle_report.valid_closed_candles, bt_cfg, cfg, folds=args.folds
        )
        repo.save_walk_forward_report(wf)
        payload = {
            "symbol": wf.symbol,
            "timeframe": wf.timeframe,
            "folds": wf.folds_count,
            "oos_return_pct": wf.oos_combined.net_return_pct,
            "oos_max_drawdown_pct": wf.oos_combined.max_drawdown_pct,
            "oos_profit_factor": wf.oos_combined.profit_factor,
            "oos_expectancy_r": wf.oos_combined.expectancy_r,
            "oos_sharpe": wf.oos_combined.sharpe_annualized,
            "oos_win_rate_pct": wf.oos_combined.win_rate_pct,
            "oos_num_trades": wf.oos_combined.num_trades,
            "oos_exposure_pct": wf.oos_combined.exposure_pct,
            "buy_and_hold_return_pct": wf.buy_and_hold_return_pct,
            "sma_baseline_return_pct": wf.sma_baseline_result.net_return_pct,
            "acceptance_passed": wf.acceptance_passed,
            "acceptance_reasons": wf.acceptance_reasons,
            "fold_summaries": wf.fold_summaries,
        }
        print(json.dumps(payload, indent=2))
    finally:
        broker.disconnect()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
