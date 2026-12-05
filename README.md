# Forex Intelligence Engine (FIE)

An evidence-driven, modular hybrid FX analysis workstation with read-only **REAL** account monitoring and guarded **MetaTrader 5 DEMO** trading, built in Python 3.11 (64-bit) for Windows 10/11 and VS Code.

> **Safety Notice:** FIE is an analytical decision engine—never a guaranteed profit bot. Execution is **disabled by default**. REAL accounts are supported for read-only monitoring; order execution is DEMO-only and requires explicit user confirmation. An independent risk manager and persistent emergency kill switch are enforced.

---

## Key Architectural Guarantees

1. **Strict Separation of Concerns**
   - `core/`: MT5 IPC abstraction (`BrokerClient`), real `MT5Client`, offline `MockBrokerClient`, UTC logging with secret redaction, immutable domain types.
   - `data/`: Closed-candle enforcement (automatically excludes incomplete/forming bars), OHLC sanity & gap validation, stale-data rejection, SQLite WAL audit trail, and an optional timestamped news calendar adapter (never fabricates news).
   - `intelligence/`: Causal technical indicators (EMA, RSI, MACD, ATR, Bollinger Bands, ADX), market regime classification, transparent technical strategy, leakage-safe chronological ML pipeline with purged splits & validation-set calibration, and abstention-first signal fusion (`BUY` / `SELL` / `HOLD`).
   - `risk/`: Independent broker-aware `RiskManager` using MT5 `order_calc_profit` & `order_calc_margin`, 0.5% default equity risk, min/max/step lot rounding down, stops/freeze-level checks, correlated currency exposure caps, daily/total drawdown circuit breakers, session filters, and duplicate-order protection.
   - `execution/`: Guarded `DemoOrderExecutor` (OFF by default, DEMO-only, `order_check` preflight, filling-mode resolution, safe handling of requotes/partial fills/timeouts/uncertain transport without blind retries) and `PositionMonitor`.
   - `backtesting/`: Event-driven zero-lookahead backtester with spread, slippage, commission, swap, execution latency, baseline comparisons (Buy & Hold, SMA 20/50), and walk-forward OOS acceptance gate.
   - `dashboard/`: Streamlit + Plotly workstation separating `LIVE MARKET DATA` from `DEMO ORDER EXECUTION`.

---

## Exact Windows 10/11 PowerShell Setup (VS Code)

1. **Verify 64-bit Python 3.11** (MetaTrader 5 Python IPC requires 64-bit Python on Windows):
   ```powershell
   py -3.11 -c "import struct; print(struct.calcsize('P') * 8, 'bit')"
   ```
   Confirm output prints `64 bit`.

2. **Open `FOREX_INTELLIGENCE_ENGINE` in VS Code and create a virtual environment**:
   ```powershell
   cd FOREX_INTELLIGENCE_ENGINE
   py -3.11 -m venv .venv
   .\.venv\Scripts\Activate.ps1
   python -m pip install --upgrade pip
   pip install -r requirements.txt
   ```

3. **Configure environment variables**:
   ```powershell
   Copy-Item .env.example .env
   notepad .env
   ```
   - Set `MT5_TERMINAL_PATH` to your `terminal64.exe` path.
   - Set `FIE_SYMBOL_SUFFIX` if your broker appends suffixes (e.g., `.m`, `pro`, `_i`).
   - Keep `FIE_EXECUTION_ENABLED="false"` and `FIE_DEMO_ONLY="true"` while verifying market data.

4. **Open MetaTrader 5 Desktop Terminal (Windows)**:
   - Log into the account to monitor. FIE detects its mode from MT5; REAL accounts are read-only, while DEMO accounts can use the guarded demo-order workflow.
   - (`Tools -> Options -> Expert Advisors`: allow algorithmic trading only when ready to test demo orders.)
   - Ensure `EURUSD`, `GBPUSD`, and `USDJPY` (with your broker suffix if any) are visible in Market Watch.

5. **Run MT5 Diagnostic Check**:
   ```powershell
   python scripts\inspect_mt5.py
   ```
   Verify `trade_mode: AccountMode.DEMO`, symbol metadata, tick freshness, and closed candle count.

6. **Run Automated Test Suite**:
   ```powershell
   pytest -v
   ```
   To include live Windows MT5 Demo terminal tests (requires MT5 running on a DEMO account):
   ```powershell
   $env:FIE_RUN_LIVE_MT5_TESTS = "1"
   pytest -v -m mt5_live
   ```

7. **Train & Calibrate ML Model Chronologically**:
   ```powershell
   python scripts\train_model.py --symbol EURUSD --timeframe H1 --bars 1200
   ```
   (Add `--mock` to test offline without MT5.)

8. **Run Walk-Forward OOS Backtest & Acceptance Gate**:
   ```powershell
   python scripts\run_backtest.py --symbol EURUSD --timeframe H1 --bars 800 --folds 3
   ```

9. **Launch Streamlit Workstation**:
   ```powershell
   streamlit run app.py
   ```

---

## Troubleshooting & Safety Procedures

- **MT5 `initialize()` fails (`IPC timeout` or `-10003`)**: Confirm `terminal64.exe` is running, Python is 64-bit, and `MT5_TERMINAL_PATH` in `.env` matches your installation path.
- **Symbol not found**: Check your broker's Market Watch naming (e.g., `EURUSD.m`) and set `FIE_SYMBOL_SUFFIX=".m"` in `.env`.
- **REAL account is read-only**: This is intentional. FIE allows market, signal, and position monitoring but refuses all order checks and submissions unless the MT5 terminal is connected to a DEMO account. Do not bypass this check.
- **Uncertain Order Lock**: If a network timeout occurs during `order_send()`, FIE enters `UNCERTAIN_NEEDS_RECONCILIATION` and blocks new orders instead of blindly retrying. Inspect MT5 Open Positions and History Deals before clearing.
- **Emergency Kill Switch**: Click **ACTIVATE KILL SWITCH** in the dashboard sidebar (or set `kill_switch_active = true` in `data/fie_audit.db`). It persists across restarts until manually reset.

---

## Untested Integrations Disclosure (Non-Windows / Headless Environments)

When tests are executed outside a Windows host with a running MetaTrader 5 terminal (or without optional third-party wheels installed):
- **Tested offline**: Closed-candle validation, indicator math, regime classification, technical rules, chronological purged splits, signal fusion/abstention, independent risk sizing/gating, execution safety state machine (`MockBrokerClient`), SQLite audit linkage, and event-driven walk-forward backtesting.
- **Requires Windows + MT5 Demo Terminal**: Live IPC `MT5Client` calls (`initialize`, `copy_rates_from_pos`, `order_calc_profit`, `order_check`, `order_send`, `positions_get`) in `tests/test_mt5_integration_live.py`.
- **Requires `scikit-learn` + `pandas` + `numpy`**: Full `MLModelManager.train_and_calibrate()` fit/calibration/joblib persistence tests in `tests/test_ml_pipeline.py`.
