"""Broker abstraction, real MetaTrader 5 client, and deterministic mock fixture.

The MetaTrader5 Python package only runs on Windows alongside a MetaTrader 5
terminal. This module isolates all MT5 IPC calls behind ``BrokerClient`` so
core logic, risk management, execution safety, and tests operate cleanly on any
platform and can be thoroughly verified with ``MockBrokerClient``.
"""

from __future__ import annotations

import math
from abc import ABC, abstractmethod
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple

from config import MarketSettings, MT5Settings, TIMEFRAME_SECONDS
from core.logging_config import get_logger
from core.types import (
    AccountInfo,
    AccountMode,
    Candle,
    PositionInfo,
    SignalAction,
    SymbolMetadata,
    TickData,
)

try:
    import MetaTrader5 as mt5  # type: ignore
except ImportError:  # pragma: no cover - non-Windows or uninstalled MT5
    mt5 = None


logger = get_logger("mt5_client")


class BrokerConnectionError(RuntimeError):
    """Raised when the broker terminal cannot be initialized or queried."""


class BrokerClient(ABC):
    """Abstract interface for market data, sizing calculations, and demo orders."""

    @property
    @abstractmethod
    def is_connected(self) -> bool:
        ...

    @property
    @abstractmethod
    def is_live_mt5(self) -> bool:
        ...

    @abstractmethod
    def connect(self) -> Tuple[bool, str]:
        ...

    @abstractmethod
    def disconnect(self) -> None:
        ...

    @abstractmethod
    def get_account_info(self) -> Optional[AccountInfo]:
        ...

    @abstractmethod
    def get_symbol_metadata(self, canonical_symbol: str) -> Optional[SymbolMetadata]:
        ...

    @abstractmethod
    def get_tick(self, canonical_symbol: str) -> Optional[TickData]:
        ...

    @abstractmethod
    def get_rates(
        self, canonical_symbol: str, timeframe: str, count: int
    ) -> List[Candle]:
        """Return raw candles ordered chronologically (may include forming bar)."""
        ...

    @abstractmethod
    def calc_profit(
        self,
        canonical_symbol: str,
        action: SignalAction,
        volume: float,
        price_open: float,
        price_close: float,
    ) -> Optional[float]:
        """Calculate exact profit/loss in account currency via broker engine."""
        ...

    @abstractmethod
    def calc_margin(
        self,
        canonical_symbol: str,
        action: SignalAction,
        volume: float,
        price: float,
    ) -> Optional[float]:
        """Calculate required margin in account currency via broker engine."""
        ...

    @abstractmethod
    def order_check(self, request: Dict[str, Any]) -> Dict[str, Any]:
        """Validate an order request via MT5 order_check before sending."""
        ...

    @abstractmethod
    def order_send(self, request: Dict[str, Any]) -> Dict[str, Any]:
        """Transmit an order request to the broker."""
        ...

    @abstractmethod
    def get_open_positions(self) -> List[PositionInfo]:
        ...

    @abstractmethod
    def get_history_deals(
        self, start_utc: datetime, end_utc: datetime
    ) -> List[Dict[str, Any]]:
        ...


