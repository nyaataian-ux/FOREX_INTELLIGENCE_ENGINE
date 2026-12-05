"""Causal technical indicators (EMA, RSI, MACD, ATR, Bollinger Bands, ADX).

All calculations are strictly causal (bar ``t`` depends only on bars ``0..t``)
and operate identically in pure Python (for zero-dependency core testing) and via
pandas DataFrames when pandas is available.
"""

from __future__ import annotations

import math
from typing import Dict, List, Optional, Sequence, Tuple

from core.types import Candle

try:
    import pandas as pd  # type: ignore
except ImportError:  # pragma: no cover - optional in pure-Python test env
    pd = None


def ema(values: Sequence[float], period: int) -> List[Optional[float]]:
    """Exponential Moving Average seeded by SMA of first ``period`` elements."""
    if period <= 0:
        raise ValueError("EMA period must be positive")
    n = len(values)
    out: List[Optional[float]] = [None] * n
    if n < period:
        return out
    alpha = 2.0 / (period + 1.0)
    seed = sum(values[:period]) / period
    out[period - 1] = seed
    prev = seed
    for i in range(period, n):
        curr = alpha * values[i] + (1.0 - alpha) * prev
        out[i] = curr
        prev = curr
    return out


def sma(values: Sequence[float], period: int) -> List[Optional[float]]:
    """Simple Moving Average."""
    if period <= 0:
        raise ValueError("SMA period must be positive")
    n = len(values)
    out: List[Optional[float]] = [None] * n
    if n < period:
        return out
    window_sum = sum(values[:period])
    out[period - 1] = window_sum / period
    for i in range(period, n):
        window_sum += values[i] - values[i - period]
        out[i] = window_sum / period
    return out


def rsi(closes: Sequence[float], period: int = 14) -> List[Optional[float]]:
    """Wilder's Relative Strength Index in [0, 100]."""
    if period <= 0:
        raise ValueError("RSI period must be positive")
    n = len(closes)
    out: List[Optional[float]] = [None] * n
    if n <= period:
        return out

    gains: List[float] = []
    losses: List[float] = []
    for i in range(1, period + 1):
        delta = closes[i] - closes[i - 1]
        gains.append(max(0.0, delta))
        losses.append(max(0.0, -delta))

    avg_gain = sum(gains) / period
    avg_loss = sum(losses) / period

    def _to_rsi(g: float, l: float) -> float:
        if l == 0.0:
            return 100.0 if g > 0.0 else 50.0
        rs = g / l
        return 100.0 - (100.0 / (1.0 + rs))

    out[period] = _to_rsi(avg_gain, avg_loss)
    for i in range(period + 1, n):
        delta = closes[i] - closes[i - 1]
        gain = max(0.0, delta)
        loss = max(0.0, -delta)
        avg_gain = (avg_gain * (period - 1) + gain) / period
        avg_loss = (avg_loss * (period - 1) + loss) / period
        out[i] = _to_rsi(avg_gain, avg_loss)
    return out


def macd(
    closes: Sequence[float],
    fast_period: int = 12,
    slow_period: int = 26,
    signal_period: int = 9,
) -> Tuple[List[Optional[float]], List[Optional[float]], List[Optional[float]]]:
    """MACD line, Signal line, and Histogram."""
    if fast_period >= slow_period:
        raise ValueError("fast_period must be < slow_period")
    fast = ema(closes, fast_period)
    slow = ema(closes, slow_period)
    n = len(closes)
    macd_line: List[Optional[float]] = [None] * n
    valid_vals: List[float] = []
    valid_indices: List[int] = []
    for i in range(n):
        f_val = fast[i]
        s_val = slow[i]
        if f_val is not None and s_val is not None:
            diff = f_val - s_val
            macd_line[i] = diff
            valid_vals.append(diff)
            valid_indices.append(i)

    sig_compact = ema(valid_vals, signal_period)
    signal_line: List[Optional[float]] = [None] * n
    histogram: List[Optional[float]] = [None] * n
    for idx_pos, orig_idx in enumerate(valid_indices):
        sig_val = sig_compact[idx_pos]
        if sig_val is not None and macd_line[orig_idx] is not None:
            signal_line[orig_idx] = sig_val
            histogram[orig_idx] = macd_line[orig_idx] - sig_val  # type: ignore[operator]
    return macd_line, signal_line, histogram


def atr(
    highs: Sequence[float],
    lows: Sequence[float],
    closes: Sequence[float],
    period: int = 14,
) -> List[Optional[float]]:
    """Wilder's Average True Range."""
    n = len(closes)
    if not (len(highs) == len(lows) == n):
        raise ValueError("highs, lows, and closes must have identical lengths")
    out: List[Optional[float]] = [None] * n
    if n < period + 1:
        return out

    tr: List[float] = [highs[0] - lows[0]]
    for i in range(1, n):
        tr.append(
            max(
                highs[i] - lows[i],
                abs(highs[i] - closes[i - 1]),
                abs(lows[i] - closes[i - 1]),
            )
        )

    first_atr = sum(tr[1 : period + 1]) / period
    out[period] = first_atr
    prev = first_atr
    for i in range(period + 1, n):
        curr = (prev * (period - 1) + tr[i]) / period
        out[i] = curr
        prev = curr
    return out


