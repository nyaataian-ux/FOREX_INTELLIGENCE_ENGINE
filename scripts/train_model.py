"""Train and calibrate versioned ML directional classifier on closed historical candles."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from config import load_config
from core.mt5_client import MT5Client, MockBrokerClient
from data.market_data import MarketDataService
from data.persistence import AuditRepository
from intelligence.ml_model import MLModelManager


def main() -> int:
    parser = argparse.ArgumentParser(description="Train calibrated FIE ML model.")
    parser.add_argument("--symbol", default="EURUSD")
    parser.add_argument("--timeframe", default="H1")
    parser.add_argument("--bars", type=int, default=1200)
    parser.add_argument("--mock", action="store_true", help="Use offline mock fixture instead of MT5.")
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
        candles = snap.candle_report.valid_closed_candles
        mgr = MLModelManager(cfg.storage.model_dir, cfg.intelligence)
        report = mgr.train_and_calibrate(args.symbol, args.timeframe, candles)
        repo.save_model_version_and_metrics(
            model_version=report.model_version,
            symbol=report.symbol,
            timeframe=report.timeframe,
            feature_schema_version=report.feature_schema_version,
            algorithm=report.algorithm,
            calibration_method=report.calibration_method,
            train_samples=report.train_samples,
            val_samples=report.val_samples,
            test_samples=report.test_samples,
            artifact_path=str(report.artifact_path),
            split_metrics=report.split_metrics,
        )
        print(json.dumps(report.__dict__, default=str, indent=2))
    finally:
        broker.disconnect()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