class MT5Client(BrokerClient):
    """Production MetaTrader 5 IPC client for Windows 10/11."""

    _TIMEFRAME_MAP = {
        "M5": "TIMEFRAME_M5",
        "M15": "TIMEFRAME_M15",
        "M30": "TIMEFRAME_M30",
        "H1": "TIMEFRAME_H1",
        "H4": "TIMEFRAME_H4",
        "D1": "TIMEFRAME_D1",
    }

    def __init__(self, mt5_settings: MT5Settings, market_settings: MarketSettings) -> None:
        self._mt5_settings = mt5_settings
        self._market = market_settings
        self._connected = False

    @property
    def is_connected(self) -> bool:
        return self._connected and mt5 is not None

    @property
    def is_live_mt5(self) -> bool:
        return True

    def connect(self) -> Tuple[bool, str]:
        if mt5 is None:
            return False, "MetaTrader5 Python package is not available on this OS/environment."

        init_kwargs: Dict[str, Any] = {
            "timeout": self._mt5_settings.timeout_ms,
        }
        if self._mt5_settings.terminal_path:
            init_kwargs["path"] = self._mt5_settings.terminal_path
        if self._mt5_settings.login and self._mt5_settings.password and self._mt5_settings.server:
            init_kwargs["login"] = int(self._mt5_settings.login)
            init_kwargs["password"] = self._mt5_settings.password
            init_kwargs["server"] = self._mt5_settings.server

        ok = mt5.initialize(**init_kwargs)
        if not ok:
            err = mt5.last_error()
            self._connected = False
            msg = f"MT5 initialize() failed: {err}"
            logger.error(msg)
            return False, msg

        self._connected = True
        info = mt5.terminal_info()
        logger.info(
            "MT5 terminal initialized (connected=%s, trade_allowed=%s)",
            getattr(info, "connected", None),
            getattr(info, "trade_allowed", None),
        )
        return True, "Connected to MetaTrader 5 terminal."

    def disconnect(self) -> None:
        if mt5 is not None and self._connected:
            mt5.shutdown()
        self._connected = False

    def get_account_info(self) -> Optional[AccountInfo]:
        if not self.is_connected:
            return None
        raw = mt5.account_info()
        if raw is None:
            logger.warning("MT5 account_info() returned None: %s", mt5.last_error())
            return None

        mode_map = {
            getattr(mt5, "ACCOUNT_TRADE_MODE_DEMO", 0): AccountMode.DEMO,
            getattr(mt5, "ACCOUNT_TRADE_MODE_CONTEST", 1): AccountMode.CONTEST,
            getattr(mt5, "ACCOUNT_TRADE_MODE_REAL", 2): AccountMode.REAL,
        }
        trade_mode = mode_map.get(int(raw.trade_mode), AccountMode.UNKNOWN)
        return AccountInfo(
            login=int(raw.login),
            server=str(raw.server),
            broker=str(getattr(raw, "company", "")),
            currency=str(raw.currency),
            balance=float(raw.balance),
            equity=float(raw.equity),
            margin=float(raw.margin),
            margin_free=float(raw.margin_free),
            margin_level=float(raw.margin_level) if raw.margin > 0 else 9999.0,
            leverage=int(raw.leverage),
            trade_mode=trade_mode,
            trade_allowed=bool(raw.trade_allowed),
            timestamp_utc=datetime.now(timezone.utc),
        )

    def get_symbol_metadata(self, canonical_symbol: str) -> Optional[SymbolMetadata]:
        if not self.is_connected:
            return None
        broker_symbol = self._market.resolve_broker_symbol(canonical_symbol)
        if not mt5.symbol_select(broker_symbol, True):
            logger.warning("Failed to select symbol %s in Market Watch", broker_symbol)
            return None
        info = mt5.symbol_info(broker_symbol)
        if info is None:
            logger.warning("symbol_info(%s) returned None", broker_symbol)
            return None

        digits = int(info.digits)
        point = float(info.point)
        pip_size = point * 10.0 if digits in (3, 5) else point

        filling_flags = int(getattr(info, "filling_mode", 0))
        filling_modes: List[str] = []
        if filling_flags & getattr(mt5, "SYMBOL_FILLING_FOK", 1):
            filling_modes.append("FOK")
        if filling_flags & getattr(mt5, "SYMBOL_FILLING_IOC", 2):
            filling_modes.append("IOC")
        # SYMBOL_TRADE_EXECUTION_EXCHANGE / MARKET often allow RETURN
        if not filling_modes or (filling_flags & 4):
            filling_modes.append("RETURN")

        trade_mode_val = int(getattr(info, "trade_mode", 4))
        if trade_mode_val == getattr(mt5, "SYMBOL_TRADE_MODE_DISABLED", 0):
            trade_mode = "DISABLED"
        elif trade_mode_val == getattr(mt5, "SYMBOL_TRADE_MODE_CLOSEONLY", 3):
            trade_mode = "CLOSEONLY"
        else:
            trade_mode = "FULL"

        return SymbolMetadata(
            canonical_symbol=canonical_symbol.upper(),
            broker_symbol=broker_symbol,
            digits=digits,
            point=point,
            pip_size=pip_size,
            contract_size=float(info.trade_contract_size),
            volume_min=float(info.volume_min),
            volume_max=float(info.volume_max),
            volume_step=float(info.volume_step),
            stops_level_points=int(info.trade_stops_level),
            freeze_level_points=int(info.trade_freeze_level),
            filling_modes=filling_modes,
            trade_mode=trade_mode,
            currency_base=str(info.currency_base),
            currency_profit=str(info.currency_profit),
            currency_margin=str(info.currency_margin),
            swap_long=float(getattr(info, "swap_long", 0.0)),
            swap_short=float(getattr(info, "swap_short", 0.0)),
        )

    def get_tick(self, canonical_symbol: str) -> Optional[TickData]:
        if not self.is_connected:
            return None
        meta = self.get_symbol_metadata(canonical_symbol)
        if meta is None:
            return None
        tick = mt5.symbol_info_tick(meta.broker_symbol)
        if tick is None:
            return None
        spread_points = int(round((float(tick.ask) - float(tick.bid)) / meta.point))
        spread_pips = (float(tick.ask) - float(tick.bid)) / meta.pip_size
        tick_time = datetime.fromtimestamp(int(tick.time), tz=timezone.utc)
        return TickData(
            broker_symbol=meta.broker_symbol,
            bid=float(tick.bid),
            ask=float(tick.ask),
            last=float(tick.last),
            spread_points=spread_points,
            spread_pips=spread_pips,
            time_utc=tick_time,
        )

    def get_rates(
        self, canonical_symbol: str, timeframe: str, count: int
    ) -> List[Candle]:
        if not self.is_connected:
            return []
        tf_attr = self._TIMEFRAME_MAP.get(timeframe.upper())
        if tf_attr is None:
            raise ValueError(f"Unsupported timeframe: {timeframe}")
        tf_const = getattr(mt5, tf_attr)
        broker_symbol = self._market.resolve_broker_symbol(canonical_symbol)
        mt5.symbol_select(broker_symbol, True)
        rates = mt5.copy_rates_from_pos(broker_symbol, tf_const, 0, count)
        if rates is None or len(rates) == 0:
            logger.warning("copy_rates_from_pos returned empty for %s %s", broker_symbol, timeframe)
            return []

        candles: List[Candle] = []
        for row in rates:
            ts = datetime.fromtimestamp(int(row["time"]), tz=timezone.utc)
            candles.append(
                Candle(
                    symbol=canonical_symbol.upper(),
                    timeframe=timeframe.upper(),
                    time_utc=ts,
                    open=float(row["open"]),
                    high=float(row["high"]),
                    low=float(row["low"]),
                    close=float(row["close"]),
                    tick_volume=int(row["tick_volume"]),
                    spread_points=int(row["spread"]),
                    real_volume=int(row["real_volume"]),
                    is_closed=True,  # Marked closed/open by data.validation
                )
            )
        candles.sort(key=lambda c: c.time_utc)
        return candles

    def calc_profit(
        self,
        canonical_symbol: str,
        action: SignalAction,
        volume: float,
        price_open: float,
        price_close: float,
    ) -> Optional[float]:
        if not self.is_connected:
            return None
        broker_symbol = self._market.resolve_broker_symbol(canonical_symbol)
        order_type = (
            mt5.ORDER_TYPE_BUY if action == SignalAction.BUY else mt5.ORDER_TYPE_SELL
        )
        profit = mt5.order_calc_profit(order_type, broker_symbol, volume, price_open, price_close)
        return float(profit) if profit is not None else None

    def calc_margin(
        self,
        canonical_symbol: str,
        action: SignalAction,
        volume: float,
        price: float,
    ) -> Optional[float]:
        if not self.is_connected:
            return None
        broker_symbol = self._market.resolve_broker_symbol(canonical_symbol)
        order_type = (
            mt5.ORDER_TYPE_BUY if action == SignalAction.BUY else mt5.ORDER_TYPE_SELL
        )
        margin = mt5.order_calc_margin(order_type, broker_symbol, volume, price)
        return float(margin) if margin is not None else None

    def order_check(self, request: Dict[str, Any]) -> Dict[str, Any]:
        if not self.is_connected:
            return {"retcode": -1, "comment": "MT5 not connected"}
        res = mt5.order_check(self._to_mt5_request(request))
        if res is None:
            return {"retcode": -1, "comment": str(mt5.last_error())}
        return {
            "retcode": int(res.retcode),
            "balance": float(res.balance),
            "equity": float(res.equity),
            "margin": float(res.margin),
            "margin_free": float(res.margin_free),
            "margin_level": float(res.margin_level),
            "comment": str(res.comment),
        }

    def order_send(self, request: Dict[str, Any]) -> Dict[str, Any]:
        if not self.is_connected:
            return {"retcode": -1, "comment": "MT5 not connected"}
        res = mt5.order_send(self._to_mt5_request(request))
        if res is None:
            return {"retcode": -999, "comment": f"order_send returned None: {mt5.last_error()}"}
        return {
            "retcode": int(res.retcode),
            "deal": int(res.deal),
            "order": int(res.order),
            "volume": float(res.volume),
            "price": float(res.price),
            "comment": str(res.comment),
            "request_id": int(getattr(res, "request_id", 0)),
        }

    def _to_mt5_request(self, req: Dict[str, Any]) -> Dict[str, Any]:
        fill_map = {
            "FOK": getattr(mt5, "ORDER_FILLING_FOK", 0),
            "IOC": getattr(mt5, "ORDER_FILLING_IOC", 1),
            "RETURN": getattr(mt5, "ORDER_FILLING_RETURN", 2),
        }
        action_val = req.get("action_type", "BUY")
        order_type = (
            mt5.ORDER_TYPE_BUY if action_val == "BUY" else mt5.ORDER_TYPE_SELL
        )
        return {
            "action": mt5.TRADE_ACTION_DEAL,
            "symbol": req["symbol"],
            "volume": float(req["volume"]),
            "type": order_type,
            "price": float(req["price"]),
            "sl": float(req["sl"]),
            "tp": float(req["tp"]),
            "deviation": int(req.get("deviation", 20)),
            "magic": int(req.get("magic", 20260401)),
            "comment": str(req.get("comment", "FIE_DEMO"))[:31],
            "type_time": mt5.ORDER_TIME_GTC,
            "type_filling": fill_map.get(req.get("filling_mode", "IOC"), mt5.ORDER_FILLING_IOC),
        }

    def get_open_positions(self) -> List[PositionInfo]:
        if not self.is_connected:
            return []
        raw_positions = mt5.positions_get()
        if raw_positions is None:
            return []
        out: List[PositionInfo] = []
        for pos in raw_positions:
            action = SignalAction.BUY if int(pos.type) == 0 else SignalAction.SELL
            out.append(
                PositionInfo(
                    ticket=int(pos.ticket),
                    broker_symbol=str(pos.symbol),
                    canonical_symbol=self._market.resolve_canonical_symbol(str(pos.symbol)),
                    action=action,
                    volume=float(pos.volume),
                    open_price=float(pos.price_open),
                    current_price=float(pos.price_current),
                    stop_loss=float(pos.sl),
                    take_profit=float(pos.tp),
                    profit=float(pos.profit),
                    swap=float(pos.swap),
                    commission=0.0,
                    magic_number=int(pos.magic),
                    comment=str(pos.comment),
                    opened_at_utc=datetime.fromtimestamp(int(pos.time), tz=timezone.utc),
                )
            )
        return out

    def get_history_deals(
        self, start_utc: datetime, end_utc: datetime
    ) -> List[Dict[str, Any]]:
        if not self.is_connected:
            return []
        deals = mt5.history_deals_get(start_utc, end_utc)
        if deals is None:
            return []
        return [
            {
                "ticket": int(d.ticket),
                "order": int(d.order),
                "symbol": str(d.symbol),
                "volume": float(d.volume),
                "price": float(d.price),
                "profit": float(d.profit),
                "commission": float(d.commission),
                "swap": float(d.swap),
                "time_utc": datetime.fromtimestamp(int(d.time), tz=timezone.utc).isoformat(),
                "comment": str(d.comment),
            }
            for d in deals
        ]


