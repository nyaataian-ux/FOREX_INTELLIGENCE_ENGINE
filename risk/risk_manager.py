"""Independent broker-aware RiskManager.

Risk approval is strictly decoupled from signal generation and cannot be
bypassed by technical strategies or ML confidence scores. If any sizing or
exposure parameter cannot be computed safely, the trade is rejected.
"""

from __future__ import annotations

import math
import uuid
from datetime import datetime, timedelta, timezone
from typing import Dict, List, Optional

from config import AppConfig
from core.mt5_client import BrokerClient
from core.types import (
    AccountInfo,
    AccountMode,
    PositionInfo,
    RiskDecision,
    SignalAction,
    SignalDecision,
    SymbolMetadata,
    TickData,
)
from data.market_data import MarketSnapshot
from data.persistence import AuditRepository


def floor_to_step(value: float, step: float) -> float:
    """Round volume strictly DOWN to the broker's volume_step."""
    if step <= 0 or value <= 0:
        return 0.0
    steps = math.floor((value + 1e-12) / step)
    return round(steps * step, 8)


def _currency_exposures(symbol: str, action: SignalAction) -> Dict[str, int]:
    """Return +1 (long) / -1 (short) currency exposure for base and quote currencies."""
    base = symbol[:3].upper()
    quote = symbol[3:6].upper()
    if action == SignalAction.BUY:
        return {base: 1, quote: -1}
    if action == SignalAction.SELL:
        return {base: -1, quote: 1}
    return {}


