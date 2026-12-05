"""Versioned, strictly causal feature engineering for ML direction estimation."""

from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import datetime
from typing import Dict, List, Optional, Sequence, Tuple

from core.types import Candle
from intelligence.indicators import compute_indicator_series

FEATURE_SCHEMA_VERSION = "v1.0.0"

FEATURE_NAMES: Tuple[str, ...] = (
    "ret_1",
    "ret_3",
    "ret_6",
    "ema20_ema50_spread_atr",
    "close_ema20_dist_atr",
    "rsi_14_centered",
    "macd_hist_norm_atr",
    "bb_pos",
    "bb_width_pct",
    "adx_14_norm",
    "di_diff_norm",
    "atr_pct",
    "candle_body_ratio",
    "hour_sin",
    "hour_cos",
)


@dataclass(frozen=True)
class FeatureRow:
    index: int
    time_utc: datetime
    values: List[float]
    target: Optional[int]  # 1 if close[t + horizon] > close[t], else 0


def build_causal_dataset(
    candles: Sequence[Candle],
    horizon_bars: int = 3,
    include_unlabeled_tail: bool = False,
) -> List[FeatureRow]:
    """Construct causal feature vectors strictly from bars <= t.

    Targets at index ``t`` depend on ``close[t + horizon_bars]``. When training or
    splitting chronologically, callers MUST enforce a purge gap of at least
    ``horizon_bars`` between adjacent splits so no target window overlaps.
    """
    n = len(candles)
    if n < 60:
        return []

    ind = compute_indicator_series(candles)
    rows: List[FeatureRow] = []
    max_t = n if include_unlabeled_tail else (n - horizon_bars)

    for t in range(55, max_t):
        atr14 = ind["atr_14"][t]
        ema20 = ind["ema_20"][t]
        ema50 = ind["ema_50"][t]
        rsi14 = ind["rsi_14"][t]
        macd_hist = ind["macd_hist"][t]
        bb_u = ind["bb_upper"][t]
        bb_l = ind["bb_lower"][t]
        bb_w = ind["bb_width_pct"][t]
        adx14 = ind["adx_14"][t]
        pdi = ind["plus_di_14"][t]
        mdi = ind["minus_di_14"][t]

        if any(
            v is None
            for v in (atr14, ema20, ema50, rsi14, macd_hist, bb_u, bb_l, bb_w, adx14, pdi, mdi)
        ):
            continue

        assert atr14 is not None and ema20 is not None and ema50 is not None
        assert rsi14 is not None and macd_hist is not None and bb_u is not None
        assert bb_l is not None and bb_w is not None and adx14 is not None
        assert pdi is not None and mdi is not None

        if atr14 <= 0.0 or candles[t].close <= 0.0:
            continue

        c_t = candles[t]
        close = c_t.close
        ret_1 = (close / candles[t - 1].close - 1.0) * 100.0
        ret_3 = (close / candles[t - 3].close - 1.0) * 100.0
        ret_6 = (close / candles[t - 6].close - 1.0) * 100.0
        ema_spread = (ema20 - ema50) / atr14
        close_ema20 = (close - ema20) / atr14
        rsi_centered = (rsi14 - 50.0) / 50.0
        macd_norm = macd_hist / atr14
        bb_span = bb_u - bb_l
        bb_pos = ((close - bb_l) / bb_span) if bb_span > 0 else 0.5
        adx_norm = adx14 / 100.0
        di_diff = (pdi - mdi) / 100.0
        atr_pct = (atr14 / close) * 100.0
        hl_range = max(1e-9, c_t.high - c_t.low)
        body_ratio = (c_t.close - c_t.open) / hl_range
        hour = c_t.time_utc.hour
        hour_sin = math.sin(2.0 * math.pi * hour / 24.0)
        hour_cos = math.cos(2.0 * math.pi * hour / 24.0)

        feats = [
            ret_1,
            ret_3,
            ret_6,
            ema_spread,
            close_ema20,
            rsi_centered,
            macd_norm,
            bb_pos,
            bb_w,
            adx_norm,
            di_diff,
            atr_pct,
            body_ratio,
            hour_sin,
            hour_cos,
        ]
        if any(not math.isfinite(x) for x in feats):
            continue

        target: Optional[int] = None
        if t + horizon_bars < n:
            target = 1 if candles[t + horizon_bars].close > close else 0

        rows.append(
            FeatureRow(
                index=t,
                time_utc=c_t.time_utc,
                values=feats,
                target=target,
            )
        )
    return rows


def extract_latest_feature_vector(
    candles: Sequence[Candle],
) -> Optional[List[float]]:
    """Return the causal feature vector for the most recent closed candle."""
    rows = build_causal_dataset(candles, horizon_bars=1, include_unlabeled_tail=True)
    if not rows:
        return None
    if rows[-1].index != len(candles) - 1:
        return None
    return rows[-1].values
