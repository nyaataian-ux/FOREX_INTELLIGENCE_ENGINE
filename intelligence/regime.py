"""Market regime classification for Forex Intelligence Engine."""

from __future__ import annotations

from typing import Dict, List, Optional, Sequence

from core.types import Candle, MarketRegime, RegimeAssessment


def classify_regime(
    candles: Sequence[Candle],
    indicators: Dict[str, List[Optional[float]]],
    spread_pips: float,
    max_spread_pips: float,
    adx_trend_threshold: float = 22.0,
) -> RegimeAssessment:
    """Classify the current market regime at the latest closed bar."""
    if len(candles) < 60:
        return RegimeAssessment(
            regime=MarketRegime.UNKNOWN,
            adx=0.0,
            atr_ratio=1.0,
            bb_width_pct=0.0,
            spread_pips=spread_pips,
            rationale="Insufficient closed candles (< 60) to classify regime.",
        )

    idx = len(candles) - 1
    adx_val = indicators["adx_14"][idx]
    plus_di = indicators["plus_di_14"][idx]
    minus_di = indicators["minus_di_14"][idx]
    ema20 = indicators["ema_20"][idx]
    ema50 = indicators["ema_50"][idx]
    atr_curr = indicators["atr_14"][idx]
    bb_width = indicators["bb_width_pct"][idx]

    if any(v is None for v in (adx_val, plus_di, minus_di, ema20, ema50, atr_curr, bb_width)):
        return RegimeAssessment(
            regime=MarketRegime.UNKNOWN,
            adx=0.0,
            atr_ratio=1.0,
            bb_width_pct=0.0,
            spread_pips=spread_pips,
            rationale="Indicator warmup incomplete for regime classification.",
        )

    assert adx_val is not None and plus_di is not None and minus_di is not None
    assert ema20 is not None and ema50 is not None and atr_curr is not None and bb_width is not None

    # Compute ATR ratio vs trailing 50-bar median/mean ATR
    recent_atrs = [x for x in indicators["atr_14"][max(0, idx - 50) : idx + 1] if x is not None]
    mean_atr = sum(recent_atrs) / len(recent_atrs) if recent_atrs else atr_curr
    atr_ratio = atr_curr / mean_atr if mean_atr > 0 else 1.0

    if spread_pips > max_spread_pips:
        return RegimeAssessment(
            regime=MarketRegime.SPREAD_BLOWN,
            adx=round(adx_val, 2),
            atr_ratio=round(atr_ratio, 3),
            bb_width_pct=round(bb_width, 3),
            spread_pips=round(spread_pips, 2),
            rationale=(
                f"Live spread ({spread_pips:.2f} pips) exceeds ceiling ({max_spread_pips:.2f} pips)."
            ),
        )

    if atr_ratio >= 1.85:
        return RegimeAssessment(
            regime=MarketRegime.HIGH_VOLATILITY,
            adx=round(adx_val, 2),
            atr_ratio=round(atr_ratio, 3),
            bb_width_pct=round(bb_width, 3),
            spread_pips=round(spread_pips, 2),
            rationale=f"Volatility spike detected (ATR ratio {atr_ratio:.2f}x >= 1.85x).",
        )

    ema20_prev = indicators["ema_20"][idx - 3] or ema20
    ema_slope_up = ema20 > ema20_prev

    if adx_val >= adx_trend_threshold:
        if ema20 > ema50 and plus_di > minus_di and ema_slope_up:
            return RegimeAssessment(
                regime=MarketRegime.TRENDING_BULL,
                adx=round(adx_val, 2),
                atr_ratio=round(atr_ratio, 3),
                bb_width_pct=round(bb_width, 3),
                spread_pips=round(spread_pips, 2),
                rationale=(
                    f"Bullish trend: ADX={adx_val:.1f} >= {adx_trend_threshold:.0f}, "
                    f"EMA20 > EMA50, +DI ({plus_di:.1f}) > -DI ({minus_di:.1f})."
                ),
            )
        if ema20 < ema50 and minus_di > plus_di and not ema_slope_up:
            return RegimeAssessment(
                regime=MarketRegime.TRENDING_BEAR,
                adx=round(adx_val, 2),
                atr_ratio=round(atr_ratio, 3),
                bb_width_pct=round(bb_width, 3),
                spread_pips=round(spread_pips, 2),
                rationale=(
                    f"Bearish trend: ADX={adx_val:.1f} >= {adx_trend_threshold:.0f}, "
                    f"EMA20 < EMA50, -DI ({minus_di:.1f}) > +DI ({plus_di:.1f})."
                ),
            )

    return RegimeAssessment(
        regime=MarketRegime.RANGING,
        adx=round(adx_val, 2),
        atr_ratio=round(atr_ratio, 3),
        bb_width_pct=round(bb_width, 3),
        spread_pips=round(spread_pips, 2),
        rationale=(
            f"Range / consolidation: ADX={adx_val:.1f} or directional indicators lack alignment."
        ),
    )
