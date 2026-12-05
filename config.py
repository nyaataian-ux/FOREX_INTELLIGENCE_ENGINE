"""Centralized configuration for Forex Intelligence Engine (FIE).

Loads environment variables safely (using python-dotenv when available) and
exposes strongly-typed, immutable-friendly dataclasses for market scope,
risk controls, execution safety, ML settings, and backtest acceptance gates.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List, Tuple

try:
    from dotenv import load_dotenv
except ImportError:  # pragma: no cover - fallback when python-dotenv is absent
    load_dotenv = None


BASE_DIR = Path(__file__).resolve().parent


def _load_env_file(env_path: Path) -> None:
    """Load .env file via python-dotenv or minimal fallback parser."""
    if not env_path.exists():
        return
    if load_dotenv is not None:
        load_dotenv(dotenv_path=env_path, override=False)
        return
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        os.environ.setdefault(key, value)


_load_env_file(BASE_DIR / ".env")


def _env_bool(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _env_float(name: str, default: float) -> float:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    return float(raw)


def _env_int(name: str, default: int) -> int:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    return int(raw)


def _env_list(name: str, default: List[str]) -> List[str]:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return list(default)
    return [item.strip() for item in raw.split(",") if item.strip()]


SUPPORTED_TIMEFRAMES: Tuple[str, ...] = ("M5", "M15", "M30", "H1", "H4", "D1")

TIMEFRAME_SECONDS: Dict[str, int] = {
    "M5": 300,
    "M15": 900,
    "M30": 1800,
    "H1": 3600,
    "H4": 14400,
    "D1": 86400,
}


@dataclass(frozen=True)
class MT5Settings:
    terminal_path: str = field(
        default_factory=lambda: os.getenv(
            "MT5_TERMINAL_PATH", r"C:\Program Files\MetaTrader 5\terminal64.exe"
        )
    )
    login: str = field(default_factory=lambda: os.getenv("MT5_LOGIN", ""))
    password: str = field(default_factory=lambda: os.getenv("MT5_PASSWORD", ""))
    server: str = field(default_factory=lambda: os.getenv("MT5_SERVER", ""))
    timeout_ms: int = field(default_factory=lambda: _env_int("MT5_TIMEOUT_MS", 10000))


@dataclass(frozen=True)
class MarketSettings:
    base_symbols: Tuple[str, ...] = field(
        default_factory=lambda: tuple(
            _env_list("FIE_SYMBOLS", ["EURUSD", "GBPUSD", "USDJPY"])
        )
    )
    symbol_suffix: str = field(default_factory=lambda: os.getenv("FIE_SYMBOL_SUFFIX", ""))
    symbol_overrides: Dict[str, str] = field(default_factory=dict)
    default_timeframe: str = field(
        default_factory=lambda: os.getenv("FIE_DEFAULT_TIMEFRAME", "H1")
    )
    candles_to_fetch: int = field(default_factory=lambda: _env_int("FIE_CANDLES_COUNT", 1000))
    stale_data_max_seconds: int = field(
        default_factory=lambda: _env_int("FIE_STALE_DATA_SECONDS", 180)
    )
    max_spread_pips: Dict[str, float] = field(
        default_factory=lambda: {
            "EURUSD": _env_float("FIE_MAX_SPREAD_PIPS", 2.5),
            "GBPUSD": _env_float("FIE_MAX_SPREAD_PIPS_GBPUSD", 3.0),
            "USDJPY": _env_float("FIE_MAX_SPREAD_PIPS_USDJPY", 2.8),
        }
    )

    def resolve_broker_symbol(self, canonical_symbol: str) -> str:
        """Map canonical symbol (e.g. EURUSD) to broker-specific name with suffix."""
        clean = canonical_symbol.upper().strip()
        if clean in self.symbol_overrides:
            return self.symbol_overrides[clean]
        return f"{clean}{self.symbol_suffix}"

    def resolve_canonical_symbol(self, broker_symbol: str) -> str:
        """Strip configured suffix to recover canonical symbol."""
        for canonical, mapped in self.symbol_overrides.items():
            if mapped == broker_symbol:
                return canonical
        if self.symbol_suffix and broker_symbol.endswith(self.symbol_suffix):
            return broker_symbol[: -len(self.symbol_suffix)]
        return broker_symbol


@dataclass(frozen=True)
class RiskSettings:
    risk_per_trade_pct: float = field(
        default_factory=lambda: _env_float("FIE_RISK_PER_TRADE_PCT", 0.5)
    )
    max_daily_loss_pct: float = field(
        default_factory=lambda: _env_float("FIE_MAX_DAILY_LOSS_PCT", 2.0)
    )
    max_total_drawdown_pct: float = field(
        default_factory=lambda: _env_float("FIE_MAX_TOTAL_DRAWDOWN_PCT", 6.0)
    )
    max_open_positions: int = field(
        default_factory=lambda: _env_int("FIE_MAX_OPEN_POSITIONS", 3)
    )
    max_correlated_currency_exposure: int = field(
        default_factory=lambda: _env_int("FIE_MAX_CORRELATED_EXPOSURE", 2)
    )
    min_risk_reward_ratio: float = field(
        default_factory=lambda: _env_float("FIE_MIN_RR_RATIO", 1.5)
    )
    session_start_utc_hour: int = field(
        default_factory=lambda: _env_int("FIE_SESSION_START_UTC", 6)
    )
    session_end_utc_hour: int = field(
        default_factory=lambda: _env_int("FIE_SESSION_END_UTC", 21)
    )
    enforce_session_filter: bool = field(
        default_factory=lambda: _env_bool("FIE_ENFORCE_SESSION_FILTER", True)
    )
    duplicate_order_cooldown_seconds: int = field(
        default_factory=lambda: _env_int("FIE_DUPLICATE_COOLDOWN_SECONDS", 900)
    )
    min_free_margin_level_pct: float = field(
        default_factory=lambda: _env_float("FIE_MIN_MARGIN_LEVEL_PCT", 300.0)
    )


@dataclass(frozen=True)
class ExecutionSettings:
    # Execution is DISABLED by default and strictly DEMO-ONLY in initial release.
    execution_enabled: bool = field(
        default_factory=lambda: _env_bool("FIE_EXECUTION_ENABLED", False)
    )
    demo_only_enforced: bool = True  # Hardcoded safety invariant for release 1.0
    require_user_confirmation: bool = field(
        default_factory=lambda: _env_bool("FIE_REQUIRE_ORDER_CONFIRMATION", True)
    )
    magic_number: int = field(default_factory=lambda: _env_int("FIE_MAGIC_NUMBER", 20260401))
    slippage_points: int = field(default_factory=lambda: _env_int("FIE_SLIPPAGE_POINTS", 20))
    order_comment_prefix: str = "FIE_DEMO"


@dataclass(frozen=True)
class IntelligenceSettings:
    feature_schema_version: str = "v1.0.0"
    min_bars_for_analysis: int = 120
    min_bars_for_ml_training: int = 300
    ml_target_horizon_bars: int = 3
    ml_min_direction_edge: float = 0.06  # P(direction) must exceed 0.56 to contribute
    ml_max_entropy_threshold: float = 0.96  # Normalized binary entropy ceiling
    atr_stop_multiplier: float = 1.5
    atr_take_profit_multiplier: float = 2.5
    adx_trend_threshold: float = 22.0
    random_seed: int = 42


@dataclass(frozen=True)
class AcceptanceCriteria:
    """Minimum out-of-sample thresholds before demo automation can be unlocked."""

    min_oos_trades: int = 25
    min_oos_profit_factor: float = 1.20
    max_oos_drawdown_pct: float = 10.0
    min_oos_expectancy_r: float = 0.05
    min_oos_sharpe: float = 0.50
    must_beat_zero_return: bool = True


@dataclass(frozen=True)
class StorageSettings:
    db_path: Path = field(
        default_factory=lambda: BASE_DIR / os.getenv("FIE_DB_PATH", "data/fie_audit.db")
    )
    model_dir: Path = field(
        default_factory=lambda: BASE_DIR / os.getenv("FIE_MODEL_DIR", "models")
    )
    log_dir: Path = field(
        default_factory=lambda: BASE_DIR / os.getenv("FIE_LOG_DIR", "logs")
    )


@dataclass(frozen=True)
class AppConfig:
    mt5: MT5Settings = field(default_factory=MT5Settings)
    market: MarketSettings = field(default_factory=MarketSettings)
    risk: RiskSettings = field(default_factory=RiskSettings)
    execution: ExecutionSettings = field(default_factory=ExecutionSettings)
    intelligence: IntelligenceSettings = field(default_factory=IntelligenceSettings)
    acceptance: AcceptanceCriteria = field(default_factory=AcceptanceCriteria)
    storage: StorageSettings = field(default_factory=StorageSettings)


def load_config() -> AppConfig:
    """Construct and return the application configuration."""
    return AppConfig()
