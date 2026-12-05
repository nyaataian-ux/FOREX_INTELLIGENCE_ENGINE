"""Market data acquisition service combining BrokerClient, validation, and SQLite caching."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Optional

from config import MarketSettings
from core.mt5_client import BrokerClient
from core.types import SymbolMetadata, TickData
from data.persistence import AuditRepository
from data.validation import (
    ValidationReport,
    validate_and_filter_candles,
    validate_tick_freshness,
)


@dataclass(frozen=True)
class MarketSnapshot:
    canonical_symbol: str
    metadata: Optional[SymbolMetadata]
    tick: Optional[TickData]
    tick_valid: bool
    tick_age_seconds: float
    tick_status_message: str
    candle_report: ValidationReport


class MarketDataService:
    """Retrieves, validates, and caches closed historical bars and live ticks."""

    def __init__(
        self,
        broker: BrokerClient,
        repo: AuditRepository,
        market_settings: MarketSettings,
    ) -> None:
        self._broker = broker
        self._repo = repo
        self._market = market_settings

    def fetch_snapshot(
        self,
        canonical_symbol: str,
        timeframe: str,
        count: Optional[int] = None,
        now_utc: Optional[datetime] = None,
    ) -> MarketSnapshot:
        now = (now_utc or datetime.now(timezone.utc)).astimezone(timezone.utc)
        n_bars = count or self._market.candles_to_fetch
        sym = canonical_symbol.upper()
        tf = timeframe.upper()

        meta = self._broker.get_symbol_metadata(sym)
        tick = self._broker.get_tick(sym)
        tick_valid, tick_age, tick_msg = validate_tick_freshness(
            tick, now, stale_max_seconds=self._market.stale_data_max_seconds
        )

        raw_candles = self._broker.get_rates(sym, tf, n_bars)
        report = validate_and_filter_candles(
            raw_candles=raw_candles,
            timeframe=tf,
            now_utc=now,
            stale_max_seconds=self._market.stale_data_max_seconds,
        )
        if report.valid_closed_candles:
            self._repo.save_candles(report.valid_closed_candles)

        return MarketSnapshot(
            canonical_symbol=sym,
            metadata=meta,
            tick=tick,
            tick_valid=tick_valid,
            tick_age_seconds=tick_age,
            tick_status_message=tick_msg,
            candle_report=report,
        )