class MockBrokerClient(BrokerClient):
    """Deterministic offline broker fixture for unit/integration testing and Linux dev."""

    def __init__(
        self,
        market_settings: Optional[MarketSettings] = None,
        account_mode: AccountMode = AccountMode.DEMO,
        initial_balance: float = 10000.0,
        now_utc: Optional[datetime] = None,
        include_forming_candle: bool = True,
    ) -> None:
        self._market = market_settings or MarketSettings()
        self._connected = False
        self._account_mode = account_mode
        self._balance = initial_balance
        self._equity = initial_balance
        self._now_utc = now_utc or datetime(2026, 4, 15, 14, 25, 0, tzinfo=timezone.utc)
        self._include_forming_candle = include_forming_candle
        self._positions: List[PositionInfo] = []
        self._history_deals: List[Dict[str, Any]] = []
        self._next_ticket = 100001
        self._simulated_send_mode: str = "FILLED"  # FILLED | REQUOTE | PARTIAL | TIMEOUT | UNCERTAIN | REJECTED
        self._custom_candles: Dict[Tuple[str, str], List[Candle]] = {}
        self._custom_ticks: Dict[str, TickData] = {}
        self._custom_metadata: Dict[str, SymbolMetadata] = {}

    @property
    def is_connected(self) -> bool:
        return self._connected

    @property
    def is_live_mt5(self) -> bool:
        return False

    def set_now_utc(self, dt: datetime) -> None:
        self._now_utc = dt

    def set_account_mode(self, mode: AccountMode) -> None:
        self._account_mode = mode

    def set_equity(self, balance: float, equity: Optional[float] = None) -> None:
        self._balance = balance
        self._equity = equity if equity is not None else balance

    def set_simulated_send_mode(self, mode: str) -> None:
        self._simulated_send_mode = mode

    def set_open_positions(self, positions: List[PositionInfo]) -> None:
        self._positions = list(positions)

    def set_custom_candles(self, symbol: str, timeframe: str, candles: List[Candle]) -> None:
        self._custom_candles[(symbol.upper(), timeframe.upper())] = list(candles)

    def set_custom_tick(self, symbol: str, tick: TickData) -> None:
        self._custom_ticks[symbol.upper()] = tick

    def set_custom_metadata(self, symbol: str, meta: SymbolMetadata) -> None:
        self._custom_metadata[symbol.upper()] = meta

    def connect(self) -> Tuple[bool, str]:
        self._connected = True
        return True, "Connected to MockBrokerClient (offline deterministic fixture)."

    def disconnect(self) -> None:
        self._connected = False

    def get_account_info(self) -> Optional[AccountInfo]:
        if not self._connected:
            return None
        used_margin = sum(p.volume * 3333.0 for p in self._positions)
        free_margin = max(0.0, self._equity - used_margin)
        margin_level = (self._equity / used_margin * 100.0) if used_margin > 0 else 9999.0
        return AccountInfo(
            login=50123456,
            server="MockBroker-Demo",
            broker="MockBroker Markets",
            currency="USD",
            balance=self._balance,
            equity=self._equity,
            margin=used_margin,
            margin_free=free_margin,
            margin_level=margin_level,
            leverage=30,
            trade_mode=self._account_mode,
            trade_allowed=True,
            timestamp_utc=self._now_utc,
        )

    def get_symbol_metadata(self, canonical_symbol: str) -> Optional[SymbolMetadata]:
        if not self._connected:
            return None
        sym = canonical_symbol.upper()
        if sym in self._custom_metadata:
            return self._custom_metadata[sym]
        broker_sym = self._market.resolve_broker_symbol(sym)
        is_jpy = sym.endswith("JPY")
        digits = 3 if is_jpy else 5
        point = 0.001 if is_jpy else 0.00001
        pip_size = 0.01 if is_jpy else 0.0001
        return SymbolMetadata(
            canonical_symbol=sym,
            broker_symbol=broker_sym,
            digits=digits,
            point=point,
            pip_size=pip_size,
            contract_size=100000.0,
            volume_min=0.01,
            volume_max=50.0,
            volume_step=0.01,
            stops_level_points=50,  # 5.0 pips minimum stop distance
            freeze_level_points=10,
            filling_modes=["IOC", "FOK"],
            trade_mode="FULL",
            currency_base=sym[:3],
            currency_profit=sym[3:6],
            currency_margin=sym[:3],
            swap_long=-3.5,
            swap_short=1.1,
        )

    def get_tick(self, canonical_symbol: str) -> Optional[TickData]:
        if not self._connected:
            return None
        sym = canonical_symbol.upper()
        if sym in self._custom_ticks:
            return self._custom_ticks[sym]
        meta = self.get_symbol_metadata(sym)
        assert meta is not None
        candles = self.get_rates(sym, self._market.default_timeframe, 2)
        ref = candles[-1].close if candles else (151.200 if sym.endswith("JPY") else 1.08500)
        half_spread = 0.6 * meta.pip_size
        bid = round(ref - half_spread, meta.digits)
        ask = round(ref + half_spread, meta.digits)
        return TickData(
            broker_symbol=meta.broker_symbol,
            bid=bid,
            ask=ask,
            last=ref,
            spread_points=int(round((ask - bid) / meta.point)),
            spread_pips=round((ask - bid) / meta.pip_size, 2),
            time_utc=self._now_utc,
        )

    def get_rates(
        self, canonical_symbol: str, timeframe: str, count: int
    ) -> List[Candle]:
        if not self._connected:
            return []
        sym = canonical_symbol.upper()
        tf = timeframe.upper()
        if (sym, tf) in self._custom_candles:
            return self._custom_candles[(sym, tf)][-count:]

        step_sec = TIMEFRAME_SECONDS[tf]
        epoch = int(self._now_utc.timestamp())
        current_bar_open_ts = (epoch // step_sec) * step_sec
        start_offset = 0 if self._include_forming_candle else 1
        total_needed = count

        base_price = {"EURUSD": 1.0820, "GBPUSD": 1.2640, "USDJPY": 150.40}.get(sym, 1.1000)
        pip = 0.01 if sym.endswith("JPY") else 0.0001
        seed_shift = {"EURUSD": 0.0, "GBPUSD": 1.3, "USDJPY": 2.7}.get(sym, 0.5)

        candles: List[Candle] = []
        price = base_price
        for idx in range(total_needed):
            bars_back = total_needed - 1 - idx + start_offset
            bar_ts = current_bar_open_ts - bars_back * step_sec
            dt = datetime.fromtimestamp(bar_ts, tz=timezone.utc)

            # Deterministic multi-regime price curve (trend -> range -> reversal)
            phase = (idx + seed_shift * 10.0) / 18.0
            drift = 2.2 * pip * math.sin(phase * 0.45) + 1.4 * pip * math.cos(phase * 1.3)
            noise = 0.8 * pip * math.sin(idx * 1.7 + seed_shift)
            o = price
            c = max(pip * 10, o + drift + noise)
            wick_up = abs(math.sin(idx * 0.9 + 1.1)) * 4.5 * pip
            wick_dn = abs(math.cos(idx * 1.1 + 0.4)) * 4.5 * pip
            h = max(o, c) + wick_up
            l = min(o, c) - wick_dn
            digits = 3 if sym.endswith("JPY") else 5
            candles.append(
                Candle(
                    symbol=sym,
                    timeframe=tf,
                    time_utc=dt,
                    open=round(o, digits),
                    high=round(h, digits),
                    low=round(l, digits),
                    close=round(c, digits),
                    tick_volume=120 + (idx % 45) * 7,
                    spread_points=12,
                    real_volume=0,
                    is_closed=True,
                )
            )
            price = c
        return candles

    def calc_profit(
        self,
        canonical_symbol: str,
        action: SignalAction,
        volume: float,
        price_open: float,
        price_close: float,
    ) -> Optional[float]:
        meta = self.get_symbol_metadata(canonical_symbol)
        if meta is None:
            return None
        sign = 1.0 if action == SignalAction.BUY else -1.0
        price_diff = (price_close - price_open) * sign
        raw_profit = price_diff * meta.contract_size * volume
        # Convert quote currency to USD account currency
        if meta.currency_profit == "USD":
            return round(raw_profit, 2)
        if meta.currency_profit == "JPY":
            conv = price_close if price_close > 0 else 150.0
            return round(raw_profit / conv, 2)
        return round(raw_profit, 2)

    def calc_margin(
        self,
        canonical_symbol: str,
        action: SignalAction,
        volume: float,
        price: float,
    ) -> Optional[float]:
        meta = self.get_symbol_metadata(canonical_symbol)
        acct = self.get_account_info()
        if meta is None or acct is None:
            return None
        notional_usd = volume * meta.contract_size
        if meta.currency_base != "USD":
            notional_usd *= price
        return round(notional_usd / max(1, acct.leverage), 2)

    def order_check(self, request: Dict[str, Any]) -> Dict[str, Any]:
        acct = self.get_account_info()
        if acct is None:
            return {"retcode": -1, "comment": "Not connected"}
        canonical = self._market.resolve_canonical_symbol(request["symbol"])
        meta = self.get_symbol_metadata(canonical)
        if meta is None:
            return {"retcode": 10013, "comment": "Invalid symbol"}
        vol = float(request["volume"])
        if vol < meta.volume_min or vol > meta.volume_max:
            return {"retcode": 10014, "comment": "Invalid volume"}
        if request.get("filling_mode") not in meta.filling_modes:
            return {"retcode": 10030, "comment": "Unsupported filling mode"}
        margin = self.calc_margin(
            canonical,
            SignalAction(request.get("action_type", "BUY")),
            vol,
            float(request["price"]),
        ) or 0.0
        if margin > acct.margin_free:
            return {"retcode": 10019, "comment": "No money"}
        return {
            "retcode": 0,
            "balance": acct.balance,
            "equity": acct.equity,
            "margin": margin,
            "margin_free": acct.margin_free - margin,
            "margin_level": (acct.equity / max(1.0, acct.margin + margin)) * 100.0,
            "comment": "Done",
        }

    def order_send(self, request: Dict[str, Any]) -> Dict[str, Any]:
        mode = self._simulated_send_mode
        if mode == "REQUOTE":
            return {"retcode": 10004, "deal": 0, "order": 0, "volume": 0.0, "price": 0.0, "comment": "Requote"}
        if mode == "TIMEOUT":
            return {"retcode": 10012, "deal": 0, "order": 0, "volume": 0.0, "price": 0.0, "comment": "Request timeout"}
        if mode == "UNCERTAIN":
            return {"retcode": -999, "deal": 0, "order": 0, "volume": 0.0, "price": 0.0, "comment": "IPC transport dropped; status unknown"}
        if mode == "REJECTED":
            return {"retcode": 10016, "deal": 0, "order": 0, "volume": 0.0, "price": 0.0, "comment": "Invalid stops"}

        check = self.order_check(request)
        if check["retcode"] != 0:
            return {"retcode": check["retcode"], "deal": 0, "order": 0, "volume": 0.0, "price": 0.0, "comment": check["comment"]}

        req_vol = float(request["volume"])
        filled_vol = round(req_vol * 0.5, 2) if mode == "PARTIAL" else req_vol
        retcode = 10010 if mode == "PARTIAL" else 10009  # DONE_PARTIAL vs DONE
        ticket = self._next_ticket
        deal_ticket = self._next_ticket + 500000
        self._next_ticket += 1

        canonical = self._market.resolve_canonical_symbol(request["symbol"])
        action = SignalAction(request.get("action_type", "BUY"))
        pos = PositionInfo(
            ticket=ticket,
            broker_symbol=request["symbol"],
            canonical_symbol=canonical,
            action=action,
            volume=filled_vol,
            open_price=float(request["price"]),
            current_price=float(request["price"]),
            stop_loss=float(request["sl"]),
            take_profit=float(request["tp"]),
            profit=0.0,
            swap=0.0,
            commission=-3.5 * filled_vol,
            magic_number=int(request.get("magic", 20260401)),
            comment=str(request.get("comment", "FIE_DEMO")),
            opened_at_utc=self._now_utc,
        )
        self._positions.append(pos)
        self._history_deals.append(
            {
                "ticket": deal_ticket,
                "order": ticket,
                "symbol": request["symbol"],
                "volume": filled_vol,
                "price": float(request["price"]),
                "profit": 0.0,
                "commission": -3.5 * filled_vol,
                "swap": 0.0,
                "time_utc": self._now_utc.isoformat(),
                "comment": pos.comment,
            }
        )
        return {
            "retcode": retcode,
            "deal": deal_ticket,
            "order": ticket,
            "volume": filled_vol,
            "price": float(request["price"]),
            "comment": "Request executed partial" if mode == "PARTIAL" else "Request executed",
        }

    def get_open_positions(self) -> List[PositionInfo]:
        return list(self._positions)

    def get_history_deals(
        self, start_utc: datetime, end_utc: datetime
    ) -> List[Dict[str, Any]]:
        return list(self._history_deals)
