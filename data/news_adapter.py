"""Separate, timestamped fundamental / economic calendar news module.

CRITICAL POLICY: This module NEVER fabricates news events, forecasts, or headlines.
If no verified external calendar JSON file is supplied or the feed is stale, it
explicitly reports that no verified fundamental feed is loaded and applies no
fabricated directional bias.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import List, Optional


@dataclass(frozen=True)
class EconomicEvent:
    event_id: str
    currency: str
    title: str
    impact: str  # HIGH | MEDIUM | LOW
    scheduled_utc: datetime
    source: str
    actual: Optional[str] = None
    forecast: Optional[str] = None
    previous: Optional[str] = None


@dataclass(frozen=True)
class NewsAssessment:
    feed_available: bool
    feed_timestamp_utc: Optional[datetime]
    active_blackout: bool
    blocking_events: List[EconomicEvent]
    status_message: str


class TimestampedNewsAdapter:
    """Reads externally sourced, timestamped economic calendar JSON feeds."""

    def __init__(self, feed_path: Optional[Path] = None, blackout_minutes: int = 30) -> None:
        self._feed_path = feed_path
        self._blackout_minutes = blackout_minutes

    def evaluate_symbol(
        self, canonical_symbol: str, now_utc: datetime
    ) -> NewsAssessment:
        if self._feed_path is None or not self._feed_path.exists():
            return NewsAssessment(
                feed_available=False,
                feed_timestamp_utc=None,
                active_blackout=False,
                blocking_events=[],
                status_message=(
                    "No external timestamped news feed configured; technical/ML analysis "
                    "proceeds without fabricated news."
                ),
            )

        payload = json.loads(self._feed_path.read_text(encoding="utf-8"))
        fetched_at = datetime.fromisoformat(
            str(payload["fetched_at_utc"]).replace("Z", "+00:00")
        ).astimezone(timezone.utc)

        age_hours = (now_utc.astimezone(timezone.utc) - fetched_at).total_seconds() / 3600.0
        if age_hours > 24.0:
            return NewsAssessment(
                feed_available=False,
                feed_timestamp_utc=fetched_at,
                active_blackout=False,
                blocking_events=[],
                status_message=f"External news feed is stale ({age_hours:.1f}h old); ignored.",
            )

        base_ccy = canonical_symbol[:3].upper()
        quote_ccy = canonical_symbol[3:6].upper()
        blocking: List[EconomicEvent] = []
        window_sec = self._blackout_minutes * 60.0

        for item in payload.get("events", []):
            ccy = str(item.get("currency", "")).upper()
            impact = str(item.get("impact", "LOW")).upper()
            if ccy not in (base_ccy, quote_ccy) or impact != "HIGH":
                continue
            ev_time = datetime.fromisoformat(
                str(item["scheduled_utc"]).replace("Z", "+00:00")
            ).astimezone(timezone.utc)
            if abs((ev_time - now_utc.astimezone(timezone.utc)).total_seconds()) <= window_sec:
                blocking.append(
                    EconomicEvent(
                        event_id=str(item.get("event_id", "")),
                        currency=ccy,
                        title=str(item.get("title", "")),
                        impact=impact,
                        scheduled_utc=ev_time,
                        source=str(item.get("source", "external_json")),
                        actual=item.get("actual"),
                        forecast=item.get("forecast"),
                        previous=item.get("previous"),
                    )
                )

        if blocking:
            titles = "; ".join(f"{e.currency} {e.title}" for e in blocking)
            return NewsAssessment(
                feed_available=True,
                feed_timestamp_utc=fetched_at,
                active_blackout=True,
                blocking_events=blocking,
                status_message=f"High-impact news blackout active: {titles}",
            )

        return NewsAssessment(
            feed_available=True,
            feed_timestamp_utc=fetched_at,
            active_blackout=False,
            blocking_events=[],
            status_message="External news feed verified; no high-impact event within blackout window.",
        )
