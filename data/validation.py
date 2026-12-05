"""Closed-candle enforcement, OHLC sanity validation, and stale-data detection."""

from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import List, Tuple

from config import TIMEFRAME_SECONDS
from core.types import Candle, TickData


@dataclass(frozen=True)
class ValidationReport:
    valid_closed_candles: List[Candle]
    excluded_incomplete_count: int
    rejected_corrupt_count: int
    duplicates_removed: int
    gap_count: int
    is_stale: bool
    stale_seconds: float
    warnings: List[str]


def is_candle_closed(
    candle_open_utc: datetime, timeframe: str, now_utc: datetime
) -> bool:
    """Return True iff the candle's close time (open + tf_seconds) <= now_utc."""
    tf = timeframe.upper()
    if tf not in TIMEFRAME_SECONDS:
        raise ValueError(f"Unsupported timeframe: {timeframe}")
    tf_sec = TIMEFRAME_SECONDS[tf]
    candle_ts = candle_open_utc.astimezone(timezone.utc).timestamp()
    now_ts = now_utc.astimezone(timezone.utc).timestamp()
    return (candle_ts + tf_sec) <= now_ts


def _is_valid_ohlc(c: Candle) -> bool:
    vals = (c.open, c.high, c.low, c.close)
    if any((not math.isfinite(v) or v <= 0.0) for v in vals):
        return False
    if c.high < max(c.open, c.close):
        return False
    if c.low > min(c.open, c.close):
        return False
    if c.high < c.low:
        return False
    if c.tick_volume < 0:
        return False
    return True


def validate_and_filter_candles(
    raw_candles: List[Candle],
    timeframe: str,
    now_utc: datetime,
    stale_max_seconds: int = 180,
) -> ValidationReport:
    """Validate OHLC integrity, deduplicate, sort chronologically, and drop unclosed bars.

    Closed-bar strategies must NEVER inspect the currently forming bar, because its
    high, low, close, and volume mutate until bar close and cause severe backtest/live
    divergence and look-ahead bias.
    """
    tf = timeframe.upper()
    if tf not in TIMEFRAME_SECONDS:
        raise ValueError(f"Unsupported timeframe: {timeframe}")
    tf_sec = TIMEFRAME_SECONDS[tf]

    seen_ts: dict[int, Candle] = {}
    duplicates_removed = 0
    rejected_corrupt = 0
    excluded_incomplete = 0
    warnings: List[str] = []

    for c in raw_candles:
        if not _is_valid_ohlc(c):
            rejected_corrupt += 1
            continue
        if not is_candle_closed(c.time_utc, tf, now_utc):
            excluded_incomplete += 1
            continue
        ts_key = int(c.time_utc.astimezone(timezone.utc).timestamp())
        if ts_key in seen_ts:
            duplicates_removed += 1
        seen_ts[ts_key] = Candle(
            symbol=c.symbol,
            timeframe=tf,
            time_utc=c.time_utc.astimezone(timezone.utc),
            open=c.open,
            high=c.high,
            low=c.low,
            close=c.close,
            tick_volume=c.tick_volume,
            spread_points=c.spread_points,
            real_volume=c.real_volume,
            is_closed=True,
        )

    ordered = [seen_ts[k] for k in sorted(seen_ts.keys())]

    gap_count = 0
    for i in range(1, len(ordered)):
        delta = (ordered[i].time_utc - ordered[i - 1].time_utc).total_seconds()
        # Allow standard weekend market closure (~48-56h) without flagging as corruption
        if delta > tf_sec and delta < 40 * 3600:
            gap_count += 1

    if rejected_corrupt > 0:
        warnings.append(f"Rejected {rejected_corrupt} corrupt/non-finite OHLC candles.")
    if duplicates_removed > 0:
        warnings.append(f"Deduplicated {duplicates_removed} duplicate candle timestamps.")
    if gap_count > 0:
        warnings.append(f"Detected {gap_count} intraday candle gaps.")

    if not ordered:
        return ValidationReport(
            valid_closed_candles=[],
            excluded_incomplete_count=excluded_incomplete,
            rejected_corrupt_count=rejected_corrupt,
            duplicates_removed=duplicates_removed,
            gap_count=gap_count,
            is_stale=True,
            stale_seconds=float("inf"),
            warnings=warnings + ["No valid closed candles available."],
        )

    last_close_ts = ordered[-1].time_utc.timestamp() + tf_sec
    lag_after_last_close = max(0.0, now_utc.astimezone(timezone.utc).timestamp() - last_close_ts)
    # A closed bar feed is stale if more than 1 full bar + stale_max_seconds has elapsed
    # (accounting for weekends: if lag > 48h on weekend, still flag stale for trading safety)
    is_stale = lag_after_last_close > (tf_sec + stale_max_seconds)
    if is_stale:
        warnings.append(
            f"Candle feed is stale (last closed bar ended {lag_after_last_close:.0f}s ago)."
        )

    return ValidationReport(
        valid_closed_candles=ordered,
        excluded_incomplete_count=excluded_incomplete,
        rejected_corrupt_count=rejected_corrupt,
        duplicates_removed=duplicates_removed,
        gap_count=gap_count,
        is_stale=is_stale,
        stale_seconds=lag_after_last_close,
        warnings=warnings,
    )


def validate_tick_freshness(
    tick: TickData | None,
    now_utc: datetime,
    stale_max_seconds: int = 180,
) -> Tuple[bool, float, str]:
    """Validate that quote tick exists, has positive bid/ask, bid <= ask, and is fresh."""
    if tick is None:
        return False, float("inf"), "No live tick quote received from broker."
    if not (math.isfinite(tick.bid) and math.isfinite(tick.ask)):
        return False, float("inf"), "Non-finite tick bid/ask."
    if tick.bid <= 0.0 or tick.ask <= 0.0 or tick.ask < tick.bid:
        return False, float("inf"), f"Invalid quote spread: bid={tick.bid}, ask={tick.ask}."
    age_sec = max(0.0, (now_utc.astimezone(timezone.utc) - tick.time_utc.astimezone(timezone.utc)).total_seconds())
    if age_sec > stale_max_seconds:
        return (
            False,
            age_sec,
            f"Stale tick quote ({age_sec:.0f}s old > {stale_max_seconds}s ceiling).",
        )
    return True, age_sec, "Tick quote valid and fresh."
