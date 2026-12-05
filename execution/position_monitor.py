"""Open-position monitoring, account snapshot capture, and drawdown circuit breaker."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from typing import List, Optional

from config import AppConfig
from core.mt5_client import BrokerClient
from core.types import AccountInfo, PositionInfo
from data.persistence import AuditRepository


@dataclass(frozen=True)
class MonitorSnapshot:
    account: Optional[AccountInfo]
    positions: List[PositionInfo]
    daily_loss_pct: float
    total_drawdown_pct: float
    kill_switch_triggered: bool
    warnings: List[str]


class PositionMonitor:
    """Polls live demo positions and account equity, enforcing drawdown kill-switch limits."""

    def __init__(
        self,
        config: AppConfig,
        broker: BrokerClient,
        repo: AuditRepository,
    ) -> None:
        self._config = config
        self._broker = broker
        self._repo = repo

    def poll_and_sync(self, now_utc: Optional[datetime] = None) -> MonitorSnapshot:
        now = (now_utc or datetime.now(timezone.utc)).astimezone(timezone.utc)
        acct = self._broker.get_account_info()
        positions = self._broker.get_open_positions()
        self._repo.sync_positions(positions)

        if acct is None:
            return MonitorSnapshot(
                account=None,
                positions=positions,
                daily_loss_pct=0.0,
                total_drawdown_pct=0.0,
                kill_switch_triggered=self._repo.is_kill_switch_active(),
                warnings=["Account info unavailable; unable to verify drawdown limits."],
            )

        self._repo.save_account_snapshot(acct)
        day_prefix = now.strftime("%Y-%m-%d")
        day_start_eq = self._repo.get_daily_start_equity(day_prefix, acct.balance)
        peak_eq = self._repo.get_peak_equity(max(acct.balance, acct.equity))

        daily_loss_pct = (
            max(0.0, (day_start_eq - acct.equity) / day_start_eq * 100.0)
            if day_start_eq > 0
            else 0.0
        )
        total_dd_pct = (
            max(0.0, (peak_eq - acct.equity) / peak_eq * 100.0)
            if peak_eq > 0
            else 0.0
        )

        warnings: List[str] = []
        triggered = self._repo.is_kill_switch_active()

        if total_dd_pct >= self._config.risk.max_total_drawdown_pct and not triggered:
            reason = (
                f"Auto circuit-breaker: total drawdown {total_dd_pct:.2f}% >= "
                f"{self._config.risk.max_total_drawdown_pct:.2f}%"
            )
            self._repo.activate_kill_switch(reason=reason, actor="position_monitor")
            triggered = True
            warnings.append(reason)

        if daily_loss_pct >= self._config.risk.max_daily_loss_pct and not triggered:
            reason = (
                f"Auto circuit-breaker: daily loss {daily_loss_pct:.2f}% >= "
                f"{self._config.risk.max_daily_loss_pct:.2f}%"
            )
            self._repo.activate_kill_switch(reason=reason, actor="position_monitor")
            triggered = True
            warnings.append(reason)

        return MonitorSnapshot(
            account=acct,
            positions=positions,
            daily_loss_pct=round(daily_loss_pct, 2),
            total_drawdown_pct=round(total_dd_pct, 2),
            kill_switch_triggered=triggered,
            warnings=warnings,
        )
