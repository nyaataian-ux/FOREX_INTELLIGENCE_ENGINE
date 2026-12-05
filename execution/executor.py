"""Guarded DEMO-only order executor with order_check, filling resolution, and safe error handling."""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any, Dict, Optional

from config import AppConfig
from core.logging_config import get_logger
from core.mt5_client import BrokerClient
from core.types import (
    AccountMode,
    OrderRequest,
    OrderResult,
    OrderStatus,
    RiskDecision,
    SignalAction,
    SignalDecision,
)
from data.market_data import MarketSnapshot
from data.persistence import AuditRepository

logger = get_logger("executor")

# Standard MetaTrader 5 trade server return codes
RETCODE_REQUOTE = 10004
RETCODE_DONE = 10009
RETCODE_DONE_PARTIAL = 10010
RETCODE_TIMEOUT = 10012
RETCODE_INVALID_STOPS = 10016


class DemoOrderExecutor:
    """Executes orders strictly on verified DEMO accounts when explicitly enabled and confirmed."""

    def __init__(
        self,
        config: AppConfig,
        broker: BrokerClient,
        repo: AuditRepository,
    ) -> None:
        self._config = config
        self._broker = broker
        self._repo = repo

    def select_filling_mode(self, supported_modes: list[str]) -> str:
        """Select safest broker-supported filling mode."""
        for preferred in ("IOC", "FOK", "RETURN"):
            if preferred in supported_modes:
                return preferred
        return supported_modes[0] if supported_modes else "RETURN"

    def preview_order_check(
        self,
        signal: SignalDecision,
        risk: RiskDecision,
        snapshot: MarketSnapshot,
    ) -> Dict[str, Any]:
        """Run MT5 order_check without transmitting an order."""
        if not risk.approved or risk.suggested_volume <= 0:
            return {"retcode": -1, "comment": "Risk approval required before order_check."}
        if snapshot.tick is None or snapshot.metadata is None:
            return {"retcode": -1, "comment": "Missing live tick or symbol metadata."}

        price = (
            snapshot.tick.ask
            if signal.action == SignalAction.BUY
            else snapshot.tick.bid
        )
        filling = self.select_filling_mode(snapshot.metadata.filling_modes)
        req_dict = {
            "action_type": signal.action.value,
            "symbol": snapshot.metadata.broker_symbol,
            "volume": risk.suggested_volume,
            "price": price,
            "sl": signal.stop_loss,
            "tp": signal.take_profit,
            "deviation": self._config.execution.slippage_points,
            "magic": self._config.execution.magic_number,
            "comment": f"{self._config.execution.order_comment_prefix}_{signal.timeframe}",
            "filling_mode": filling,
        }
        return self._broker.order_check(req_dict)

    def execute_demo_order(
        self,
        signal: SignalDecision,
        risk: RiskDecision,
        snapshot: MarketSnapshot,
        user_confirmed: bool,
        execution_enabled_override: Optional[bool] = None,
        is_automated: bool = False,
        now_utc: Optional[datetime] = None,
    ) -> OrderResult:
        """Validate all safety gates and submit an order to an MT5 DEMO account."""
        now = (now_utc or datetime.now(timezone.utc)).astimezone(timezone.utc)
        req_id = str(uuid.uuid4())
        res_id = str(uuid.uuid4())

        exec_enabled = (
            execution_enabled_override
            if execution_enabled_override is not None
            else self._config.execution.execution_enabled
        )

        def _reject(msg: str, status: OrderStatus = OrderStatus.REJECTED_BY_SAFETY, retcode: int = -1) -> OrderResult:
            self._repo.log_event("WARNING", "EXECUTION_BLOCKED", msg, {"signal_id": signal.signal_id})
            return OrderResult(
                order_result_id=res_id,
                order_request_id=req_id,
                status=status,
                retcode=retcode,
                retcode_description=status.value,
                broker_order_ticket=None,
                broker_deal_ticket=None,
                filled_volume=0.0,
                executed_price=None,
                message=msg,
                responded_at_utc=now,
                raw_response={},
            )

        # Gate 1: Execution enabled
        if not exec_enabled:
            return _reject("Execution is disabled by default (execution_enabled=False).")

        # Gate 2: Persistent kill switch
        if self._repo.is_kill_switch_active():
            return _reject("Emergency kill switch is ACTIVE; all order submissions blocked.")

        # Gate 3: Unreconciled uncertain order lock
        if self._repo.has_unreconciled_uncertain_orders():
            return _reject(
                "An uncertain order requires manual reconciliation before submitting new orders."
            )

        # Gate 4: Explicit DEMO-only account verification
        acct = self._broker.get_account_info()
        if acct is None:
            return _reject("Cannot verify MT5 account info; refusing order.")
        if acct.trade_mode != AccountMode.DEMO:
            self._repo.log_event(
                "CRITICAL",
                "NON_DEMO_BLOCKED",
                f"Blocked order attempt on non-DEMO account mode={acct.trade_mode.value}",
            )
            return _reject(
                f"SAFETY BLOCK: Account mode is {acct.trade_mode.value}. "
                "Initial release strictly refuses any account not explicitly identified as DEMO."
            )

        # Gate 5: Independent risk approval
        if not risk.approved or risk.suggested_volume <= 0:
            return _reject(
                f"Risk manager did not approve trade: {'; '.join(risk.rejection_reasons)}"
            )

        # Gate 6: Automation unlock gate vs manual per-order confirmation
        if is_automated and not self._repo.is_automation_unlocked():
            return _reject(
                "Unattended demo automation is locked until strategy passes walk-forward acceptance criteria."
            )

        if self._config.execution.require_user_confirmation and not user_confirmed:
            return _reject(
                "Visible user confirmation is required before transmitting demo order."
            )

        # Gate 7: Live tick & metadata verification
        if not snapshot.tick_valid or snapshot.tick is None or snapshot.metadata is None:
            return _reject(f"Live tick/metadata unavailable or stale: {snapshot.tick_status_message}")

        if signal.stop_loss is None or signal.take_profit is None:
            return _reject("Missing SL or TP prices on signal.")

        price = (
            snapshot.tick.ask
            if signal.action == SignalAction.BUY
            else snapshot.tick.bid
        )
        filling = self.select_filling_mode(snapshot.metadata.filling_modes)

        order_req = OrderRequest(
            order_request_id=req_id,
            signal_id=signal.signal_id,
            risk_decision_id=risk.risk_decision_id,
            canonical_symbol=signal.canonical_symbol,
            broker_symbol=snapshot.metadata.broker_symbol,
            action=signal.action,
            volume=risk.suggested_volume,
            price=price,
            stop_loss=signal.stop_loss,
            take_profit=signal.take_profit,
            deviation_points=self._config.execution.slippage_points,
            filling_mode=filling,
            magic_number=self._config.execution.magic_number,
            comment=f"{self._config.execution.order_comment_prefix}_{signal.timeframe}",
            created_at_utc=now,
            user_confirmed=user_confirmed,
        )

        mt5_payload = {
            "action_type": order_req.action.value,
            "symbol": order_req.broker_symbol,
            "volume": order_req.volume,
            "price": order_req.price,
            "sl": order_req.stop_loss,
            "tp": order_req.take_profit,
            "deviation": order_req.deviation_points,
            "magic": order_req.magic_number,
            "comment": order_req.comment,
            "filling_mode": order_req.filling_mode,
        }

        # Persist request BEFORE sending to ensure full auditability even on crash/timeout
        self._repo.save_order_request(order_req)

        # Gate 8: Broker order_check
        check_res = self._broker.order_check(mt5_payload)
        if int(check_res.get("retcode", -1)) != 0:
            res = OrderResult(
                order_result_id=res_id,
                order_request_id=req_id,
                status=OrderStatus.REJECTED_BY_ORDER_CHECK,
                retcode=int(check_res.get("retcode", -1)),
                retcode_description="ORDER_CHECK_FAILED",
                broker_order_ticket=None,
                broker_deal_ticket=None,
                filled_volume=0.0,
                executed_price=None,
                message=f"MT5 order_check failed: {check_res.get('comment', '')}",
                responded_at_utc=datetime.now(timezone.utc),
                raw_response=check_res,
            )
            self._repo.save_broker_response(res)
            return res

        # Transmit order (single-shot; NEVER blindly retry on uncertain/timeout!)
        raw_send = self._broker.order_send(mt5_payload)
        retcode = int(raw_send.get("retcode", -999))
        comment = str(raw_send.get("comment", ""))
        filled_vol = float(raw_send.get("volume", 0.0) or 0.0)
        exec_price = float(raw_send.get("price", 0.0) or 0.0) or None
        order_ticket = int(raw_send.get("order", 0) or 0) or None
        deal_ticket = int(raw_send.get("deal", 0) or 0) or None

        if retcode == RETCODE_DONE:
            status = OrderStatus.FILLED
            msg = f"Demo order filled: {filled_vol:.2f} lots @ {exec_price}"
        elif retcode == RETCODE_DONE_PARTIAL:
            status = OrderStatus.PARTIAL_FILL
            msg = (
                f"Demo order partially filled ({filled_vol:.2f} of {order_req.volume:.2f} lots). "
                "Do not blindly resend remaining volume."
            )
        elif retcode == RETCODE_REQUOTE:
            status = OrderStatus.REQUOTE
            msg = f"Broker requote ({comment}); order not filled. Re-evaluate fresh tick before retrying."
        elif retcode == RETCODE_TIMEOUT:
            status = OrderStatus.UNCERTAIN_NEEDS_RECONCILIATION
            msg = (
                "Order timed out; broker execution state is uncertain. "
                "Trading locked until open positions/deals are reconciled."
            )
        elif retcode < 0:
            status = OrderStatus.UNCERTAIN_NEEDS_RECONCILIATION
            msg = f"Uncertain transport response (retcode={retcode}: {comment}). Manual reconciliation required."
        else:
            status = OrderStatus.REJECTED_BY_BROKER
            msg = f"Broker rejected order (retcode={retcode}: {comment})."

        result = OrderResult(
            order_result_id=res_id,
            order_request_id=req_id,
            status=status,
            retcode=retcode,
            retcode_description=status.value,
            broker_order_ticket=order_ticket,
            broker_deal_ticket=deal_ticket,
            filled_volume=filled_vol,
            executed_price=exec_price,
            message=msg,
            responded_at_utc=datetime.now(timezone.utc),
            raw_response=raw_send,
        )
        self._repo.save_broker_response(result)
        self._repo.log_event(
            "INFO" if status == OrderStatus.FILLED else "WARNING",
            "ORDER_RESULT",
            msg,
            {"order_request_id": req_id, "retcode": retcode, "status": status.value},
        )
        logger.info("Order %s completed with status=%s retcode=%s", req_id, status.value, retcode)
        return result