def bollinger_bands(
    closes: Sequence[float],
    period: int = 20,
    num_std: float = 2.0,
) -> Tuple[
    List[Optional[float]],
    List[Optional[float]],
    List[Optional[float]],
    List[Optional[float]],
]:
    """Return (upper, middle, lower, bandwidth_pct)."""
    n = len(closes)
    mid = sma(closes, period)
    upper: List[Optional[float]] = [None] * n
    lower: List[Optional[float]] = [None] * n
    width_pct: List[Optional[float]] = [None] * n

    for i in range(period - 1, n):
        m = mid[i]
        if m is None or m == 0.0:
            continue
        window = closes[i - period + 1 : i + 1]
        variance = sum((x - m) ** 2 for x in window) / period
        sd = math.sqrt(max(0.0, variance))
        u = m + num_std * sd
        l = m - num_std * sd
        upper[i] = u
        lower[i] = l
        width_pct[i] = (u - l) / m * 100.0
    return upper, mid, lower, width_pct


def adx(
    highs: Sequence[float],
    lows: Sequence[float],
    closes: Sequence[float],
    period: int = 14,
) -> Tuple[List[Optional[float]], List[Optional[float]], List[Optional[float]]]:
    """Wilder's Average Directional Index: returns (adx_vals, plus_di, minus_di)."""
    n = len(closes)
    if not (len(highs) == len(lows) == n):
        raise ValueError("highs, lows, closes must have equal length")
    adx_out: List[Optional[float]] = [None] * n
    plus_di_out: List[Optional[float]] = [None] * n
    minus_di_out: List[Optional[float]] = [None] * n
    if n < 2 * period + 1:
        return adx_out, plus_di_out, minus_di_out

    tr_list: List[float] = [0.0] * n
    plus_dm: List[float] = [0.0] * n
    minus_dm: List[float] = [0.0] * n

    for i in range(1, n):
        up_move = highs[i] - highs[i - 1]
        down_move = lows[i - 1] - lows[i]
        plus_dm[i] = up_move if (up_move > down_move and up_move > 0.0) else 0.0
        minus_dm[i] = down_move if (down_move > up_move and down_move > 0.0) else 0.0
        tr_list[i] = max(
            highs[i] - lows[i],
            abs(highs[i] - closes[i - 1]),
            abs(lows[i] - closes[i - 1]),
        )

    tr_smooth = sum(tr_list[1 : period + 1])
    plus_smooth = sum(plus_dm[1 : period + 1])
    minus_smooth = sum(minus_dm[1 : period + 1])

    dx_vals: List[float] = []
    dx_indices: List[int] = []

    for i in range(period, n):
        if i > period:
            tr_smooth = tr_smooth - (tr_smooth / period) + tr_list[i]
            plus_smooth = plus_smooth - (plus_smooth / period) + plus_dm[i]
            minus_smooth = minus_smooth - (minus_smooth / period) + minus_dm[i]

        if tr_smooth <= 0.0:
            pdi = 0.0
            mdi = 0.0
        else:
            pdi = 100.0 * (plus_smooth / tr_smooth)
            mdi = 100.0 * (minus_smooth / tr_smooth)
        plus_di_out[i] = pdi
        minus_di_out[i] = mdi

        denom = pdi + mdi
        dx = 100.0 * abs(pdi - mdi) / denom if denom > 0.0 else 0.0
        dx_vals.append(dx)
        dx_indices.append(i)

    if len(dx_vals) >= period:
        first_adx = sum(dx_vals[:period]) / period
        adx_out[dx_indices[period - 1]] = first_adx
        prev_adx = first_adx
        for k in range(period, len(dx_vals)):
            curr_adx = (prev_adx * (period - 1) + dx_vals[k]) / period
            adx_out[dx_indices[k]] = curr_adx
            prev_adx = curr_adx

    return adx_out, plus_di_out, minus_di_out


def compute_indicator_series(candles: Sequence[Candle]) -> Dict[str, List[Optional[float]]]:
    """Compute full suite of technical indicators on closed candles."""
    closes = [c.close for c in candles]
    highs = [c.high for c in candles]
    lows = [c.low for c in candles]

    ema20 = ema(closes, 20)
    ema50 = ema(closes, 50)
    ema200 = ema(closes, 200)
    rsi14 = rsi(closes, 14)
    macd_line, macd_sig, macd_hist = macd(closes, 12, 26, 9)
    atr14 = atr(highs, lows, closes, 14)
    bb_upper, bb_mid, bb_lower, bb_width = bollinger_bands(closes, 20, 2.0)
    adx14, plus_di14, minus_di14 = adx(highs, lows, closes, 14)

    return {
        "ema_20": ema20,
        "ema_50": ema50,
        "ema_200": ema200,
        "rsi_14": rsi14,
        "macd": macd_line,
        "macd_signal": macd_sig,
        "macd_hist": macd_hist,
        "atr_14": atr14,
        "bb_upper": bb_upper,
        "bb_mid": bb_mid,
        "bb_lower": bb_lower,
        "bb_width_pct": bb_width,
        "adx_14": adx14,
        "plus_di_14": plus_di14,
        "minus_di_14": minus_di14,
    }


def compute_indicators_df(candles: Sequence[Candle]):
    """Return a pandas DataFrame with OHLCV and indicator columns (requires pandas)."""
    if pd is None:
        raise ImportError("pandas is required for compute_indicators_df(); install requirements.txt")
    series = compute_indicator_series(candles)
    rows = {
        "time_utc": [c.time_utc for c in candles],
        "open": [c.open for c in candles],
        "high": [c.high for c in candles],
        "low": [c.low for c in candles],
        "close": [c.close for c in candles],
        "tick_volume": [c.tick_volume for c in candles],
    }
    rows.update(series)
    return pd.DataFrame(rows)
