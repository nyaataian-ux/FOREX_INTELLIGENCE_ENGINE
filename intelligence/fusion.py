"""Signal fusion and abstention engine combining Technical + ML + Regime + News."""

from __future__ import annotations

import hashlib
import json
import uuid
from datetime import datetime, timezone
from typing import List, Optional, Sequence

from config import AppConfig
from core.types import (
    Candle,
    MarketRegime,
    MLAssessment,
    SignalAction,
    SignalDecision,
    TickData,
)
from data.news_adapter import NewsAssessment
from intelligence.indicators import compute_indicator_series
from intelligence.regime import classify_regime
from intelligence.technical_strategy import evaluate_technical_strategy


def fuse_signals(
    canonical_symbol: str,
    broker_symbol: str,
    timeframe: str,
    candles: Sequence[Candle],
    tick: Optional[TickData],
    digits: int,
    pip_size: float,
    ml_assessment: MLAssessment,
    news_assessment: Optional[NewsAssessment],
    config: AppConfig,
    generated_at_utc: Optional[datetime] = None,
    signal_id: Optional[str] = None,
) -> SignalDecision:
    """Combine technical rules, regime, calibrated ML estimate, and news blackout into BUY/SELL/HOLD.

    The engine defaults to HOLD unless all active filters align without conflict.
    """
    now = (generated_at_utc or datetime.now(timezone.utc)).astimezone(timezone.utc)
    sid = signal_id or str(uuid.uuid4())
    last_candle = candles[-1]
    spread_pips = (
        tick.spread_pips
        if tick is not None
        else (last_candle.spread_points * (pip_size / 10.0) / pip_size if pip_size > 0 else 0.0)
    )
    max_spread = config.market.max_spread_pips.get(canonical_symbol.upper(), 2.5)

    indicators = compute_indicator_series(candles)
    regime = classify_regime(
        candles=candles,
        indicators=indicators,
        spread_pips=spread_pips,
        max_spread_pips=max_spread,
        adx_trend_threshold=config.intelligence.adx_trend_threshold,
    )

    # Entry reference uses ASK for buy-side, BID for sell-side after technical direction,
    # or last close / mid as reference when neutral.
    mid_ref = tick.mid if tick is not None else last_candle.close
    tech = evaluate_technical_strategy(
        candles=candles,
        indicators=indicators,
        regime=regime,
        entry_reference=round(mid_ref, digits),
        digits=digits,
        settings=config.intelligence,
    )

    abstention_reasons: List[str] = []
    final_action = tech.action

    if final_action == SignalAction.HOLD:
        abstention_reasons.append("Technical rule engine returned HOLD.")

    # News blackout check (only if real external feed detected a high-impact window)
    news_warning: Optional[str] = None
    if news_assessment is not None:
        if news_assessment.active_blackout:
            final_action = SignalAction.HOLD
            abstention_reasons.append(news_assessment.status_message)
            news_warning = news_assessment.status_message
        elif not news_assessment.feed_available:
            news_warning = news_assessment.status_message

    # Regime abstention enforcement
    if regime.regime in (MarketRegime.SPREAD_BLOWN, MarketRegime.UNKNOWN, MarketRegime.HIGH_VOLATILITY):
        if final_action != SignalAction.HOLD:
            abstention_reasons.append(f"Blocked by market regime: {regime.regime.value}.")
            final_action = SignalAction.HOLD

    # ML fusion gate: if a calibrated model IS available, check for contradiction or excessive uncertainty
    if final_action != SignalAction.HOLD and ml_assessment.available and ml_assessment.prob_up is not None:
        p_up = ml_assessment.prob_up
        p_down = ml_assessment.prob_down or (1.0 - p_up)
        entropy = ml_assessment.uncertainty_entropy or 1.0
        min_edge = config.intelligence.ml_min_direction_edge

        if entropy > config.intelligence.ml_max_entropy_threshold:
            final_action = SignalAction.HOLD
            abstention_reasons.append(
                f"ML uncertainty too high (entropy={entropy:.3f} > {config.intelligence.ml_max_entropy_threshold:.2f})."
            )
        elif final_action == SignalAction.BUY and p_up < (0.50 + min_edge):
            final_action = SignalAction.HOLD
            abstention_reasons.append(
                f"ML calibrated P(up)={p_up:.3f} does not clear threshold {0.50 + min_edge:.2f} to confirm BUY."
            )
        elif final_action == SignalAction.SELL and p_down < (0.50 + min_edge):
            final_action = SignalAction.HOLD
            abstention_reasons.append(
                f"ML calibrated P(down)={p_down:.3f} does not clear threshold {0.50 + min_edge:.2f} to confirm SELL."
            )

    # Adjust exact entry reference, SL, TP to live Bid/Ask if approved BUY/SELL
    entry_ref = round(mid_ref, digits)
    sl = tech.stop_loss
    tp = tech.take_profit
    rr = tech.risk_reward
    if final_action == SignalAction.BUY and tick is not None and tech.atr > 0:
        entry_ref = round(tick.ask, digits)
        sl = round(entry_ref - config.intelligence.atr_stop_multiplier * tech.atr, digits)
        tp = round(entry_ref + config.intelligence.atr_take_profit_multiplier * tech.atr, digits)
        rr = round((tp - entry_ref) / max(1e-9, entry_ref - sl), 2)
    elif final_action == SignalAction.SELL and tick is not None and tech.atr > 0:
        entry_ref = round(tick.bid, digits)
        sl = round(entry_ref + config.intelligence.atr_stop_multiplier * tech.atr, digits)
        tp = round(entry_ref - config.intelligence.atr_take_profit_multiplier * tech.atr, digits)
        rr = round((entry_ref - tp) / max(1e-9, sl - entry_ref), 2)
    elif final_action == SignalAction.HOLD:
        sl = None
        tp = None
        rr = None

    if final_action != SignalAction.HOLD and rr is not None and rr < config.risk.min_risk_reward_ratio:
        abstention_reasons.append(
            f"Risk/Reward {rr:.2f} below minimum {config.risk.min_risk_reward_ratio:.2f}."
        )
        final_action = SignalAction.HOLD
        sl = None
        tp = None
        rr = None

    repro_payload = {
        "symbol": canonical_symbol.upper(),
        "timeframe": timeframe.upper(),
        "candle_ts": last_candle.time_utc.isoformat(),
        "close": last_candle.close,
        "action": final_action.value,
        "tech_score": tech.score,
        "ml_prob_up": ml_assessment.prob_up,
        "regime": regime.regime.value,
    }
    repro_hash = hashlib.sha256(
        json.dumps(repro_payload, sort_keys=True).encode("utf-8")
    ).hexdigest()[:16]

    return SignalDecision(
        signal_id=sid,
        canonical_symbol=canonical_symbol.upper(),
        broker_symbol=broker_symbol,
        timeframe=timeframe.upper(),
        candle_timestamp_utc=last_candle.time_utc,
        generated_at_utc=now,
        action=final_action,
        technical=tech,
        ml=ml_assessment,
        regime=regime,
        entry_reference=entry_ref,
        stop_loss=sl,
        take_profit=tp,
        spread_pips=round(spread_pips, 2),
        atr=round(tech.atr, digits),
        risk_reward=rr,
        technical_rationale=tech.rationale,
        abstention_reasons=abstention_reasons,
        news_warning=news_warning,
        reproducibility_hash=repro_hash,
    )
