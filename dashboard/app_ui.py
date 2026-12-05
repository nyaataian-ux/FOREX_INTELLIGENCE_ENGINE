"""Streamlit + Plotly workstation for Forex Intelligence Engine (FIE).

UI strictly reflects real BrokerClient + SQLite state, distinguishes
LIVE MARKET DATA from DEMO ORDER EXECUTION, displays stale-data warnings,
enforces visible confirmation for demo orders, and exposes persistent kill-switch
controls. No fabricated metrics or placeholder live numbers are ever rendered.
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import plotly.graph_objects as go
from plotly.subplots import make_subplots
import streamlit as st

from backtesting.walk_forward import run_walk_forward_validation
from config import AppConfig, SUPPORTED_TIMEFRAMES, load_config
from core.logging_config import configure_logging
from core.mt5_client import BrokerClient, MT5Client, MockBrokerClient
from core.types import AccountMode, BacktestConfig, SignalAction
from data.market_data import MarketDataService
from data.news_adapter import TimestampedNewsAdapter
from data.persistence import AuditRepository
from execution.executor import DemoOrderExecutor
from execution.position_monitor import PositionMonitor
from intelligence.fusion import fuse_signals
from intelligence.indicators import compute_indicator_series
from intelligence.ml_model import MLModelManager
from risk.risk_manager import RiskManager

LIVE_REFRESH_INTERVAL_SECONDS = 15


def _get_broker(use_mock: bool, cfg: AppConfig) -> BrokerClient:
    if use_mock:
        client = MockBrokerClient(market_settings=cfg.market, account_mode=AccountMode.DEMO)
    else:
        client = MT5Client(mt5_settings=cfg.mt5, market_settings=cfg.market)
    client.connect()
    return client


def render_dashboard() -> None:
    st.set_page_config(
        page_title="Forex Intelligence Engine (MT5 Workstation)",
        layout="wide",
    )
    _render_live_dashboard()


@st.fragment(run_every=LIVE_REFRESH_INTERVAL_SECONDS)
def _render_live_dashboard() -> None:
    cfg = load_config()
    configure_logging(cfg.storage.log_dir)
    repo = AuditRepository(cfg.storage.db_path)

    st.title("Forex Intelligence Engine (FIE)")
    st.caption(
        "Evidence-driven FX analysis and MT5 account monitoring. "
        "REAL accounts are read-only; order submission is DEMO-only. "
        f"Dashboard refreshes every {LIVE_REFRESH_INTERVAL_SECONDS} seconds. "
        "Execution is disabled by default."
    )

    # Sidebar: Connection, Symbols, Safety Controls
    with st.sidebar:
        st.header("Connection & Market Scope")
        broker_mode = st.radio(
            "Data & Execution Transport",
            options=["MT5 Terminal (Windows)", "Offline Mock Fixture (Demo Test)"],
            index=1 if not MT5Client(cfg.mt5, cfg.market).connect()[0] else 0,
        )
        use_mock = broker_mode.startswith("Offline")
        symbol = st.selectbox("Canonical Symbol", options=list(cfg.market.base_symbols), index=0)
        timeframe = st.selectbox(
            "Timeframe (Closed-Bar)",
            options=list(SUPPORTED_TIMEFRAMES),
            index=SUPPORTED_TIMEFRAMES.index(cfg.market.default_timeframe)
            if cfg.market.default_timeframe in SUPPORTED_TIMEFRAMES
            else 3,
        )
        news_path_str = st.text_input("External News Calendar JSON (Optional)", value="")

        st.divider()
        st.header("Emergency Kill Switch")
        kill_active = repo.is_kill_switch_active()
        if kill_active:
            st.error(
                f"KILL SWITCH ACTIVE: {repo.get_state('kill_switch_reason', 'Operator halt')}"
            )
            if st.button("Reset Kill Switch (Confirm Safe)", type="secondary"):
                repo.reset_kill_switch(actor="streamlit_operator", reason="Manual reset")
                st.rerun()
        else:
            ks_reason = st.text_input("Halt Reason", value="Operator emergency stop")
            if st.button("ACTIVATE KILL SWITCH", type="primary"):
                repo.activate_kill_switch(reason=ks_reason, actor="streamlit_operator")
                st.rerun()

    broker = _get_broker(use_mock=use_mock, cfg=cfg)
    if not broker.is_connected:
        st.error(
            "Unable to connect to MetaTrader 5 terminal. Verify MT5 is running on Windows "
            "or switch to the Offline Mock Fixture in the sidebar."
        )
        return

    monitor = PositionMonitor(cfg, broker, repo)
    mon_snap = monitor.poll_and_sync()
    acct = mon_snap.account
    account_is_demo = acct is not None and acct.trade_mode == AccountMode.DEMO

    exec_toggle = False
    with st.sidebar:
        st.divider()
        st.header("Execution Safety Posture")
        if account_is_demo:
            exec_toggle = st.checkbox(
                "Arm Demo Execution Session (Off by default)",
                value=cfg.execution.execution_enabled,
            )
            st.info(
                f"Demo-only enforced: {cfg.execution.demo_only_enforced}\n\n"
                f"Automation gate unlocked: {repo.is_automation_unlocked()}"
            )
        else:
            st.info("Read-only account mode: order checks and submissions are disabled.")

    # Top telemetry banner: clearly distinguish LIVE MARKET DATA vs DEMO ORDER EXECUTION
    col1, col2, col3, col4 = st.columns(4)
    col1.metric(
        "Transport / Data Source",
        "LIVE MT5 DATA" if broker.is_live_mt5 else "MOCK FIXTURE",
    )
    if acct:
        mode_label = (
            "DEMO ACCOUNT"
            if account_is_demo
            else f"{acct.trade_mode.value} - READ-ONLY"
        )
        account_label = "Account ID hidden" if not account_is_demo else f"Login {acct.login}"
        col2.metric("Account Mode", mode_label, delta=account_label)
        col3.metric("Equity / Balance", f"${acct.equity:,.2f}", delta=f"Bal ${acct.balance:,.2f}")
        col4.metric(
            "Drawdown (Daily / Total)",
            f"{mon_snap.daily_loss_pct:.2f}% / {mon_snap.total_drawdown_pct:.2f}%",
        )
    else:
        col2.warning("Account info unavailable")

    if acct and acct.trade_mode == AccountMode.REAL:
        st.warning(
            "REAL ACCOUNT CONNECTED - READ-ONLY. Market data, diagnostics, and position "
            "monitoring are available; all order checks and submissions are disabled."
        )
    elif acct and acct.trade_mode != AccountMode.DEMO:
        st.warning(
            f"{acct.trade_mode.value} ACCOUNT CONNECTED — READ-ONLY. "
            "Order checks and submissions are disabled."
        )

    if mon_snap.kill_switch_triggered:
        st.error("EMERGENCY KILL SWITCH ACTIVE — ALL DEMO ORDER SUBMISSIONS ARE BLOCKED.")

    # Acquire validated closed candles & live tick
    mkt_svc = MarketDataService(broker, repo, cfg.market)
    snapshot = mkt_svc.fetch_snapshot(symbol, timeframe)
    candles = snapshot.candle_report.valid_closed_candles

    if snapshot.candle_report.is_stale or not snapshot.tick_valid:
        st.warning(
            f"STALE DATA WARNING — Candle stale: {snapshot.candle_report.is_stale} "
            f"({snapshot.candle_report.stale_seconds:.0f}s) | Tick: {snapshot.tick_status_message}"
        )

    if not candles or snapshot.metadata is None:
        st.error("Insufficient closed candle data or missing symbol metadata.")
        return

    # Run Intelligence + Risk pipeline
    ml_mgr = MLModelManager(cfg.storage.model_dir, cfg.intelligence)
    ml_assessment = ml_mgr.predict(symbol, timeframe, candles)
    news_adapter = TimestampedNewsAdapter(
        feed_path=Path(news_path_str) if news_path_str.strip() else None
    )
    news_assessment = news_adapter.evaluate_symbol(symbol, datetime.now(timezone.utc))

    signal = fuse_signals(
        canonical_symbol=symbol,
        broker_symbol=snapshot.metadata.broker_symbol,
        timeframe=timeframe,
        candles=candles,
        tick=snapshot.tick,
        digits=snapshot.metadata.digits,
        pip_size=snapshot.metadata.pip_size,
        ml_assessment=ml_assessment,
        news_assessment=news_assessment,
        config=cfg,
    )
    repo.save_signal(signal)

    risk_mgr = RiskManager(cfg, broker, repo)
    risk_decision = risk_mgr.evaluate(
        signal=signal,
        snapshot=snapshot,
        account=acct,
        open_positions=mon_snap.positions,
    )

    risk_tab_label = "Risk & Demo Execution" if account_is_demo else "Risk (Read-Only)"
    tabs = st.tabs(
        [
            "Market & Chart",
            "Signal & ML Diagnostics",
            risk_tab_label,
            "Positions & Audit Trail",
            "Backtest & Walk-Forward Gate",
            "Logs & Config",
        ]
    )

    # TAB 1: Market & Chart
    with tabs[0]:
        ind = compute_indicator_series(candles)
        view_n = min(200, len(candles))
        c_slice = candles[-view_n:]
        times = [c.time_utc for c in c_slice]

        fig = make_subplots(
            rows=2,
            cols=1,
            shared_xaxes=True,
            vertical_spacing=0.05,
            row_heights=[0.72, 0.28],
        )
        fig.add_trace(
            go.Candlestick(
                x=times,
                open=[c.open for c in c_slice],
                high=[c.high for c in c_slice],
                low=[c.low for c in c_slice],
                close=[c.close for c in c_slice],
                name=snapshot.metadata.broker_symbol,
            ),
            row=1,
            col=1,
        )
        fig.add_trace(
            go.Scatter(x=times, y=ind["ema_20"][-view_n:], name="EMA 20", line=dict(width=1.5)),
            row=1,
            col=1,
        )
        fig.add_trace(
            go.Scatter(x=times, y=ind["ema_50"][-view_n:], name="EMA 50", line=dict(width=1.5)),
            row=1,
            col=1,
        )
        fig.add_trace(
            go.Scatter(x=times, y=ind["rsi_14"][-view_n:], name="RSI 14", line=dict(width=1.5)),
            row=2,
            col=1,
        )
        fig.update_layout(height=580, xaxis_rangeslider_visible=False, template="plotly_dark")
        st.plotly_chart(fig, use_container_width=True)

        st.caption(
            f"Closed candles displayed: {len(candles)} | Excluded incomplete forming bars: "
            f"{snapshot.candle_report.excluded_incomplete_count} | Last closed bar UTC: "
            f"{candles[-1].time_utc.isoformat()}"
        )

    # TAB 2: Signal & ML Diagnostics
    with tabs[1]:
        c1, c2, c3 = st.columns(3)
        c1.metric("Final Decision", signal.action.value)
        c2.metric("Market Regime", signal.regime.regime.value, delta=f"ADX {signal.regime.adx}")
        c3.metric("Live Spread", f"{signal.spread_pips:.2f} pips", delta=f"ATR {signal.atr}")

        st.subheader("Technical Rationale (Closed-Bar Rules)")
        for item in signal.technical_rationale:
            st.write(f"- {item}")

        if signal.abstention_reasons:
            st.subheader("Abstention / HOLD Reasons")
            for r in signal.abstention_reasons:
                st.warning(r)

        st.subheader("ML Model Diagnostics")
        st.info(signal.ml.meaning_note)
        st.json(
            {
                "available": signal.ml.available,
                "model_version": signal.ml.model_version,
                "feature_schema_version": signal.ml.feature_schema_version,
                "calibrated_prob_up": signal.ml.prob_up,
                "calibrated_prob_down": signal.ml.prob_down,
                "uncertainty_entropy": signal.ml.uncertainty_entropy,
                "validation_brier_score": signal.ml.brier_score_val,
                "data_sufficient": signal.ml.data_sufficient,
                "warnings": signal.ml.warnings,
            }
        )

    # TAB 3: Risk & Guarded Demo Execution
    with tabs[2]:
        r1, r2, r3, r4 = st.columns(4)
        r1.metric("Risk Approval", "APPROVED" if risk_decision.approved else "REJECTED")
        r2.metric("Suggested Volume", f"{risk_decision.suggested_volume:.2f} lots")
        r3.metric("Risk Amount", f"${risk_decision.risk_amount_account_ccy:.2f} ({risk_decision.risk_pct_of_equity:.2f}%)")
        r4.metric("Estimated Margin", f"${risk_decision.estimated_margin:.2f}")

        if risk_decision.rejection_reasons:
            st.error("Risk Manager Rejection Reasons:")
            for reason in risk_decision.rejection_reasons:
                st.write(f"- {reason}")

        if risk_decision.checks_passed:
            with st.expander("Risk Checks Passed"):
                for chk in risk_decision.checks_passed:
                    st.write(f"- {chk}")

        st.divider()
        if account_is_demo:
            st.subheader("Guarded MT5 DEMO Order Ticket")
            executor = DemoOrderExecutor(cfg, broker, repo)
            if st.button("Run MT5 order_check() Preview"):
                chk_out = executor.preview_order_check(signal, risk_decision, snapshot)
                st.json(chk_out)

            confirm_order = st.checkbox(
                "I explicitly confirm transmitting this order on my MT5 DEMO account."
            )
            if st.button(
                "Transmit Guarded DEMO Order",
                disabled=not (exec_toggle and risk_decision.approved),
            ):
                res = executor.execute_demo_order(
                    signal=signal,
                    risk=risk_decision,
                    snapshot=snapshot,
                    user_confirmed=confirm_order,
                    execution_enabled_override=exec_toggle,
                )
                if res.status.value == "FILLED":
                    st.success(res.message)
                else:
                    st.error(f"{res.status.value}: {res.message}")
        else:
            st.info(
                "Read-only account: risk results are informational only. "
                "Order preview and submission are available only on a DEMO account."
            )

    # TAB 4: Positions & Audit Trail
    with tabs[3]:
        account_name = acct.trade_mode.value if acct else "Unavailable"
        st.subheader(f"Open {account_name} Positions")
        if mon_snap.positions:
            st.dataframe([p.__dict__ for p in mon_snap.positions], use_container_width=True)
        else:
            st.write("No open positions.")

        st.subheader(f"{account_name} Deal History (Last 7 Days)")
        deals = broker.get_history_deals(
            datetime.now(timezone.utc) - timedelta(days=7),
            datetime.now(timezone.utc),
        )
        if deals:
            st.dataframe(deals, use_container_width=True)
        else:
            st.write("No recent history deals.")

        st.subheader("Auditable Signal -> Risk -> Order -> Broker Trail")
        trail = repo.get_audit_trail(limit=50)
        st.dataframe(trail, use_container_width=True)

    # TAB 5: Backtest & Walk-Forward Acceptance Gate
    with tabs[4]:
        st.subheader("Walk-Forward Out-of-Sample Validation & Automation Gate")
        if st.button("Run 3-Fold Walk-Forward Backtest on Closed Candles"):
            try:
                bt_cfg = BacktestConfig(
                    canonical_symbol=symbol,
                    timeframe=timeframe,
                    initial_balance=10000.0,
                    risk_per_trade_pct=cfg.risk.risk_per_trade_pct,
                    spread_pips=1.2,
                    slippage_pips=0.3,
                    commission_per_lot_roundtrip=7.0,
                    pip_size=snapshot.metadata.pip_size,
                    contract_size=snapshot.metadata.contract_size,
                    volume_min=snapshot.metadata.volume_min,
                    volume_max=snapshot.metadata.volume_max,
                    volume_step=snapshot.metadata.volume_step,
                )
                wf = run_walk_forward_validation(candles, bt_cfg, cfg, folds=3)
                repo.save_walk_forward_report(wf)

                m1, m2, m3, m4 = st.columns(4)
                m1.metric("OOS Return", f"{wf.oos_combined.net_return_pct:.2f}%")
                m2.metric("OOS Profit Factor", f"{wf.oos_combined.profit_factor:.2f}")
                m3.metric("OOS Max Drawdown", f"{wf.oos_combined.max_drawdown_pct:.2f}%")
                m4.metric("Acceptance Gate", "PASSED" if wf.acceptance_passed else "FAILED")

                st.write(
                    f"Baselines — Buy & Hold: {wf.buy_and_hold_return_pct:.2f}% | "
                    f"SMA(20/50) Crossover: {wf.sma_baseline_result.net_return_pct:.2f}% "
                    f"(PF {wf.sma_baseline_result.profit_factor:.2f})"
                )
                st.json({"fold_summaries": wf.fold_summaries, "acceptance_reasons": wf.acceptance_reasons})
            except Exception as exc:
                st.error(f"Walk-forward failed: {exc}")

    # TAB 6: Logs & Config
    with tabs[5]:
        st.subheader("Recent Application Events (UTC)")
        st.dataframe(repo.get_recent_events(limit=50), use_container_width=True)
        st.subheader("Active Configuration (Secrets Redacted)")
        st.json(
            {
                "symbols": cfg.market.base_symbols,
                "symbol_suffix": cfg.market.symbol_suffix,
                "timeframe": timeframe,
                "risk_per_trade_pct": cfg.risk.risk_per_trade_pct,
                "max_daily_loss_pct": cfg.risk.max_daily_loss_pct,
                "max_total_drawdown_pct": cfg.risk.max_total_drawdown_pct,
                "demo_only_enforced": cfg.execution.demo_only_enforced,
            }
        )
