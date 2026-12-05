"""Strongly-typed domain models shared across all FIE subsystems.

All timestamps are stored as timezone-aware UTC ``datetime`` objects or ISO-8601
UTC strings ending in ``Z``. Keeping domain types independent of MT5 and UI
libraries ensures clean testability and UI replaceability.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
from enum import Enum
from typing import Any, Dict, List, Optional


def utc_now() -> datetime:
    """Return current UTC datetime."""
    return datetime.now(timezone.utc)


class Timeframe(str, Enum):
    M5 = "M5"
    M15 = "M15"
    M30 = "M30"
    H1 = "H1"
    H4 = "H4"
    D1 = "D1"


class SignalAction(str, Enum):
    BUY = "BUY"
    SELL = "SELL"
    HOLD = "HOLD"


class MarketRegime(str, Enum):
    TRENDING_BULL = "TRENDING_BULL"
    TRENDING_BEAR = "TRENDING_BEAR"
    RANGING = "RANGING"
    HIGH_VOLATILITY = "HIGH_VOLATILITY"
    SPREAD_BLOWN = "SPREAD_BLOWN"
    UNKNOWN = "UNKNOWN"


class AccountMode(str, Enum):
    DEMO = "DEMO"
    CONTEST = "CONTEST"
    REAL = "REAL"
    UNKNOWN = "UNKNOWN"


class OrderStatus(str, Enum):
    DRY_RUN = "DRY_RUN"
    REJECTED_BY_SAFETY = "REJECTED_BY_SAFETY"
    REJECTED_BY_ORDER_CHECK = "REJECTED_BY_ORDER_CHECK"
    FILLED = "FILLED"
    PARTIAL_FILL = "PARTIAL_FILL"
    REQUOTE = "REQUOTE"
    REJECTED_BY_BROKER = "REJECTED_BY_BROKER"
    TIMEOUT = "TIMEOUT"
    UNCERTAIN_NEEDS_RECONCILIATION = "UNCERTAIN_NEEDS_RECONCILIATION"


@dataclass(frozen=True)
class AccountInfo:
    login: int
    server: str
    broker: str
    currency: str
    balance: float
    equity: float
    margin: float
    margin_free: float
    margin_level: float
    leverage: int
    trade_mode: AccountMode
    trade_allowed: bool
    timestamp_utc: datetime = field(default_factory=utc_now)


@dataclass(frozen=True)
class SymbolMetadata:
    canonical_symbol: str
    broker_symbol: str
    digits: int
    point: float
    pip_size: float
    contract_size: float
    volume_min: float
    volume_max: float
    volume_step: float
    stops_level_points: int
    freeze_level_points: int
    filling_modes: List[str]  # e.g. ["FOK", "IOC", "RETURN"]
    trade_mode: str  # e.g. "FULL", "CLOSEONLY", "DISABLED"
    currency_base: str
    currency_profit: str
    currency_margin: str
    swap_long: float = 0.0
    swap_short: float = 0.0


@dataclass(frozen=True)
class TickData:
    broker_symbol: str
    bid: float
    ask: float
    last: float
    spread_points: int
    spread_pips: float
    time_utc: datetime

    @property
    def mid(self) -> float:
        return (self.bid + self.ask) / 2.0


@dataclass(frozen=True)
class Candle:
    symbol: str
    timeframe: str
    time_utc: datetime
    open: float
    high: float
    low: float
    close: float
    tick_volume: int
    spread_points: int = 0
    real_volume: int = 0
    is_closed: bool = True


@dataclass(frozen=True)
class TechnicalAssessment:
    action: SignalAction
    score: float  # [-1.0, +1.0] transparent rule score
    rationale: List[str]
    atr: float
    entry_reference: float
    stop_loss: Optional[float]
    take_profit: Optional[float]
    risk_reward: Optional[float]
    indicators_snapshot: Dict[str, float]


@dataclass(frozen=True)
class MLAssessment:
    available: bool
    model_version: str
    feature_schema_version: str
    prob_up: Optional[float]
    prob_down: Optional[float]
    uncertainty_entropy: Optional[float]
    data_sufficient: bool
    sample_count: int
    calibration_method: str
    brier_score_val: Optional[float]
    meaning_note: str
    warnings: List[str] = field(default_factory=list)


@dataclass(frozen=True)
class RegimeAssessment:
    regime: MarketRegime
    adx: float
    atr_ratio: float
    bb_width_pct: float
    spread_pips: float
    rationale: str


@dataclass(frozen=True)
class SignalDecision:
    signal_id: str
    canonical_symbol: str
    broker_symbol: str
    timeframe: str
    candle_timestamp_utc: datetime
    generated_at_utc: datetime
    action: SignalAction
    technical: TechnicalAssessment
    ml: MLAssessment
    regime: RegimeAssessment
    entry_reference: float
    stop_loss: Optional[float]
    take_profit: Optional[float]
    spread_pips: float
    atr: float
    risk_reward: Optional[float]
    technical_rationale: List[str]
    abstention_reasons: List[str]
    news_warning: Optional[str] = None
    reproducibility_hash: str = ""


@dataclass(frozen=True)
class RiskDecision:
    risk_decision_id: str
    signal_id: str
    evaluated_at_utc: datetime
    approved: bool
    suggested_volume: float
    risk_amount_account_ccy: float
    risk_pct_of_equity: float
    estimated_margin: float
    rejection_reasons: List[str]
    warnings: List[str]
    checks_passed: List[str]


@dataclass(frozen=True)
class OrderRequest:
    order_request_id: str
    signal_id: str
    risk_decision_id: str
    canonical_symbol: str
    broker_symbol: str
    action: SignalAction
    volume: float
    price: float
    stop_loss: float
    take_profit: float
    deviation_points: int
    filling_mode: str
    magic_number: int
    comment: str
    created_at_utc: datetime
    user_confirmed: bool


@dataclass(frozen=True)
class OrderResult:
    order_result_id: str
    order_request_id: str
    status: OrderStatus
    retcode: int
    retcode_description: str
    broker_order_ticket: Optional[int]
    broker_deal_ticket: Optional[int]
    filled_volume: float
    executed_price: Optional[float]
    message: str
    responded_at_utc: datetime
    raw_response: Dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class PositionInfo:
    ticket: int
    broker_symbol: str
    canonical_symbol: str
    action: SignalAction
    volume: float
    open_price: float
    current_price: float
    stop_loss: float
    take_profit: float
    profit: float
    swap: float
    commission: float
    magic_number: int
    comment: str
    opened_at_utc: datetime


@dataclass(frozen=True)
class BacktestConfig:
    canonical_symbol: str
    timeframe: str
    initial_balance: float = 10000.0
    risk_per_trade_pct: float = 0.5
    spread_pips: float = 1.2
    slippage_pips: float = 0.3
    commission_per_lot_roundtrip: float = 7.0
    swap_long_per_lot_night: float = -3.5
    swap_short_per_lot_night: float = 1.2
    execution_latency_bars: int = 1  # Signal on closed bar t executes at t + 1 open
    contract_size: float = 100000.0
    pip_size: float = 0.0001
    volume_min: float = 0.01
    volume_max: float = 50.0
    volume_step: float = 0.01
    min_stop_distance_pips: float = 5.0
    max_open_positions: int = 1


@dataclass(frozen=True)
class BacktestTrade:
    trade_id: int
    action: SignalAction
    signal_bar_time: datetime
    entry_time: datetime
    exit_time: datetime
    entry_price: float
    exit_price: float
    stop_loss: float
    take_profit: float
    volume: float
    gross_pnl: float
    commission: float
    swap: float
    net_pnl: float
    r_multiple: float
    exit_reason: str
    bars_held: int


@dataclass(frozen=True)
class BacktestResult:
    strategy_name: str
    symbol: str
    timeframe: str
    start_time_utc: datetime
    end_time_utc: datetime
    total_bars: int
    initial_balance: float
    final_balance: float
    net_return_pct: float
    max_drawdown_pct: float
    profit_factor: float
    expectancy_money: float
    expectancy_r: float
    sharpe_annualized: float
    win_rate_pct: float
    avg_win: float
    avg_loss: float
    num_trades: int
    exposure_pct: float
    trades: List[BacktestTrade] = field(default_factory=list)
    equity_curve: List[Dict[str, Any]] = field(default_factory=list)


@dataclass(frozen=True)
class WalkForwardReport:
    symbol: str
    timeframe: str
    folds_count: int
    oos_combined: BacktestResult
    buy_and_hold_return_pct: float
    sma_baseline_result: BacktestResult
    fold_summaries: List[Dict[str, Any]]
    acceptance_passed: bool
    acceptance_reasons: List[str]
