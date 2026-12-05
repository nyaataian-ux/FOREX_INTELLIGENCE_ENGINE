"""Event-driven bar-by-bar backtester with realistic FX execution costs.

Guarantees zero look-ahead bias:
- Strategy sees ONLY closed candles ``candles[:t+1]``.
- Approved signals at bar ``t`` are queued and filled at bar ``t + latency`` open,
  including half-spread + slippage.
- Commission, rollover swap, broker lot rounding, and minimum stop distance are enforced.
- Conservative intrabar SL/TP tie-break: if a single bar touches both SL and TP,
  SL is assumed to trigger first.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import datetime
from typing import Callable, List, Optional, Sequence

from config import AppConfig, IntelligenceSettings
from core.types import (
    BacktestConfig,
    BacktestResult,
    BacktestTrade,
    Candle,
    MarketRegime,
    SignalAction,
)
from backtesting.metrics import compute_backtest_metrics
from intelligence.indicators import compute_indicator_series, sma
from intelligence.regime import classify_regime
from intelligence.technical_strategy import evaluate_technical_strategy
from risk.risk_manager import floor_to_step


@dataclass
class _PendingSignal:
    action: SignalAction
    signal_bar_index: int
    signal_bar_time: datetime
    execute_at_index: int
    stop_dist: float
    tp_dist: float


@dataclass
class _OpenSimPosition:
    action: SignalAction
    signal_bar_time: datetime
    entry_time: datetime
    entry_bar_index: int
    entry_price: float
    stop_loss: float
    take_profit: float
    volume: float
    initial_risk_money: float
    commission_paid: float
    accrued_swap: float
    last_rollover_date: str


def _quote_to_usd(pnl_quote: float, symbol: str, price: float) -> float:
    """Convert profit in quote currency to USD account currency."""
    if symbol.endswith("USD"):
        return pnl_quote
    if symbol.endswith("JPY"):
        return pnl_quote / max(1e-6, price)
    return pnl_quote


def _loss_per_lot_usd(symbol: str, stop_dist: float, contract_size: float, ref_price: float) -> float:
    raw = stop_dist * contract_size
    return _quote_to_usd(raw, symbol, ref_price)


SignalGeneratorFn = Callable[[int, Sequence[Candle]], Optional[_PendingSignal]]


class EventDrivenBacktester:
    """Bar-by-bar simulator enforcing causal evaluation and realistic broker friction."""

    def __init__(self, app_config: Optional[AppConfig] = None) -> None:
        self._app_config = app_config or AppConfig()

    def run_fie_strategy(
        self,
        candles: Sequence[Candle],
        bt_config: BacktestConfig,
        ml_prob_provider: Optional[Callable[[int, Sequence[Candle]], Optional[float]]] = None,
    ) -> BacktestResult:
        """Run the FIE technical + regime (+ optional causal ML) strategy."""
        ind = compute_indicator_series(candles)
        intel = self._app_config.intelligence
        digits = 3 if bt_config.canonical_symbol.endswith("JPY") else 5

        def _gen(t: int, history: Sequence[Candle]) -> Optional[_PendingSignal]:
            if t < intel.min_bars_for_analysis:
                return None
            # Slice indicator arrays up to t only (causal guarantee)
            ind_slice = {k: v[: t + 1] for k, v in ind.items()}
            regime = classify_regime(
                candles=history,
                indicators=ind_slice,
                spread_pips=bt_config.spread_pips,
                max_spread_pips=self._app_config.market.max_spread_pips.get(
                    bt_config.canonical_symbol, 2.5
                ),
                adx_trend_threshold=intel.adx_trend_threshold,
            )
            tech = evaluate_technical_strategy(
                candles=history,
                indicators=ind_slice,
                regime=regime,
                entry_reference=history[-1].close,
                digits=digits,
                settings=intel,
            )
            if tech.action == SignalAction.HOLD or tech.atr <= 0:
                return None
            if regime.regime in (MarketRegime.SPREAD_BLOWN, MarketRegime.HIGH_VOLATILITY, MarketRegime.UNKNOWN):
                return None

            if ml_prob_provider is not None:
                p_up = ml_prob_provider(t, history)
                if p_up is not None:
                    if tech.action == SignalAction.BUY and p_up < 0.50 + intel.ml_min_direction_edge:
                        return None
                    if tech.action == SignalAction.SELL and (1.0 - p_up) < 0.50 + intel.ml_min_direction_edge:
                        return None

            return _PendingSignal(
                action=tech.action,
                signal_bar_index=t,
                signal_bar_time=history[-1].time_utc,
                execute_at_index=t + bt_config.execution_latency_bars,
                stop_dist=intel.atr_stop_multiplier * tech.atr,
                tp_dist=intel.atr_take_profit_multiplier * tech.atr,
            )

        return self._simulate(
            strategy_name="FIE_Hybrid_Strategy",
            candles=candles,
            bt_config=bt_config,
            signal_fn=_gen,
        )

    def run_sma_crossover_baseline(
        self,
        candles: Sequence[Candle],
        bt_config: BacktestConfig,
        fast: int = 20,
        slow: int = 50,
    ) -> BacktestResult:
        """Simple SMA(20/50) crossover baseline under identical transaction costs."""
        closes = [c.close for c in candles]
        sma_fast = sma(closes, fast)
        sma_slow = sma(closes, slow)

        def _gen(t: int, history: Sequence[Candle]) -> Optional[_PendingSignal]:
            if t < slow + 2:
                return None
            f_now, f_prev = sma_fast[t], sma_fast[t - 1]
            s_now, s_prev = sma_slow[t], sma_slow[t - 1]
            if None in (f_now, f_prev, s_now, s_prev):
                return None
            assert f_now is not None and f_prev is not None and s_now is not None and s_prev is not None
            stop_dist = 25.0 * bt_config.pip_size
            tp_dist = 40.0 * bt_config.pip_size
            if f_prev <= s_prev and f_now > s_now:
                return _PendingSignal(
                    action=SignalAction.BUY,
                    signal_bar_index=t,
                    signal_bar_time=history[-1].time_utc,
                    execute_at_index=t + bt_config.execution_latency_bars,
                    stop_dist=stop_dist,
                    tp_dist=tp_dist,
                )
            if f_prev >= s_prev and f_now < s_now:
                return _PendingSignal(
                    action=SignalAction.SELL,
                    signal_bar_index=t,
                    signal_bar_time=history[-1].time_utc,
                    execute_at_index=t + bt_config.execution_latency_bars,
                    stop_dist=stop_dist,
                    tp_dist=tp_dist,
                )
            return None

        return self._simulate(
            strategy_name=f"Baseline_SMA_{fast}_{slow}",
            candles=candles,
            bt_config=bt_config,
            signal_fn=_gen,
        )

    def compute_buy_and_hold_return_pct(
        self, candles: Sequence[Candle], bt_config: BacktestConfig
    ) -> float:
        """Simple buy-and-hold benchmark return % net of one spread + slippage cost."""
        if len(candles) < 2:
            return 0.0
        half_spread = 0.5 * bt_config.spread_pips * bt_config.pip_size
        slip = bt_config.slippage_pips * bt_config.pip_size
        entry = candles[0].open + half_spread + slip
        exit_p = candles[-1].close - half_spread - slip
        if entry <= 0:
            return 0.0
        return round(((exit_p - entry) / entry) * 100.0, 3)

    def _simulate(
        self,
        strategy_name: str,
        candles: Sequence[Candle],
        bt_config: BacktestConfig,
        signal_fn: SignalGeneratorFn,
    ) -> BacktestResult:
        if len(candles) < 5:
            raise ValueError("Need at least 5 candles for backtest simulation.")

        balance = bt_config.initial_balance
        open_pos: Optional[_OpenSimPosition] = None
        pending: Optional[_PendingSignal] = None
        trades: List[BacktestTrade] = []
        equity_curve: List[dict] = []
        bars_in_pos = 0
        trade_seq = 0

        half_spread = 0.5 * bt_config.spread_pips * bt_config.pip_size
        slip = bt_config.slippage_pips * bt_config.pip_size
        min_stop_dist = bt_config.min_stop_distance_pips * bt_config.pip_size
        digits = 3 if bt_config.canonical_symbol.endswith("JPY") else 5

        for t, bar in enumerate(candles):
            # 1. Execute pending signal at bar t open (respecting execution latency)
            if pending is not None and t >= pending.execute_at_index:
                if open_pos is None and pending.stop_dist >= min_stop_dist:
                    if pending.action == SignalAction.BUY:
                        fill_price = bar.open + half_spread + slip
                        sl = round(fill_price - pending.stop_dist, digits)
                        tp = round(fill_price + pending.tp_dist, digits)
                    else:
                        fill_price = bar.open - half_spread - slip
                        sl = round(fill_price + pending.stop_dist, digits)
                        tp = round(fill_price - pending.tp_dist, digits)

                    risk_money = balance * (bt_config.risk_per_trade_pct / 100.0)
                    loss_1lot = _loss_per_lot_usd(
                        bt_config.canonical_symbol,
                        pending.stop_dist,
                        bt_config.contract_size,
                        fill_price,
                    )
                    raw_vol = (risk_money / loss_1lot) if loss_1lot > 0 else 0.0
                    vol = min(
                        bt_config.volume_max,
                        floor_to_step(raw_vol, bt_config.volume_step),
                    )
                    if vol >= bt_config.volume_min:
                        comm = bt_config.commission_per_lot_roundtrip * vol
                        open_pos = _OpenSimPosition(
                            action=pending.action,
                            signal_bar_time=pending.signal_bar_time,
                            entry_time=bar.time_utc,
                            entry_bar_index=t,
                            entry_price=fill_price,
                            stop_loss=sl,
                            take_profit=tp,
                            volume=vol,
                            initial_risk_money=max(1e-6, loss_1lot * vol),
                            commission_paid=comm,
                            accrued_swap=0.0,
                            last_rollover_date=bar.time_utc.strftime("%Y-%m-%d"),
                        )
                pending = None

            # 2. Check open position rollover swap & intrabar SL/TP hit
            if open_pos is not None:
                bars_in_pos += 1
                bar_date = bar.time_utc.strftime("%Y-%m-%d")
                if bar_date != open_pos.last_rollover_date:
                    daily_swap = (
                        bt_config.swap_long_per_lot_night
                        if open_pos.action == SignalAction.BUY
                        else bt_config.swap_short_per_lot_night
                    )
                    open_pos.accrued_swap += daily_swap * open_pos.volume
                    open_pos.last_rollover_date = bar_date

                exit_price: Optional[float] = None
                exit_reason = ""
                if open_pos.action == SignalAction.BUY:
                    # Conservative worst-case: bid side hits SL or TP; SL wins ties
                    bid_low = bar.low - half_spread
                    bid_high = bar.high - half_spread
                    if bid_low <= open_pos.stop_loss:
                        exit_price = open_pos.stop_loss - slip
                        exit_reason = "STOP_LOSS"
                    elif bid_high >= open_pos.take_profit:
                        exit_price = open_pos.take_profit
                        exit_reason = "TAKE_PROFIT"
                else:
                    ask_high = bar.high + half_spread
                    ask_low = bar.low + half_spread
                    if ask_high >= open_pos.stop_loss:
                        exit_price = open_pos.stop_loss + slip
                        exit_reason = "STOP_LOSS"
                    elif ask_low <= open_pos.take_profit:
                        exit_price = open_pos.take_profit
                        exit_reason = "TAKE_PROFIT"

                if exit_price is not None:
                    sign = 1.0 if open_pos.action == SignalAction.BUY else -1.0
                    raw_quote_pnl = (
                        (exit_price - open_pos.entry_price)
                        * sign
                        * bt_config.contract_size
                        * open_pos.volume
                    )
                    gross_pnl = _quote_to_usd(
                        raw_quote_pnl, bt_config.canonical_symbol, exit_price
                    )
                    net_pnl = gross_pnl - open_pos.commission_paid + open_pos.accrued_swap
                    balance += net_pnl
                    trade_seq += 1
                    trades.append(
                        BacktestTrade(
                            trade_id=trade_seq,
                            action=open_pos.action,
                            signal_bar_time=open_pos.signal_bar_time,
                            entry_time=open_pos.entry_time,
                            exit_time=bar.time_utc,
                            entry_price=round(open_pos.entry_price, digits),
                            exit_price=round(exit_price, digits),
                            stop_loss=open_pos.stop_loss,
                            take_profit=open_pos.take_profit,
                            volume=open_pos.volume,
                            gross_pnl=round(gross_pnl, 2),
                            commission=round(open_pos.commission_paid, 2),
                            swap=round(open_pos.accrued_swap, 2),
                            net_pnl=round(net_pnl, 2),
                            r_multiple=round(net_pnl / open_pos.initial_risk_money, 3),
                            exit_reason=exit_reason,
                            bars_held=max(1, t - open_pos.entry_bar_index),
                        )
                    )
                    open_pos = None

            # 3. Mark-to-market equity at bar close
            floating = 0.0
            if open_pos is not None:
                sign = 1.0 if open_pos.action == SignalAction.BUY else -1.0
                mtm_price = (
                    bar.close - half_spread
                    if open_pos.action == SignalAction.BUY
                    else bar.close + half_spread
                )
                raw_q = (
                    (mtm_price - open_pos.entry_price)
                    * sign
                    * bt_config.contract_size
                    * open_pos.volume
                )
                floating = (
                    _quote_to_usd(raw_q, bt_config.canonical_symbol, mtm_price)
                    - open_pos.commission_paid
                    + open_pos.accrued_swap
                )

            equity_curve.append(
                {
                    "time_utc": bar.time_utc.isoformat(),
                    "balance": round(balance, 2),
                    "equity": round(balance + floating, 2),
                }
            )

            # 4. Evaluate causal signal at closed bar t for future execution
            if open_pos is None and pending is None and t < len(candles) - 1:
                pending = signal_fn(t, candles[: t + 1])

        return compute_backtest_metrics(
            strategy_name=strategy_name,
            symbol=bt_config.canonical_symbol,
            timeframe=bt_config.timeframe,
            start_time_utc=candles[0].time_utc,
            end_time_utc=candles[-1].time_utc,
            total_bars=len(candles),
            initial_balance=bt_config.initial_balance,
            trades=trades,
            equity_curve=equity_curve,
            bars_in_position=bars_in_pos,
        )
