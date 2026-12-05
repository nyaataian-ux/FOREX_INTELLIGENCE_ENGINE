"""Transparent rule-based technical strategy engine (with explicit abstention)."""

from __future__ import annotations

from typing import Dict, List, Optional, Sequence

from config import IntelligenceSettings
from core.types import MarketRegime, RegimeAssessment, SignalAction, TechnicalAssessment, Candle


def evaluate_technical_strategy(
    candles: Sequence[Candle],
    indicators: Dict[str, List[Optional[float]]],
    regime: RegimeAssessment,
    entry_reference: float,
    digits: int,
    settings: IntelligenceSettings,
) -> TechnicalAssessment:
    """Evaluate closed-bar trend + momentum + volatility rules with full rationale."""
    idx = len(candles) - 1
    if len(candles) < settings.min_bars_for_analysis:
        return TechnicalAssessment(
            action=SignalAction.HOLD,
            score=0.0,
            rationale=[
                f"Insufficient closed bars ({len(candles)} < {settings.min_bars_for_analysis})."
            ],
            atr=0.0,
            entry_reference=entry_reference,
            stop_loss=None,
            take_profit=None,
            risk_reward=None,
            indicators_snapshot={},
        )

    close = candles[idx].close
    ema20 = indicators["ema_20"][idx]
    ema50 = indicators["ema_50"][idx]
    rsi14 = indicators["rsi_14"][idx]
    macd_hist = indicators["macd_hist"][idx]
    macd_hist_prev = indicators["macd_hist"][idx - 1]
    atr14 = indicators["atr_14"][idx]
    adx14 = indicators["adx_14"][idx]
    bb_upper = indicators["bb_upper"][idx]
    bb_lower = indicators["bb_lower"][idx]

    required = (ema20, ema50, rsi14, macd_hist, macd_hist_prev, atr14, adx14, bb_upper, bb_lower)
    if any(v is None for v in required):
        return TechnicalAssessment(
            action=SignalAction.HOLD,
            score=0.0,
            rationale=["Indicator values still in warmup period."],
            atr=0.0,
            entry_reference=entry_reference,
            stop_loss=None,
            take_profit=None,
            risk_reward=None,
            indicators_snapshot={},
        )

    assert ema20 is not None and ema50 is not None and rsi14 is not None
    assert macd_hist is not None and macd_hist_prev is not None and atr14 is not None
    assert adx14 is not None and bb_upper is not None and bb_lower is not None

    snapshot = {
        "close": round(close, digits),
        "ema_20": round(ema20, digits),
        "ema_50": round(ema50, digits),
        "rsi_14": round(rsi14, 2),
        "macd_hist": round(macd_hist, 6),
        "atr_14": round(atr14, digits),
        "adx_14": round(adx14, 2),
    }

    if atr14 <= 0.0:
        return TechnicalAssessment(
            action=SignalAction.HOLD,
            score=0.0,
            rationale=["ATR is zero; abstaining due to dead market."],
            atr=0.0,
            entry_reference=entry_reference,
            stop_loss=None,
            take_profit=None,
            risk_reward=None,
            indicators_snapshot=snapshot,
        )

    rationale: List[str] = []
    score = 0.0

    # 1. Trend structure
    if ema20 > ema50 and close > ema20:
        score += 0.35
        rationale.append("Bullish trend structure: Close > EMA20 > EMA50 (+0.35)")
    elif ema20 < ema50 and close < ema20:
        score -= 0.35
        rationale.append("Bearish trend structure: Close < EMA20 < EMA50 (-0.35)")
    else:
        rationale.append("Mixed EMA trend structure (0.00)")

    # 2. Momentum (RSI avoids overextended entries)
    if 52.0 <= rsi14 <= 68.0:
        score += 0.25
        rationale.append(f"Constructive bullish RSI={rsi14:.1f} in [52, 68] (+0.25)")
    elif 32.0 <= rsi14 <= 48.0:
        score -= 0.25
        rationale.append(f"Constructive bearish RSI={rsi14:.1f} in [32, 48] (-0.25)")
    elif rsi14 > 72.0:
        score -= 0.15
        rationale.append(f"RSI overbought ({rsi14:.1f} > 72); penalizing longs (-0.15)")
    elif rsi14 < 28.0:
        score += 0.15
        rationale.append(f"RSI oversold ({rsi14:.1f} < 28); penalizing shorts (+0.15)")
    else:
        rationale.append(f"Neutral RSI={rsi14:.1f} (0.00)")

    # 3. MACD histogram impulse
    if macd_hist > 0 and macd_hist > macd_hist_prev:
        score += 0.25
        rationale.append("MACD histogram positive and rising (+0.25)")
    elif macd_hist < 0 and macd_hist < macd_hist_prev:
        score -= 0.25
        rationale.append("MACD histogram negative and falling (-0.25)")
    else:
        rationale.append("MACD histogram lacking directional expansion (0.00)")

    # 4. Regime alignment bonus / penalty
    if regime.regime == MarketRegime.TRENDING_BULL and score > 0:
        score += 0.15
        rationale.append(f"Regime {regime.regime.value} confirms bullish setup (+0.15)")
    elif regime.regime == MarketRegime.TRENDING_BEAR and score < 0:
        score -= 0.15
        rationale.append(f"Regime {regime.regime.value} confirms bearish setup (-0.15)")
    elif regime.regime in (MarketRegime.RANGING, MarketRegime.SPREAD_BLOWN, MarketRegime.HIGH_VOLATILITY):
        rationale.append(f"Regime {regime.regime.value} discourages trend-following entries")

    score = max(-1.0, min(1.0, round(score, 4)))

    # Strict threshold: require multi-factor alignment (>= 0.60 or <= -0.60)
    if regime.regime in (MarketRegime.SPREAD_BLOWN, MarketRegime.UNKNOWN):
        return TechnicalAssessment(
            action=SignalAction.HOLD,
            score=score,
            rationale=rationale + [f"Abstaining due to unfavorable regime: {regime.regime.value}."],
            atr=atr14,
            entry_reference=entry_reference,
            stop_loss=None,
            take_profit=None,
            risk_reward=None,
            indicators_snapshot=snapshot,
        )

    sl_dist = settings.atr_stop_multiplier * atr14
    tp_dist = settings.atr_take_profit_multiplier * atr14
    rr = round(tp_dist / sl_dist, 2) if sl_dist > 0 else 0.0

    if score >= 0.60 and regime.regime == MarketRegime.TRENDING_BULL:
        sl = round(entry_reference - sl_dist, digits)
        tp = round(entry_reference + tp_dist, digits)
        return TechnicalAssessment(
            action=SignalAction.BUY,
            score=score,
            rationale=rationale,
            atr=atr14,
            entry_reference=entry_reference,
            stop_loss=sl,
            take_profit=tp,
            risk_reward=rr,
            indicators_snapshot=snapshot,
        )

    if score <= -0.60 and regime.regime == MarketRegime.TRENDING_BEAR:
        sl = round(entry_reference + sl_dist, digits)
        tp = round(entry_reference - tp_dist, digits)
        return TechnicalAssessment(
            action=SignalAction.SELL,
            score=score,
            rationale=rationale,
            atr=atr14,
            entry_reference=entry_reference,
            stop_loss=sl,
            take_profit=tp,
            risk_reward=rr,
            indicators_snapshot=snapshot,
        )

    return TechnicalAssessment(
        action=SignalAction.HOLD,
        score=score,
        rationale=rationale
        + [f"Technical score ({score:+.2f}) or regime ({regime.regime.value}) insufficient for entry."],
        atr=atr14,
        entry_reference=entry_reference,
        stop_loss=None,
        take_profit=None,
        risk_reward=None,
        indicators_snapshot=snapshot,
    )
