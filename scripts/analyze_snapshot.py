"""Run a real single-bar FIE analysis + RiskManager evaluation and output JSON."""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from config import AppConfig
from core.mt5_client import MockBrokerClient
from core.types import AccountMode, TickData
from data.market_data import MarketDataService
from data.persistence import AuditRepository
from intelligence.fusion import fuse_signals
from intelligence.indicators import compute_indicator_series
from intelligence.ml_model import MLModelManager
from risk.risk_manager import RiskManager
from tests.helpers import make_ranging_candles, make_trending_candles


def main() -> int:
    parser = argparse.ArgumentParser(description="Analyze FX snapshot via FIE offline fixture.")
    parser.add_argument("--symbol", default="EURUSD")
    parser.add_argument("--timeframe", default="H1")
    parser.add_argument("--scenario", default="mock_default")
    args = parser.parse_args()

    sym = args.symbol.upper()
    tf = args.timeframe.upper()
    cfg = AppConfig()
    now = datetime(2026, 4, 15, 14, 25, 0, tzinfo=timezone.utc)
    broker = MockBrokerClient(cfg.market, AccountMode.DEMO, 10000.0, now)
    broker.connect()

    if args.scenario == "trending_bull":
        start_p = 150.2 if sym.endswith("JPY") else (1.261 if sym == "GBPUSD" else 1.080)
        candles = make_trending_candles(sym, tf, 200, 1, start_p, 2.0, now - timedelta(hours=200))
        broker.set_custom_candles(sym, tf, candles)
    elif args.scenario == "trending_bear":
        start_p = 152.2 if sym.endswith("JPY") else (1.281 if sym == "GBPUSD" else 1.100)
        candles = make_trending_candles(sym, tf, 200, -1, start_p, 2.0, now - timedelta(hours=200))
        broker.set_custom_candles(sym, tf, candles)
    elif args.scenario == "ranging":
        center = 151.0 if sym.endswith("JPY") else (1.270 if sym == "GBPUSD" else 1.085)
        candles = make_ranging_candles(sym, tf, 200, center, now - timedelta(hours=200))
        broker.set_custom_candles(sym, tf, candles)
    elif args.scenario == "wide_spread":
        start_p = 150.2 if sym.endswith("JPY") else (1.261 if sym == "GBPUSD" else 1.080)
        candles = make_trending_candles(sym, tf, 200, 1, start_p, 2.0, now - timedelta(hours=200))
        broker.set_custom_candles(sym, tf, candles)
        last_c = candles[-1].close
        pip = 0.01 if sym.endswith("JPY") else 0.0001
        broker.set_custom_tick(
            sym, TickData(sym, last_c - 2.4 * pip, last_c + 2.4 * pip, last_c, 48, 4.8, now)
        )

    if args.scenario in ("trending_bull", "trending_bear", "ranging"):
        last_c = broker.get_rates(sym, tf, 5)[-1].close
        pip = 0.01 if sym.endswith("JPY") else 0.0001
        broker.set_custom_tick(
            sym, TickData(sym, last_c - 0.5 * pip, last_c + 0.5 * pip, last_c, 10, 1.0, now)
        )

    import tempfile
    with tempfile.TemporaryDirectory() as tmpdir:
        repo = AuditRepository(Path(tmpdir) / "sim.db")
        snap = MarketDataService(broker, repo, cfg.market).fetch_snapshot(sym, tf, count=240, now_utc=now)
        closed = snap.candle_report.valid_closed_candles
        ind = compute_indicator_series(closed)
        ml = MLModelManager(cfg.storage.model_dir, cfg.intelligence).predict(sym, tf, closed)
        sig = fuse_signals(
            sym,
            snap.metadata.broker_symbol,
            tf,
            closed,
            snap.tick,
            snap.metadata.digits,
            snap.metadata.pip_size,
            ml,
            None,
            cfg,
            generated_at_utc=now,
        )
        repo.save_signal(sig)
        risk = RiskManager(cfg, broker, repo).evaluate(
            sig, snap, broker.get_account_info(), [], now_utc=now
        )

        tail = min(60, len(closed))
        chart_bars = []
        offset = len(closed) - tail
        for i in range(tail):
            idx = offset + i
            c = closed[idx]
            chart_bars.append(
                {
                    "time_utc": c.time_utc.isoformat(),
                    "open": c.open,
                    "high": c.high,
                    "low": c.low,
                    "close": c.close,
                    "ema_20": round(ind["ema_20"][idx], snap.metadata.digits) if ind["ema_20"][idx] is not None else None,
                    "ema_50": round(ind["ema_50"][idx], snap.metadata.digits) if ind["ema_50"][idx] is not None else None,
                    "rsi_14": round(ind["rsi_14"][idx], 2) if ind["rsi_14"][idx] is not None else None,
                }
            )

        out = {
            "symbol": sig.canonical_symbol,
            "timeframe": sig.timeframe,
            "scenario": args.scenario,
            "candle_timestamp_utc": sig.candle_timestamp_utc.isoformat(),
            "excluded_incomplete_candles": snap.candle_report.excluded_incomplete_count,
            "valid_closed_candles": len(closed),
            "is_stale": snap.candle_report.is_stale,
            "action": sig.action.value,
            "regime": {
                "regime": sig.regime.regime.value,
                "adx": sig.regime.adx,
                "atr_ratio": sig.regime.atr_ratio,
                "rationale": sig.regime.rationale,
            },
            "technical_score": sig.technical.score,
            "technical_rationale": sig.technical_rationale,
            "abstention_reasons": sig.abstention_reasons,
            "entry_reference": sig.entry_reference,
            "stop_loss": sig.stop_loss,
            "take_profit": sig.take_profit,
            "spread_pips": sig.spread_pips,
            "atr": sig.atr,
            "risk_reward": sig.risk_reward,
            "reproducibility_hash": sig.reproducibility_hash,
            "ml": {
                "available": sig.ml.available,
                "model_version": sig.ml.model_version,
                "meaning_note": sig.ml.meaning_note,
                "warnings": sig.ml.warnings,
            },
            "risk": {
                "approved": risk.approved,
                "suggested_volume": risk.suggested_volume,
                "risk_amount": risk.risk_amount_account_ccy,
                "risk_pct": risk.risk_pct_of_equity,
                "estimated_margin": risk.estimated_margin,
                "rejection_reasons": risk.rejection_reasons,
                "checks_passed": risk.checks_passed,
            },
            "chart_bars": chart_bars,
        }
        print(json.dumps(out))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
