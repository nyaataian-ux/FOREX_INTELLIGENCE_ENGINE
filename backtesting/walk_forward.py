"""Walk-forward out-of-sample evaluation and formal Strategy Acceptance Gate."""

from __future__ import annotations

from typing import Any, Dict, List, Sequence

from backtesting.engine import EventDrivenBacktester
from backtesting.metrics import compute_backtest_metrics
from config import AcceptanceCriteria, AppConfig
from core.types import BacktestConfig, BacktestTrade, Candle, WalkForwardReport


def evaluate_acceptance(
    report_oos: Any,
    criteria: AcceptanceCriteria,
) -> tuple[bool, List[str]]:
    """Verify OOS backtest metrics pass all required criteria before unlocking automation."""
    reasons: List[str] = []
    if report_oos.num_trades < criteria.min_oos_trades:
        reasons.append(
            f"OOS trade count ({report_oos.num_trades}) < minimum ({criteria.min_oos_trades})."
        )
    if report_oos.profit_factor < criteria.min_oos_profit_factor:
        reasons.append(
            f"OOS profit factor ({report_oos.profit_factor:.2f}) < minimum ({criteria.min_oos_profit_factor:.2f})."
        )
    if report_oos.max_drawdown_pct > criteria.max_oos_drawdown_pct:
        reasons.append(
            f"OOS max drawdown ({report_oos.max_drawdown_pct:.2f}%) > maximum ({criteria.max_oos_drawdown_pct:.2f}%)."
        )
    if report_oos.expectancy_r < criteria.min_oos_expectancy_r:
        reasons.append(
            f"OOS expectancy ({report_oos.expectancy_r:.3f}R) < minimum ({criteria.min_oos_expectancy_r:.3f}R)."
        )
    if report_oos.sharpe_annualized < criteria.min_oos_sharpe:
        reasons.append(
            f"OOS Sharpe ({report_oos.sharpe_annualized:.2f}) < minimum ({criteria.min_oos_sharpe:.2f})."
        )
    if criteria.must_beat_zero_return and report_oos.net_return_pct <= 0.0:
        reasons.append(
            f"OOS net return ({report_oos.net_return_pct:.2f}%) must be positive."
        )

    if not reasons:
        return True, ["All out-of-sample acceptance criteria passed."]
    return False, reasons


def run_walk_forward_validation(
    candles: Sequence[Candle],
    bt_config: BacktestConfig,
    app_config: AppConfig,
    folds: int = 3,
    warmup_bars: int = 120,
) -> WalkForwardReport:
    """Run chronological rolling/anchored walk-forward OOS tests and compare against baselines."""
    n = len(candles)
    if n < warmup_bars + folds * 80:
        raise ValueError(
            f"Need at least {warmup_bars + folds * 80} bars for {folds}-fold walk-forward, got {n}."
        )

    engine = EventDrivenBacktester(app_config=app_config)
    oos_span = (n - warmup_bars) // folds

    all_oos_trades: List[BacktestTrade] = []
    combined_curve: List[Dict[str, Any]] = []
    fold_summaries: List[Dict[str, Any]] = []
    running_balance = bt_config.initial_balance
    total_oos_bars = 0

    for f_idx in range(folds):
        test_start = warmup_bars + f_idx * oos_span
        test_end = n if f_idx == folds - 1 else (test_start + oos_span)
        # Include preceding warmup bars strictly BEFORE test_start for indicator warmup,
        # then slice OOS trades whose entry_time >= candles[test_start].time_utc
        slice_start = max(0, test_start - warmup_bars)
        window_candles = candles[slice_start:test_end]
        fold_bt_cfg = BacktestConfig(
            canonical_symbol=bt_config.canonical_symbol,
            timeframe=bt_config.timeframe,
            initial_balance=running_balance,
            risk_per_trade_pct=bt_config.risk_per_trade_pct,
            spread_pips=bt_config.spread_pips,
            slippage_pips=bt_config.slippage_pips,
            commission_per_lot_roundtrip=bt_config.commission_per_lot_roundtrip,
            swap_long_per_lot_night=bt_config.swap_long_per_lot_night,
            swap_short_per_lot_night=bt_config.swap_short_per_lot_night,
            execution_latency_bars=bt_config.execution_latency_bars,
            contract_size=bt_config.contract_size,
            pip_size=bt_config.pip_size,
            volume_min=bt_config.volume_min,
            volume_max=bt_config.volume_max,
            volume_step=bt_config.volume_step,
            min_stop_distance_pips=bt_config.min_stop_distance_pips,
        )
        fold_res = engine.run_fie_strategy(window_candles, fold_bt_cfg)
        oos_start_dt = candles[test_start].time_utc
        oos_trades = [tr for tr in fold_res.trades if tr.signal_bar_time >= oos_start_dt]
        all_oos_trades.extend(oos_trades)

        oos_curve = [
            pt for pt in fold_res.equity_curve if pt["time_utc"] >= oos_start_dt.isoformat()
        ]
        combined_curve.extend(oos_curve)
        if oos_curve:
            running_balance = float(oos_curve[-1]["balance"])

        fold_bars = test_end - test_start
        total_oos_bars += fold_bars
        fold_net = sum(tr.net_pnl for tr in oos_trades)
        fold_summaries.append(
            {
                "fold": f_idx + 1,
                "oos_start_utc": oos_start_dt.isoformat(),
                "oos_end_utc": candles[test_end - 1].time_utc.isoformat(),
                "oos_bars": fold_bars,
                "trades": len(oos_trades),
                "net_pnl": round(fold_net, 2),
            }
        )

    oos_combined = compute_backtest_metrics(
        strategy_name="FIE_WalkForward_OOS",
        symbol=bt_config.canonical_symbol,
        timeframe=bt_config.timeframe,
        start_time_utc=candles[warmup_bars].time_utc,
        end_time_utc=candles[-1].time_utc,
        total_bars=total_oos_bars,
        initial_balance=bt_config.initial_balance,
        trades=all_oos_trades,
        equity_curve=combined_curve,
        bars_in_position=sum(tr.bars_held for tr in all_oos_trades),
    )

    oos_candles = candles[warmup_bars:]
    bh_return = engine.compute_buy_and_hold_return_pct(oos_candles, bt_config)
    sma_baseline = engine.run_sma_crossover_baseline(candles, bt_config)

    passed, reasons = evaluate_acceptance(oos_combined, app_config.acceptance)
    return WalkForwardReport(
        symbol=bt_config.canonical_symbol,
        timeframe=bt_config.timeframe,
        folds_count=folds,
        oos_combined=oos_combined,
        buy_and_hold_return_pct=bh_return,
        sma_baseline_result=sma_baseline,
        fold_summaries=fold_summaries,
        acceptance_passed=passed,
        acceptance_reasons=reasons,
    )