class RiskManager:
    """Independent pre-trade risk gate and broker-aware position sizer."""

    def __init__(
        self,
        config: AppConfig,
        broker: BrokerClient,
        repo: AuditRepository,
    ) -> None:
        self._config = config
        self._broker = broker
        self._repo = repo

    def evaluate(
        self,
        signal: SignalDecision,
        snapshot: MarketSnapshot,
        account: Optional[AccountInfo],
        open_positions: List[PositionInfo],
        now_utc: Optional[datetime] = None,
    ) -> RiskDecision:
        now = (now_utc or datetime.now(timezone.utc)).astimezone(timezone.utc)
        risk_id = str(uuid.uuid4())
        rejections: List[str] = []
        warnings: List[str] = []
        passed: List[str] = []

        # 1. Persistent emergency kill switch
        if self._repo.is_kill_switch_active():
            reason = self._repo.get_state("kill_switch_reason", "Active")
            rejections.append(f"Emergency kill switch is ACTIVE ({reason}).")
        else:
            passed.append("Kill switch inactive")

        # 2. Unreconciled uncertain order lock
        if self._repo.has_unreconciled_uncertain_orders():
            rejections.append(
                "Unreconciled uncertain order exists in audit log; trading locked until reconciled."
            )
        else:
            passed.append("No unreconciled uncertain orders")

        # 3. Signal action must be directional
        if signal.action == SignalAction.HOLD:
            rejections.append("Signal action is HOLD (no executable direction).")

        # 4. Account & Demo-only check
        if account is None:
            rejections.append("Account information unavailable from broker.")
        else:
            if self._config.execution.demo_only_enforced and account.trade_mode != AccountMode.DEMO:
                rejections.append(
                    f"Non-DEMO account rejected ({account.trade_mode.value}); initial release is DEMO-only."
                )
            else:
                passed.append(f"Account verified ({account.trade_mode.value})")

            if not account.trade_allowed:
                rejections.append("Broker account reports trade_allowed=False.")
            if account.equity <= 0:
                rejections.append(f"Invalid account equity ({account.equity}).")

        # 5. Stale data rejection
        if snapshot.candle_report.is_stale:
            rejections.append(
                f"Candle feed is stale ({snapshot.candle_report.stale_seconds:.0f}s lag)."
            )
        else:
            passed.append("Closed-candle feed fresh")

        if not snapshot.tick_valid or snapshot.tick is None:
            rejections.append(f"Tick data invalid/stale: {snapshot.tick_status_message}")
        else:
            passed.append("Live tick quote fresh")

        # 6. Symbol metadata check
        meta: Optional[SymbolMetadata] = snapshot.metadata
        if meta is None:
            rejections.append(f"Symbol metadata unavailable for {signal.canonical_symbol}.")
        else:
            if meta.trade_mode != "FULL":
                rejections.append(
                    f"Symbol {meta.broker_symbol} trade_mode is {meta.trade_mode} (requires FULL)."
                )
            else:
                passed.append(f"Symbol {meta.broker_symbol} tradable")

        # 7. Session filter (UTC)
        if self._config.risk.enforce_session_filter:
            start_h = self._config.risk.session_start_utc_hour
            end_h = self._config.risk.session_end_utc_hour
            cur_h = now.hour
            in_session = (
                (start_h <= cur_h < end_h)
                if start_h <= end_h
                else (cur_h >= start_h or cur_h < end_h)
            )
            if not in_session:
                rejections.append(
                    f"Outside configured trading session ({start_h:02d}:00-{end_h:02d}:00 UTC; current {cur_h:02d}:00 UTC)."
                )
            else:
                passed.append("Within UTC trading session")

        # 8. Spread ceiling
        tick: Optional[TickData] = snapshot.tick
        max_spread = self._config.market.max_spread_pips.get(signal.canonical_symbol, 2.5)
        if tick is not None and tick.spread_pips > max_spread:
            rejections.append(
                f"Spread {tick.spread_pips:.2f} pips exceeds ceiling {max_spread:.2f} pips."
            )
        elif tick is not None:
            passed.append(f"Spread {tick.spread_pips:.2f} <= {max_spread:.2f} pips")

        # 9 & 10. Daily loss limit & total drawdown limit
        if account is not None and account.equity > 0:
            day_prefix = now.strftime("%Y-%m-%d")
            day_start_eq = self._repo.get_daily_start_equity(day_prefix, account.balance)
            peak_eq = self._repo.get_peak_equity(max(account.balance, account.equity))

            daily_loss_pct = (
                max(0.0, (day_start_eq - account.equity) / day_start_eq * 100.0)
                if day_start_eq > 0
                else 0.0
            )
            total_dd_pct = (
                max(0.0, (peak_eq - account.equity) / peak_eq * 100.0)
                if peak_eq > 0
                else 0.0
            )

            if daily_loss_pct >= self._config.risk.max_daily_loss_pct:
                rejections.append(
                    f"Daily loss limit reached ({daily_loss_pct:.2f}% >= {self._config.risk.max_daily_loss_pct:.2f}%)."
                )
            else:
                passed.append(f"Daily loss {daily_loss_pct:.2f}% within limit")

            if total_dd_pct >= self._config.risk.max_total_drawdown_pct:
                rejections.append(
                    f"Total drawdown limit reached ({total_dd_pct:.2f}% >= {self._config.risk.max_total_drawdown_pct:.2f}%)."
                )
            else:
                passed.append(f"Total drawdown {total_dd_pct:.2f}% within limit")

        # 11. Max open positions
        if len(open_positions) >= self._config.risk.max_open_positions:
            rejections.append(
                f"Max open positions reached ({len(open_positions)} >= {self._config.risk.max_open_positions})."
            )
        else:
            passed.append(
                f"Open positions {len(open_positions)} < {self._config.risk.max_open_positions}"
            )

        # 12. Correlated currency exposure
        if signal.action in (SignalAction.BUY, SignalAction.SELL):
            ccy_net: Dict[str, int] = {}
            for pos in open_positions:
                for ccy, dir_sign in _currency_exposures(pos.canonical_symbol, pos.action).items():
                    ccy_net[ccy] = ccy_net.get(ccy, 0) + dir_sign
            cand_exp = _currency_exposures(signal.canonical_symbol, signal.action)
            corr_breach = False
            for ccy, dir_sign in cand_exp.items():
                projected = abs(ccy_net.get(ccy, 0) + dir_sign)
                if projected > self._config.risk.max_correlated_currency_exposure:
                    rejections.append(
                        f"Correlated exposure cap exceeded for {ccy} (projected net={projected} > {self._config.risk.max_correlated_currency_exposure})."
                    )
                    corr_breach = True
            if not corr_breach:
                passed.append("Correlated currency exposure within limits")

        # 13. Duplicate order protection
        if signal.action in (SignalAction.BUY, SignalAction.SELL):
            has_same_pos = any(
                p.canonical_symbol == signal.canonical_symbol and p.action == signal.action
                for p in open_positions
            )
            if has_same_pos:
                rejections.append(
                    f"Duplicate position protection: already holding {signal.action.value} on {signal.canonical_symbol}."
                )
            cooldown_since = now - timedelta(
                seconds=self._config.risk.duplicate_order_cooldown_seconds
            )
            recent = self._repo.get_recent_order_for_symbol_direction(
                signal.canonical_symbol, signal.action.value, cooldown_since
            )
            if recent is not None:
                rejections.append(
                    f"Duplicate order cooldown active for {signal.canonical_symbol} {signal.action.value}."
                )
            if not has_same_pos and recent is None:
                passed.append("Duplicate order check clear")

        # 14 & 15. Stop-loss, take-profit, stops_level, freeze_level, R:R
        entry_price = 0.0
        if tick is not None and signal.action == SignalAction.BUY:
            entry_price = tick.ask
        elif tick is not None and signal.action == SignalAction.SELL:
            entry_price = tick.bid
        else:
            entry_price = signal.entry_reference

        if signal.stop_loss is None or signal.take_profit is None:
            if signal.action != SignalAction.HOLD:
                rejections.append("Missing stop_loss or take_profit on directional signal.")
        elif meta is not None and signal.action in (SignalAction.BUY, SignalAction.SELL):
            min_stop_dist = max(meta.stops_level_points, meta.freeze_level_points) * meta.point
            sl_dist = abs(entry_price - signal.stop_loss)
            tp_dist = abs(signal.take_profit - entry_price)

            if signal.action == SignalAction.BUY and not (
                signal.stop_loss < entry_price < signal.take_profit
            ):
                rejections.append("Invalid BUY bracket: require SL < entry < TP.")
            elif signal.action == SignalAction.SELL and not (
                signal.take_profit < entry_price < signal.stop_loss
            ):
                rejections.append("Invalid SELL bracket: require TP < entry < SL.")
            elif sl_dist < min_stop_dist or tp_dist < min_stop_dist:
                rejections.append(
                    f"SL/TP violates broker stops/freeze level (min={min_stop_dist:.5f})."
                )
            else:
                rr = tp_dist / sl_dist if sl_dist > 0 else 0.0
                if rr < self._config.risk.min_risk_reward_ratio:
                    rejections.append(
                        f"Risk/Reward {rr:.2f} < minimum {self._config.risk.min_risk_reward_ratio:.2f}."
                    )
                else:
                    passed.append(f"SL/TP & R:R ({rr:.2f}) valid")

        # 16 & 17. Broker-aware volume sizing via calc_profit and calc_margin
        suggested_volume = 0.0
        risk_amount = 0.0
        risk_pct = 0.0
        est_margin = 0.0

        if (
            not rejections
            and account is not None
            and meta is not None
            and signal.stop_loss is not None
            and signal.action in (SignalAction.BUY, SignalAction.SELL)
        ):
            max_risk_money = account.equity * (self._config.risk.risk_per_trade_pct / 100.0)
            pnl_one_lot = self._broker.calc_profit(
                signal.canonical_symbol,
                signal.action,
                1.0,
                entry_price,
                signal.stop_loss,
            )
            if pnl_one_lot is None or pnl_one_lot >= 0.0:
                rejections.append(
                    "Unable to compute valid stop-loss risk via broker calc_profit(); rejecting safely."
                )
            else:
                loss_per_lot = abs(pnl_one_lot)
                raw_vol = max_risk_money / loss_per_lot if loss_per_lot > 0 else 0.0
                floored = floor_to_step(raw_vol, meta.volume_step)
                capped = min(floored, meta.volume_max)

                if capped < meta.volume_min:
                    rejections.append(
                        f"Risk-managed volume ({capped:.4f}) is below broker minimum ({meta.volume_min:.2f}); "
                        "refusing to oversize beyond risk budget."
                    )
                else:
                    # Verify actual stop loss money & margin for capped volume
                    actual_pnl = self._broker.calc_profit(
                        signal.canonical_symbol,
                        signal.action,
                        capped,
                        entry_price,
                        signal.stop_loss,
                    )
                    margin_req = self._broker.calc_margin(
                        signal.canonical_symbol, signal.action, capped, entry_price
                    )
                    if actual_pnl is None or margin_req is None:
                        rejections.append("Broker calc_profit/calc_margin failed for final volume.")
                    elif margin_req > account.margin_free:
                        rejections.append(
                            f"Insufficient free margin (required={margin_req:.2f}, free={account.margin_free:.2f})."
                        )
                    else:
                        projected_margin_level = (
                            account.equity / (account.margin + margin_req) * 100.0
                            if (account.margin + margin_req) > 0
                            else 9999.0
                        )
                        if projected_margin_level < self._config.risk.min_free_margin_level_pct:
                            rejections.append(
                                f"Projected margin level {projected_margin_level:.1f}% < floor {self._config.risk.min_free_margin_level_pct:.1f}%."
                            )
                        else:
                            suggested_volume = capped
                            risk_amount = round(abs(actual_pnl), 2)
                            risk_pct = round(risk_amount / account.equity * 100.0, 4)
                            est_margin = round(margin_req, 2)
                            passed.append(
                                f"Broker-sized volume={suggested_volume:.2f} lots (risk=${risk_amount:.2f}, {risk_pct:.2f}%)"
                            )

        approved = len(rejections) == 0 and suggested_volume > 0.0
        decision = RiskDecision(
            risk_decision_id=risk_id,
            signal_id=signal.signal_id,
            evaluated_at_utc=now,
            approved=approved,
            suggested_volume=suggested_volume if approved else 0.0,
            risk_amount_account_ccy=risk_amount if approved else 0.0,
            risk_pct_of_equity=risk_pct if approved else 0.0,
            estimated_margin=est_margin if approved else 0.0,
            rejection_reasons=rejections,
            warnings=warnings,
            checks_passed=passed,
        )
        self._repo.save_risk_decision(decision)
        return decision
