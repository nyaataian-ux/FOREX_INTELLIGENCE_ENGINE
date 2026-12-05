"""Deterministic candle sequence helpers for offline unit & integration tests."""

from __future__ import annotations

import math
from datetime import datetime, timedelta, timezone
from typing import List

from core.types import Candle


def make_trending_candles(
    symbol: str = "EURUSD",
    timeframe: str = "H1",
    count: int = 200,
    direction: int = 1,
    start_price: float = 1.0800,
    step_pips: float = 1.8,
    start_utc: datetime | None = None,
) -> List[Candle]:
    """Generate clean, smooth trending candles suitable for testing trend indicators."""
    t0 = start_utc or datetime(2026, 3, 1, 0, 0, tzinfo=timezone.utc)
    pip = 0.01 if symbol.endswith("JPY") else 0.0001
    digits = 3 if symbol.endswith("JPY") else 5
    candles: List[Candle] = []
    price = start_price
    for i in range(count):
        dt = t0 + timedelta(hours=i)
        # Wave trend: 6 bars trend impulse, 4 bars shallow counter-pullback,
        # ensuring last few bars resume trend cleanly with constructive RSI (52-68)
        cycle = i % 10
        if i >= count - 4:
            step = 2.4 * pip
        elif cycle < 6:
            step = 2.6 * pip
        else:
            step = -1.6 * pip
        drift = direction * step
        o = price
        c = o + drift
        h = max(o, c) + 2.5 * pip
        l = min(o, c) - 2.5 * pip
        candles.append(
            Candle(
                symbol=symbol,
                timeframe=timeframe,
                time_utc=dt,
                open=round(o, digits),
                high=round(h, digits),
                low=round(l, digits),
                close=round(c, digits),
                tick_volume=250 + (i % 20) * 5,
                spread_points=10,
                real_volume=0,
                is_closed=True,
            )
        )
        price = c
    return candles


def make_ranging_candles(
    symbol: str = "EURUSD",
    timeframe: str = "H1",
    count: int = 200,
    center: float = 1.0850,
    start_utc: datetime | None = None,
) -> List[Candle]:
    """Generate sideways oscillating candles for testing RANGING / HOLD behavior."""
    t0 = start_utc or datetime(2026, 3, 1, 0, 0, tzinfo=timezone.utc)
    pip = 0.01 if symbol.endswith("JPY") else 0.0001
    digits = 3 if symbol.endswith("JPY") else 5
    candles: List[Candle] = []
    prev_close = center
    for i in range(count):
        dt = t0 + timedelta(hours=i)
        target = center + 8.0 * pip * math.sin(i * 0.8)
        o = prev_close
        c = target
        h = max(o, c) + 3.0 * pip
        l = min(o, c) - 3.0 * pip
        candles.append(
            Candle(
                symbol=symbol,
                timeframe=timeframe,
                time_utc=dt,
                open=round(o, digits),
                high=round(h, digits),
                low=round(l, digits),
                close=round(c, digits),
                tick_volume=180,
                spread_points=10,
                real_volume=0,
                is_closed=True,
            )
        )
        prev_close = c
    return candles
