"""Performance metric calculations for event-driven backtests."""

from __future__ import annotations

import math
from datetime import datetime
from typing import Any, Dict, List, Sequence

from config import TIMEFRAME_SECONDS
from core.types import BacktestResult, BacktestTrade


def compute_backtest_metrics(
    strategy_name: str,
    symbol: str,
    timeframe: str,
    start_time_utc: datetime,
    end_time_utc: datetime,
    total_bars: int,
    initial_balance: float,
    trades: Sequence[BacktestTrade],
    equity_curve: Sequence[Dict[str, Any]],
    bars_in_position: int,
) -> BacktestResult:
    """Compute realistic risk-adjusted backtest performance metrics."""
    final_balance = (
        float(equity_curve[-1]["equity"]) if equity_curve else initial_balance
    )
    net_return_pct = (
        ((final_balance - initial_balance) / initial_balance) * 100.0
        if initial_balance > 0
        else 0.0
    )

    # Max drawdown from equity curve
    peak = initial_balance
    max_dd_pct = 0.0
    for pt in equity_curve:
        eq = float(pt["equity"])
        if eq > peak:
            peak = eq
        if peak > 0:
            dd = (peak - eq) / peak * 100.0
            if dd > max_dd_pct:
                max_dd_pct = dd

    num_trades = len(trades)
    wins = [t for t in trades if t.net_pnl > 0]
    losses = [t for t in trades if t.net_pnl <= 0]

    gross_win = sum(t.net_pnl for t in wins)
    gross_loss = abs(sum(t.net_pnl for t in losses))
    if gross_loss > 0:
        profit_factor = gross_win / gross_loss
    elif gross_win > 0:
        profit_factor = 99.0
    else:
        profit_factor = 0.0

    win_rate_pct = (len(wins) / num_trades * 100.0) if num_trades > 0 else 0.0
    avg_win = (gross_win / len(wins)) if wins else 0.0
    avg_loss = (-gross_loss / len(losses)) if losses else 0.0
    expectancy_money = (
        sum(t.net_pnl for t in trades) / num_trades if num_trades > 0 else 0.0
    )
    expectancy_r = (
        sum(t.r_multiple for t in trades) / num_trades if num_trades > 0 else 0.0
    )

    # Annualized Sharpe computed from bar-by-bar equity returns
    bar_returns: List[float] = []
    for i in range(1, len(equity_curve)):
        prev_eq = float(equity_curve[i - 1]["equity"])
        curr_eq = float(equity_curve[i]["equity"])
        if prev_eq > 0:
            bar_returns.append((curr_eq - prev_eq) / prev_eq)

    sharpe = 0.0
    if len(bar_returns) >= 2:
        mean_r = sum(bar_returns) / len(bar_returns)
        var_r = sum((r - mean_r) ** 2 for r in bar_returns) / (len(bar_returns) - 1)
        std_r = math.sqrt(max(0.0, var_r))
        if std_r > 1e-12:
            tf_sec = TIMEFRAME_SECONDS.get(timeframe.upper(), 3600)
            # Approx 252 trading days * 24h
            bars_per_year = (252 * 86400) / tf_sec
            sharpe = (mean_r / std_r) * math.sqrt(bars_per_year)

    exposure_pct = (bars_in_position / max(1, total_bars)) * 100.0

    return BacktestResult(
        strategy_name=strategy_name,
        symbol=symbol,
        timeframe=timeframe,
        start_time_utc=start_time_utc,
        end_time_utc=end_time_utc,
        total_bars=total_bars,
        initial_balance=round(initial_balance, 2),
        final_balance=round(final_balance, 2),
        net_return_pct=round(net_return_pct, 3),
        max_drawdown_pct=round(max_dd_pct, 3),
        profit_factor=round(profit_factor, 3),
        expectancy_money=round(expectancy_money, 2),
        expectancy_r=round(expectancy_r, 3),
        sharpe_annualized=round(sharpe, 3),
        win_rate_pct=round(win_rate_pct, 2),
        avg_win=round(avg_win, 2),
        avg_loss=round(avg_loss, 2),
        num_trades=num_trades,
        exposure_pct=round(exposure_pct, 2),
        trades=list(trades),
        equity_curve=list(equity_curve),
    )
