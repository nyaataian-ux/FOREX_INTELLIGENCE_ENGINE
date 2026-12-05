"""SQLite persistence and immutable audit trail for Forex Intelligence Engine."""

from __future__ import annotations

import json
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional

from core.types import (
    AccountInfo,
    Candle,
    OrderRequest,
    OrderResult,
    PositionInfo,
    RiskDecision,
    SignalDecision,
    WalkForwardReport,
)


def _utc_iso(dt: Optional[datetime] = None) -> str:
    val = dt or datetime.now(timezone.utc)
    return val.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class AuditRepository:
    """SQLite WAL-mode repository storing candles, signals, risk decisions, orders, and system state."""

    def __init__(self, db_path: Path) -> None:
        self._db_path = db_path
        self._db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self._db_path), timeout=15.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA foreign_keys=ON;")
        return conn

    @contextmanager
    def _connection(self) -> Iterator[sqlite3.Connection]:
        conn = self._connect()
        try:
            yield conn
            conn.commit()
        finally:
            conn.close()

    def _init_schema(self) -> None:
        with self._connection() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS candles (
                    symbol TEXT NOT NULL,
                    timeframe TEXT NOT NULL,
                    time_utc TEXT NOT NULL,
                    open REAL NOT NULL,
                    high REAL NOT NULL,
                    low REAL NOT NULL,
                    close REAL NOT NULL,
                    tick_volume INTEGER NOT NULL,
                    spread_points INTEGER NOT NULL,
                    real_volume INTEGER NOT NULL,
                    PRIMARY KEY (symbol, timeframe, time_utc)
                );

                CREATE TABLE IF NOT EXISTS signals (
                    signal_id TEXT PRIMARY KEY,
                    canonical_symbol TEXT NOT NULL,
                    broker_symbol TEXT NOT NULL,
                    timeframe TEXT NOT NULL,
                    candle_timestamp_utc TEXT NOT NULL,
                    generated_at_utc TEXT NOT NULL,
                    action TEXT NOT NULL,
                    regime TEXT NOT NULL,
                    entry_reference REAL NOT NULL,
                    stop_loss REAL,
                    take_profit REAL,
                    spread_pips REAL NOT NULL,
                    atr REAL NOT NULL,
                    risk_reward REAL,
                    technical_score REAL NOT NULL,
                    ml_prob_up REAL,
                    ml_model_version TEXT NOT NULL,
                    technical_rationale_json TEXT NOT NULL,
                    abstention_reasons_json TEXT NOT NULL,
                    news_warning TEXT,
                    reproducibility_hash TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS model_versions (
                    model_version TEXT PRIMARY KEY,
                    symbol TEXT NOT NULL,
                    timeframe TEXT NOT NULL,
                    feature_schema_version TEXT NOT NULL,
                    algorithm TEXT NOT NULL,
                    calibration_method TEXT NOT NULL,
                    trained_at_utc TEXT NOT NULL,
                    train_samples INTEGER NOT NULL,
                    val_samples INTEGER NOT NULL,
                    test_samples INTEGER NOT NULL,
                    artifact_path TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS model_metrics (
                    metric_id TEXT PRIMARY KEY,
                    model_version TEXT NOT NULL,
                    split_name TEXT NOT NULL,
                    accuracy REAL NOT NULL,
                    roc_auc REAL,
                    brier_score REAL,
                    log_loss_val REAL,
                    recorded_at_utc TEXT NOT NULL,
                    FOREIGN KEY (model_version) REFERENCES model_versions(model_version)
                );

                CREATE TABLE IF NOT EXISTS risk_decisions (
                    risk_decision_id TEXT PRIMARY KEY,
                    signal_id TEXT NOT NULL,
                    evaluated_at_utc TEXT NOT NULL,
                    approved INTEGER NOT NULL,
                    suggested_volume REAL NOT NULL,
                    risk_amount_account_ccy REAL NOT NULL,
                    risk_pct_of_equity REAL NOT NULL,
                    estimated_margin REAL NOT NULL,
                    rejection_reasons_json TEXT NOT NULL,
                    warnings_json TEXT NOT NULL,
                    checks_passed_json TEXT NOT NULL,
                    FOREIGN KEY (signal_id) REFERENCES signals(signal_id)
                );

                CREATE TABLE IF NOT EXISTS order_requests (
                    order_request_id TEXT PRIMARY KEY,
                    signal_id TEXT NOT NULL,
                    risk_decision_id TEXT NOT NULL,
                    canonical_symbol TEXT NOT NULL,
                    broker_symbol TEXT NOT NULL,
                    action TEXT NOT NULL,
                    volume REAL NOT NULL,
                    price REAL NOT NULL,
                    stop_loss REAL NOT NULL,
                    take_profit REAL NOT NULL,
                    deviation_points INTEGER NOT NULL,
                    filling_mode TEXT NOT NULL,
                    magic_number INTEGER NOT NULL,
                    comment TEXT NOT NULL,
                    user_confirmed INTEGER NOT NULL,
                    created_at_utc TEXT NOT NULL,
                    FOREIGN KEY (signal_id) REFERENCES signals(signal_id),
                    FOREIGN KEY (risk_decision_id) REFERENCES risk_decisions(risk_decision_id)
                );

                CREATE TABLE IF NOT EXISTS broker_responses (
                    order_result_id TEXT PRIMARY KEY,
                    order_request_id TEXT NOT NULL,
                    status TEXT NOT NULL,
                    retcode INTEGER NOT NULL,
                    retcode_description TEXT NOT NULL,
                    broker_order_ticket INTEGER,
                    broker_deal_ticket INTEGER,
                    filled_volume REAL NOT NULL,
                    executed_price REAL,
                    message TEXT NOT NULL,
                    raw_response_json TEXT NOT NULL,
                    responded_at_utc TEXT NOT NULL,
                    FOREIGN KEY (order_request_id) REFERENCES order_requests(order_request_id)
                );

                CREATE TABLE IF NOT EXISTS positions (
                    ticket INTEGER PRIMARY KEY,
                    broker_symbol TEXT NOT NULL,
                    canonical_symbol TEXT NOT NULL,
                    action TEXT NOT NULL,
                    volume REAL NOT NULL,
                    open_price REAL NOT NULL,
                    current_price REAL NOT NULL,
                    stop_loss REAL NOT NULL,
                    take_profit REAL NOT NULL,
                    profit REAL NOT NULL,
                    swap REAL NOT NULL,
                    magic_number INTEGER NOT NULL,
                    opened_at_utc TEXT NOT NULL,
                    updated_at_utc TEXT NOT NULL,
                    is_open INTEGER NOT NULL
                );

                CREATE TABLE IF NOT EXISTS account_snapshots (
                    snapshot_id TEXT PRIMARY KEY,
                    login INTEGER NOT NULL,
                    server TEXT NOT NULL,
                    trade_mode TEXT NOT NULL,
                    currency TEXT NOT NULL,
                    balance REAL NOT NULL,
                    equity REAL NOT NULL,
                    margin REAL NOT NULL,
                    margin_free REAL NOT NULL,
                    margin_level REAL NOT NULL,
                    captured_at_utc TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS config_changes (
                    change_id TEXT PRIMARY KEY,
                    changed_by TEXT NOT NULL,
                    key_name TEXT NOT NULL,
                    old_value TEXT NOT NULL,
                    new_value TEXT NOT NULL,
                    reason TEXT NOT NULL,
                    changed_at_utc TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS app_events (
                    event_id TEXT PRIMARY KEY,
                    level TEXT NOT NULL,
                    category TEXT NOT NULL,
                    message TEXT NOT NULL,
                    metadata_json TEXT NOT NULL,
                    created_at_utc TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS system_state (
                    state_key TEXT PRIMARY KEY,
                    state_value TEXT NOT NULL,
                    updated_at_utc TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS walk_forward_reports (
                    report_id TEXT PRIMARY KEY,
                    symbol TEXT NOT NULL,
                    timeframe TEXT NOT NULL,
                    folds_count INTEGER NOT NULL,
                    oos_return_pct REAL NOT NULL,
                    oos_profit_factor REAL NOT NULL,
                    oos_drawdown_pct REAL NOT NULL,
                    oos_sharpe REAL NOT NULL,
                    oos_trades INTEGER NOT NULL,
                    acceptance_passed INTEGER NOT NULL,
                    acceptance_reasons_json TEXT NOT NULL,
                    created_at_utc TEXT NOT NULL
                );
                """
            )
            # Initialize default persistent safety flags if not present
            now = _utc_iso()
            conn.execute(
                "INSERT OR IGNORE INTO system_state (state_key, state_value, updated_at_utc) VALUES (?, ?, ?)",
                ("kill_switch_active", "false", now),
            )
            conn.execute(
                "INSERT OR IGNORE INTO system_state (state_key, state_value, updated_at_utc) VALUES (?, ?, ?)",
                ("kill_switch_reason", "", now),
            )
            conn.execute(
                "INSERT OR IGNORE INTO system_state (state_key, state_value, updated_at_utc) VALUES (?, ?, ?)",
                ("automation_unlocked", "false", now),
            )

    def get_state(self, key: str, default: str = "") -> str:
        with self._connection() as conn:
            row = conn.execute(
                "SELECT state_value FROM system_state WHERE state_key = ?", (key,)
            ).fetchone()
            return str(row["state_value"]) if row else default

    def set_state(self, key: str, value: str, actor: str = "system", reason: str = "") -> None:
        old_val = self.get_state(key, "")
        now = _utc_iso()
        with self._connection() as conn:
            conn.execute(
                """
                INSERT INTO system_state (state_key, state_value, updated_at_utc)
                VALUES (?, ?, ?)
                ON CONFLICT(state_key) DO UPDATE SET state_value=excluded.state_value, updated_at_utc=excluded.updated_at_utc
                """,
                (key, value, now),
            )
            if old_val != value:
                conn.execute(
                    """
                    INSERT INTO config_changes (change_id, changed_by, key_name, old_value, new_value, reason, changed_at_utc)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (str(uuid.uuid4()), actor, key, old_val, value, reason, now),
                )

    def is_kill_switch_active(self) -> bool:
        return self.get_state("kill_switch_active", "false").lower() == "true"

    def activate_kill_switch(self, reason: str, actor: str = "operator") -> None:
        self.set_state("kill_switch_active", "true", actor=actor, reason=reason)
        self.set_state("kill_switch_reason", reason, actor=actor, reason=reason)
        self.log_event("CRITICAL", "KILL_SWITCH", f"Kill switch activated: {reason}", {"actor": actor})

    def reset_kill_switch(self, actor: str = "operator", reason: str = "Manual reset") -> None:
        self.set_state("kill_switch_active", "false", actor=actor, reason=reason)
        self.set_state("kill_switch_reason", "", actor=actor, reason=reason)
        self.log_event("WARNING", "KILL_SWITCH", f"Kill switch reset by {actor}: {reason}", {"actor": actor})

    def is_automation_unlocked(self) -> bool:
        return self.get_state("automation_unlocked", "false").lower() == "true"

    def save_candles(self, candles: List[Candle]) -> int:
        if not candles:
            return 0
        rows = [
            (
                c.symbol,
                c.timeframe,
                _utc_iso(c.time_utc),
                c.open,
                c.high,
                c.low,
                c.close,
                c.tick_volume,
                c.spread_points,
                c.real_volume,
            )
            for c in candles
        ]
        with self._connection() as conn:
            conn.executemany(
                """
                INSERT OR REPLACE INTO candles
                (symbol, timeframe, time_utc, open, high, low, close, tick_volume, spread_points, real_volume)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                rows,
            )
        return len(rows)

    def load_candles(self, symbol: str, timeframe: str, limit: int = 1000) -> List[Candle]:
        with self._connection() as conn:
            rows = conn.execute(
                """
                SELECT * FROM (
                    SELECT * FROM candles
                    WHERE symbol = ? AND timeframe = ?
                    ORDER BY time_utc DESC
                    LIMIT ?
                ) ORDER BY time_utc ASC
                """,
                (symbol.upper(), timeframe.upper(), limit),
            ).fetchall()
        return [
            Candle(
                symbol=r["symbol"],
                timeframe=r["timeframe"],
                time_utc=datetime.fromisoformat(r["time_utc"].replace("Z", "+00:00")),
                open=float(r["open"]),
                high=float(r["high"]),
                low=float(r["low"]),
                close=float(r["close"]),
                tick_volume=int(r["tick_volume"]),
                spread_points=int(r["spread_points"]),
                real_volume=int(r["real_volume"]),
                is_closed=True,
            )
            for r in rows
        ]

    def save_signal(self, sig: SignalDecision) -> None:
        with self._connection() as conn:
            conn.execute(
                """
                INSERT OR REPLACE INTO signals (
                    signal_id, canonical_symbol, broker_symbol, timeframe,
                    candle_timestamp_utc, generated_at_utc, action, regime,
                    entry_reference, stop_loss, take_profit, spread_pips, atr,
                    risk_reward, technical_score, ml_prob_up, ml_model_version,
                    technical_rationale_json, abstention_reasons_json, news_warning,
                    reproducibility_hash
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    sig.signal_id,
                    sig.canonical_symbol,
                    sig.broker_symbol,
                    sig.timeframe,
                    _utc_iso(sig.candle_timestamp_utc),
                    _utc_iso(sig.generated_at_utc),
                    sig.action.value,
                    sig.regime.regime.value,
                    sig.entry_reference,
                    sig.stop_loss,
                    sig.take_profit,
                    sig.spread_pips,
                    sig.atr,
                    sig.risk_reward,
                    sig.technical.score,
                    sig.ml.prob_up,
                    sig.ml.model_version,
                    json.dumps(sig.technical_rationale),
                    json.dumps(sig.abstention_reasons),
                    sig.news_warning,
                    sig.reproducibility_hash,
                ),
            )

    def save_risk_decision(self, risk: RiskDecision) -> None:
        with self._connection() as conn:
            conn.execute(
                """
                INSERT OR REPLACE INTO risk_decisions (
                    risk_decision_id, signal_id, evaluated_at_utc, approved,
                    suggested_volume, risk_amount_account_ccy, risk_pct_of_equity,
                    estimated_margin, rejection_reasons_json, warnings_json, checks_passed_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    risk.risk_decision_id,
                    risk.signal_id,
                    _utc_iso(risk.evaluated_at_utc),
                    1 if risk.approved else 0,
                    risk.suggested_volume,
                    risk.risk_amount_account_ccy,
                    risk.risk_pct_of_equity,
                    risk.estimated_margin,
                    json.dumps(risk.rejection_reasons),
                    json.dumps(risk.warnings),
                    json.dumps(risk.checks_passed),
                ),
            )

    def save_order_request(self, req: OrderRequest) -> None:
        with self._connection() as conn:
            conn.execute(
                """
                INSERT INTO order_requests (
                    order_request_id, signal_id, risk_decision_id, canonical_symbol,
                    broker_symbol, action, volume, price, stop_loss, take_profit,
                    deviation_points, filling_mode, magic_number, comment,
                    user_confirmed, created_at_utc
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    req.order_request_id,
                    req.signal_id,
                    req.risk_decision_id,
                    req.canonical_symbol,
                    req.broker_symbol,
                    req.action.value,
                    req.volume,
                    req.price,
                    req.stop_loss,
                    req.take_profit,
                    req.deviation_points,
                    req.filling_mode,
                    req.magic_number,
                    req.comment,
                    1 if req.user_confirmed else 0,
                    _utc_iso(req.created_at_utc),
                ),
            )

    def save_broker_response(self, res: OrderResult) -> None:
        with self._connection() as conn:
            conn.execute(
                """
                INSERT INTO broker_responses (
                    order_result_id, order_request_id, status, retcode,
                    retcode_description, broker_order_ticket, broker_deal_ticket,
                    filled_volume, executed_price, message, raw_response_json, responded_at_utc
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    res.order_result_id,
                    res.order_request_id,
                    res.status.value,
                    res.retcode,
                    res.retcode_description,
                    res.broker_order_ticket,
                    res.broker_deal_ticket,
                    res.filled_volume,
                    res.executed_price,
                    res.message,
                    json.dumps(res.raw_response),
                    _utc_iso(res.responded_at_utc),
                ),
            )

    def save_account_snapshot(self, acct: AccountInfo) -> None:
        with self._connection() as conn:
            conn.execute(
                """
                INSERT INTO account_snapshots (
                    snapshot_id, login, server, trade_mode, currency,
                    balance, equity, margin, margin_free, margin_level, captured_at_utc
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    str(uuid.uuid4()),
                    acct.login,
                    acct.server,
                    acct.trade_mode.value,
                    acct.currency,
                    acct.balance,
                    acct.equity,
                    acct.margin,
                    acct.margin_free,
                    acct.margin_level,
                    _utc_iso(acct.timestamp_utc),
                ),
            )

    def sync_positions(self, open_positions: List[PositionInfo]) -> None:
        now = _utc_iso()
        open_tickets = {p.ticket for p in open_positions}
        with self._connection() as conn:
            existing = conn.execute(
                "SELECT ticket FROM positions WHERE is_open = 1"
            ).fetchall()
            for row in existing:
                if int(row["ticket"]) not in open_tickets:
                    conn.execute(
                        "UPDATE positions SET is_open = 0, updated_at_utc = ? WHERE ticket = ?",
                        (now, int(row["ticket"])),
                    )
            for p in open_positions:
                conn.execute(
                    """
                    INSERT INTO positions (
                        ticket, broker_symbol, canonical_symbol, action, volume,
                        open_price, current_price, stop_loss, take_profit,
                        profit, swap, magic_number, opened_at_utc, updated_at_utc, is_open
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
                    ON CONFLICT(ticket) DO UPDATE SET
                        current_price=excluded.current_price,
                        stop_loss=excluded.stop_loss,
                        take_profit=excluded.take_profit,
                        profit=excluded.profit,
                        swap=excluded.swap,
                        updated_at_utc=excluded.updated_at_utc,
                        is_open=1
                    """,
                    (
                        p.ticket,
                        p.broker_symbol,
                        p.canonical_symbol,
                        p.action.value,
                        p.volume,
                        p.open_price,
                        p.current_price,
                        p.stop_loss,
                        p.take_profit,
                        p.profit,
                        p.swap,
                        p.magic_number,
                        _utc_iso(p.opened_at_utc),
                        now,
                    ),
                )

    def save_model_version_and_metrics(
        self,
        model_version: str,
        symbol: str,
        timeframe: str,
        feature_schema_version: str,
        algorithm: str,
        calibration_method: str,
        train_samples: int,
        val_samples: int,
        test_samples: int,
        artifact_path: str,
        split_metrics: Dict[str, Dict[str, Optional[float]]],
    ) -> None:
        now = _utc_iso()
        with self._connection() as conn:
            conn.execute(
                """
                INSERT OR REPLACE INTO model_versions (
                    model_version, symbol, timeframe, feature_schema_version,
                    algorithm, calibration_method, trained_at_utc,
                    train_samples, val_samples, test_samples, artifact_path
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    model_version,
                    symbol,
                    timeframe,
                    feature_schema_version,
                    algorithm,
                    calibration_method,
                    now,
                    train_samples,
                    val_samples,
                    test_samples,
                    artifact_path,
                ),
            )
            for split_name, metrics in split_metrics.items():
                conn.execute(
                    """
                    INSERT INTO model_metrics (
                        metric_id, model_version, split_name, accuracy, roc_auc,
                        brier_score, log_loss_val, recorded_at_utc
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        str(uuid.uuid4()),
                        model_version,
                        split_name,
                        float(metrics.get("accuracy") or 0.0),
                        metrics.get("roc_auc"),
                        metrics.get("brier_score"),
                        metrics.get("log_loss"),
                        now,
                    ),
                )

    def save_walk_forward_report(self, report: WalkForwardReport) -> None:
        now = _utc_iso()
        with self._connection() as conn:
            conn.execute(
                """
                INSERT INTO walk_forward_reports (
                    report_id, symbol, timeframe, folds_count, oos_return_pct,
                    oos_profit_factor, oos_drawdown_pct, oos_sharpe, oos_trades,
                    acceptance_passed, acceptance_reasons_json, created_at_utc
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    str(uuid.uuid4()),
                    report.symbol,
                    report.timeframe,
                    report.folds_count,
                    report.oos_combined.net_return_pct,
                    report.oos_combined.profit_factor,
                    report.oos_combined.max_drawdown_pct,
                    report.oos_combined.sharpe_annualized,
                    report.oos_combined.num_trades,
                    1 if report.acceptance_passed else 0,
                    json.dumps(report.acceptance_reasons),
                    now,
                ),
            )
        if report.acceptance_passed:
            self.set_state(
                "automation_unlocked",
                "true",
                actor="walk_forward_gate",
                reason=f"Passed OOS acceptance for {report.symbol} {report.timeframe}",
            )

    def log_event(
        self,
        level: str,
        category: str,
        message: str,
        metadata: Optional[Dict[str, Any]] = None,
    ) -> None:
        with self._connection() as conn:
            conn.execute(
                """
                INSERT INTO app_events (event_id, level, category, message, metadata_json, created_at_utc)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    str(uuid.uuid4()),
                    level.upper(),
                    category.upper(),
                    message,
                    json.dumps(metadata or {}),
                    _utc_iso(),
                ),
            )

    def get_audit_trail(self, limit: int = 100) -> List[Dict[str, Any]]:
        """Return linked Signal -> RiskDecision -> OrderRequest -> BrokerResponse records."""
        with self._connection() as conn:
            rows = conn.execute(
                """
                SELECT
                    s.signal_id, s.canonical_symbol, s.timeframe, s.candle_timestamp_utc,
                    s.action AS signal_action, s.regime, s.spread_pips, s.risk_reward,
                    r.risk_decision_id, r.approved AS risk_approved, r.suggested_volume,
                    r.rejection_reasons_json,
                    o.order_request_id, o.volume AS requested_volume, o.user_confirmed,
                    b.order_result_id, b.status AS order_status, b.retcode,
                    b.broker_order_ticket, b.filled_volume, b.executed_price, b.message AS broker_message
                FROM signals s
                LEFT JOIN risk_decisions r ON r.signal_id = s.signal_id
                LEFT JOIN order_requests o ON o.risk_decision_id = r.risk_decision_id
                LEFT JOIN broker_responses b ON b.order_request_id = o.order_request_id
                ORDER BY s.generated_at_utc DESC
                LIMIT ?
                """,
                (limit,),
            ).fetchall()
        return [dict(r) for r in rows]

    def get_recent_events(self, limit: int = 100) -> List[Dict[str, Any]]:
        with self._connection() as conn:
            rows = conn.execute(
                "SELECT * FROM app_events ORDER BY created_at_utc DESC LIMIT ?",
                (limit,),
            ).fetchall()
        return [dict(r) for r in rows]

    def get_recent_account_snapshots(self, limit: int = 100) -> List[Dict[str, Any]]:
        with self._connection() as conn:
            rows = conn.execute(
                "SELECT * FROM account_snapshots ORDER BY captured_at_utc DESC LIMIT ?",
                (limit,),
            ).fetchall()
        return [dict(r) for r in rows]

    def get_recent_order_for_symbol_direction(
        self, canonical_symbol: str, action: str, since_utc: datetime
    ) -> Optional[Dict[str, Any]]:
        """Used for duplicate-order and uncertain-order-reconciliation protection."""
        since_iso = _utc_iso(since_utc)
        with self._connection() as conn:
            row = conn.execute(
                """
                SELECT o.order_request_id, o.created_at_utc, b.status
                FROM order_requests o
                LEFT JOIN broker_responses b ON b.order_request_id = o.order_request_id
                WHERE o.canonical_symbol = ? AND o.action = ? AND o.created_at_utc >= ?
                ORDER BY o.created_at_utc DESC
                LIMIT 1
                """,
                (canonical_symbol.upper(), action.upper(), since_iso),
            ).fetchone()
        return dict(row) if row else None

    def has_unreconciled_uncertain_orders(self) -> bool:
        with self._connection() as conn:
            row = conn.execute(
                """
                SELECT COUNT(*) AS cnt FROM broker_responses
                WHERE status = 'UNCERTAIN_NEEDS_RECONCILIATION'
                """
            ).fetchone()
        return bool(row and int(row["cnt"]) > 0)

    def get_peak_equity(self, default_equity: float) -> float:
        with self._connection() as conn:
            row = conn.execute(
                "SELECT MAX(equity) AS max_eq FROM account_snapshots"
            ).fetchone()
        if row and row["max_eq"] is not None:
            return max(float(row["max_eq"]), default_equity)
        return default_equity

    def get_daily_start_equity(self, utc_day_prefix: str, fallback_equity: float) -> float:
        with self._connection() as conn:
            row = conn.execute(
                """
                SELECT equity FROM account_snapshots
                WHERE captured_at_utc LIKE ?
                ORDER BY captured_at_utc ASC
                LIMIT 1
                """,
                (f"{utc_day_prefix}%",),
            ).fetchone()
        return float(row["equity"]) if row else fallback_equity
