# Architecture Overview

## Layered Data & Control Flow

1. **Core Layer (`core/`)**
   - `BrokerClient` abstract interface isolates all MetaTrader 5 IPC dependencies.
   - `MT5Client` implements live Windows IPC; `MockBrokerClient` provides deterministic offline fixtures.
   - `logging_config.py` enforces UTC timestamps and regex-based secret redaction.

2. **Data Integrity Layer (`data/`)**
   - `validation.py` enforces **closed-bar-only analysis**: any bar whose close timestamp `(open + timeframe_seconds)` is strictly greater than `now_utc` is excluded.
   - OHLC invariants (`high >= max(open, close)`, `low <= min(open, close)`, finite positive prices) and intraday gap checks run before candles enter SQLite or indicator pipelines.
   - `persistence.py` maintains a SQLite WAL database linking `signal_id -> risk_decision_id -> order_request_id -> broker_response_id` with UTC timestamps.

3. **Intelligence Layer (`intelligence/`)**
   - `indicators.py`: Strictly causal EMA, RSI, MACD, ATR, Bollinger Bands, and ADX.
   - `regime.py`: Classifies `TRENDING_BULL`, `TRENDING_BEAR`, `RANGING`, `HIGH_VOLATILITY`, `SPREAD_BLOWN`, or `UNKNOWN`.
   - `features.py` & `ml_model.py`: Versioned causal features (`v1.0.0`), chronological train/val/test splits with purge gap >= horizon bars, validation-set probability calibration, and Shannon entropy uncertainty quantification.
   - `fusion.py`: Combines technical rules, regime, calibrated ML probability, and optional external news blackout into `BUY`, `SELL`, or `HOLD`.

4. **Independent Risk Layer (`risk/`)**
   - `RiskManager` evaluates every signal independently. It queries `broker.calc_profit()` for exact risk-per-lot at the stop-loss price, rounds volume down to `volume_step`, checks margin, stops/freeze levels, correlated currency exposure, daily loss, total drawdown, session hours, and duplicate cooldowns.

5. **Execution & Backtesting (`execution/`, `backtesting/`)**
   - `DemoOrderExecutor` enforces `execution_enabled=False` default, `AccountMode.DEMO`, `order_check()`, and single-shot safe status handling.
   - `EventDrivenBacktester` evaluates closed bars causally and executes at `t + latency` open with spread, slippage, commission, and overnight swap.
