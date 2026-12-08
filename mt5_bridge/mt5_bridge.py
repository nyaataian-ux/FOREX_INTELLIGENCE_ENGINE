"""
Local Windows MetaTrader 5 HTTP Bridge for Forex Intelligence Engine (FIE).

Runs locally alongside your MetaTrader 5 terminal on Windows without MetaApi.
Requires only the official MetaTrader5 Python package (stdlib HTTP server + JSON).

Usage:
  pip install -r mt5_bridge/requirements.txt
  python mt5_bridge/mt5_bridge.py

Environment variables (optional if MT5 terminal is already open & logged in):
  MT5_BRIDGE_HOST=127.0.0.1
  MT5_BRIDGE_PORT=8787
  MT5_BRIDGE_TOKEN=           # Recommended shared Bearer token matching Node .env
  MT5_TERMINAL_PATH=          # Optional full path to terminal64.exe
  MT5_LOGIN=                  # Optional MT5 account number
  MT5_PASSWORD=               # Optional MT5 password
  MT5_SERVER=                 # Optional broker server name
"""

from __future__ import annotations

import hmac
import json
import os
import re
import threading
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlparse

try:
    import MetaTrader5 as mt5
except ImportError as exc:
    raise SystemExit(
        "MetaTrader5 package is required on Windows. Install with: pip install MetaTrader5"
    ) from exc


MT5_LOCK = threading.Lock()
HOST = os.environ.get("MT5_BRIDGE_HOST", "127.0.0.1").strip() or "127.0.0.1"
PORT = int(os.environ.get("MT5_BRIDGE_PORT", "8787"))
BRIDGE_TOKEN = os.environ.get("MT5_BRIDGE_TOKEN", "").strip()

if HOST not in ("127.0.0.1", "localhost", "::1") and not BRIDGE_TOKEN:
    raise SystemExit(
        "Refusing to bind non-loopback host without MT5_BRIDGE_TOKEN set."
    )


TIMEFRAME_MAP = {
    "M5": mt5.TIMEFRAME_M5,
    "M15": mt5.TIMEFRAME_M15,
    "M30": mt5.TIMEFRAME_M30,
    "H1": mt5.TIMEFRAME_H1,
    "H4": mt5.TIMEFRAME_H4,
    "D1": mt5.TIMEFRAME_D1,
}


def ensure_mt5_initialized() -> None:
    kwargs: dict[str, Any] = {}
    terminal_path = os.environ.get("MT5_TERMINAL_PATH", "").strip()
    login_raw = os.environ.get("MT5_LOGIN", "").strip()
    password = os.environ.get("MT5_PASSWORD", "").strip()
    server = os.environ.get("MT5_SERVER", "").strip()

    if terminal_path:
        kwargs["path"] = terminal_path
    if login_raw and password and server:
        kwargs["login"] = int(login_raw)
        kwargs["password"] = password
        kwargs["server"] = server

    info = mt5.terminal_info()
    if info is not None and mt5.account_info() is not None:
        return

    ok = mt5.initialize(**kwargs) if kwargs else mt5.initialize()
    if not ok:
        err = mt5.last_error()
        raise RuntimeError(f"MT5 initialize() failed: {err}")


def normalize_symbol(raw: str, prefix: str, suffix: str) -> str:
    clean = raw.strip().upper()
    if prefix and not clean.startswith(prefix):
        clean = f"{prefix}{clean}"
    if suffix and not clean.endswith(suffix):
        clean = f"{clean}{suffix}"
    return clean


def categorize_symbol(symbol: str) -> str:
    upper = symbol.upper()
    if re.search(r"(XAU|XAG|WTI|BRENT|OIL|GOLD|SILVER)", upper):
        return "COMMODITY"
    if re.search(r"(US30|US100|NAS100|SPX500|US500|GER40|UK100|JP225)", upper):
        return "INDEX"
    if re.match(r"^[A-Z]{6}", upper):
        return "FOREX"
    return "OTHER"


def detect_filling_mode(symbol_info: Any) -> int:
    mode = getattr(symbol_info, "filling_mode", 0)
    if mode & 2:  # SYMBOL_FILLING_IOC
        return mt5.ORDER_FILLING_IOC
    if mode & 1:  # SYMBOL_FILLING_FOK
        return mt5.ORDER_FILLING_FOK
    return mt5.ORDER_FILLING_RETURN


def pip_size_for(symbol: str) -> float:
    upper = symbol.upper()
    if "JPY" in upper:
        return 0.01
    if "XAU" in upper or "GOLD" in upper:
        return 0.1
    if "US30" in upper or "NAS" in upper or "SPX" in upper:
        return 1.0
    return 0.0001


def get_account_payload() -> dict[str, Any]:
    ensure_mt5_initialized()
    acct = mt5.account_info()
    if acct is None:
        raise RuntimeError(f"MT5 account_info() unavailable: {mt5.last_error()}")

    if acct.trade_mode == mt5.ACCOUNT_TRADE_MODE_REAL:
        trade_mode = "REAL"
    elif acct.trade_mode == mt5.ACCOUNT_TRADE_MODE_CONTEST:
        trade_mode = "CONTEST"
    else:
        trade_mode = "DEMO"

    return {
        "login": str(acct.login),
        "server": str(acct.server),
        "broker": str(getattr(acct, "company", "MetaTrader 5")),
        "currency": str(acct.currency or "USD"),
        "leverage": int(acct.leverage or 100),
        "tradeMode": trade_mode,
        "balance": float(acct.balance),
        "equity": float(acct.equity),
        "marginUsed": float(acct.margin),
        "freeMargin": float(acct.margin_free),
    }


def get_positions_payload() -> list[dict[str, Any]]:
    ensure_mt5_initialized()
    positions = mt5.positions_get()
    if positions is None:
        return []
    out: list[dict[str, Any]] = []
    for pos in positions:
        direction = "SELL" if pos.type == mt5.POSITION_TYPE_SELL else "BUY"
        p_size = pip_size_for(pos.symbol)
        pips = (
            (pos.price_current - pos.price_open) / p_size
            if direction == "BUY"
            else (pos.price_open - pos.price_current) / p_size
        )
        opened_iso = (
            datetime.fromtimestamp(int(pos.time), tz=timezone.utc)
            .isoformat()
            .replace("+00:00", "Z")
        )
        out.append(
            {
                "id": str(pos.ticket),
                "symbol": str(pos.symbol),
                "direction": direction,
                "lots": float(pos.volume),
                "openPrice": float(pos.price_open),
                "currentPrice": float(pos.price_current),
                "stopLoss": float(pos.sl),
                "takeProfit": float(pos.tp),
                "unrealizedPnl": float(pos.profit),
                "pips": round(pips, 1),
                "openedAt": opened_iso,
                "timeframe": "M15",
            }
        )
    return out


def discover_symbols_payload(query: dict[str, list[str]]) -> list[dict[str, Any]]:
    ensure_mt5_initialized()
    prefix = (query.get("prefix") or [""])[0]
    suffix = (query.get("suffix") or [""])[0]
    raw_list = (query.get("symbols") or [""])[0]
    enable_ic = (query.get("enableIndicesAndCommodities") or ["false"])[0].lower() == "true"

    if raw_list.strip():
        candidates = [
            normalize_symbol(s, prefix, suffix)
            for s in raw_list.split(",")
            if s.strip()
        ]
    else:
        candidates = [
            normalize_symbol(s, prefix, suffix)
            for s in ("EURUSD", "GBPUSD", "USDJPY")
        ]

    specs: list[dict[str, Any]] = []
    seen: set[str] = set()
    for sym in candidates:
        if sym in seen:
            continue
        seen.add(sym)
        mt5.symbol_select(sym, True)
        info = mt5.symbol_info(sym)
        if info is None:
            specs.append(
                {
                    "symbol": sym,
                    "baseCurrency": sym[:3],
                    "quoteCurrency": sym[3:6],
                    "category": categorize_symbol(sym),
                    "digits": 5,
                    "tickSize": 0.00001,
                    "tickValue": 1.0,
                    "contractSize": 100000.0,
                    "volumeMin": 0.01,
                    "volumeMax": 100.0,
                    "volumeStep": 0.01,
                    "validated": False,
                    "enabled": False,
                    "validationNotes": "Symbol not found in local MT5 Market Watch",
                }
            )
            continue

        cat = categorize_symbol(sym)
        allowed = cat == "FOREX" or (enable_ic and cat in ("INDEX", "COMMODITY"))
        valid = info.trade_tick_size > 0 and info.trade_contract_size > 0 and info.volume_step > 0

        specs.append(
            {
                "symbol": sym,
                "baseCurrency": str(getattr(info, "currency_base", sym[:3]) or sym[:3]),
                "quoteCurrency": str(getattr(info, "currency_profit", sym[3:6]) or sym[3:6]),
                "category": cat,
                "digits": int(info.digits),
                "tickSize": float(info.trade_tick_size),
                "tickValue": float(info.trade_tick_value or 1.0),
                "contractSize": float(info.trade_contract_size or 100000.0),
                "volumeMin": float(info.volume_min or 0.01),
                "volumeMax": float(info.volume_max or 100.0),
                "volumeStep": float(info.volume_step or 0.01),
                "validated": bool(valid and allowed),
                "enabled": bool(valid and allowed),
                "validationNotes": (
                    "Validated in local MT5 terminal"
                    if valid and allowed
                    else "Category disabled or invalid contract spec"
                ),
            }
        )
    return specs


def get_quote_payload(symbol: str) -> dict[str, Any]:
    ensure_mt5_initialized()
    if not symbol:
        raise ValueError("Missing symbol parameter")
    mt5.symbol_select(symbol, True)
    tick = mt5.symbol_info_tick(symbol)
    if tick is None:
        raise RuntimeError(f"No live tick for {symbol}: {mt5.last_error()}")
    return {
        "symbol": symbol,
        "bid": float(tick.bid),
        "ask": float(tick.ask),
        "timeMs": int(getattr(tick, "time_msc", int(tick.time) * 1000)),
    }


def get_candles_payload(symbol: str, timeframe: str, limit: int) -> list[dict[str, Any]]:
    ensure_mt5_initialized()
    tf = TIMEFRAME_MAP.get(timeframe.upper(), mt5.TIMEFRAME_M15)
    safe_limit = max(50, min(3000, limit))
    mt5.symbol_select(symbol, True)
    rates = mt5.copy_rates_from_pos(symbol, tf, 0, safe_limit)
    if rates is None:
        raise RuntimeError(f"Failed to fetch candles for {symbol} ({timeframe}): {mt5.last_error()}")
    out: list[dict[str, Any]] = []
    for bar in rates:
        iso_time = (
            datetime.fromtimestamp(int(bar["time"]), tz=timezone.utc)
            .isoformat()
            .replace("+00:00", "Z")
        )
        out.append(
            {
                "time": iso_time,
                "open": float(bar["open"]),
                "high": float(bar["high"]),
                "low": float(bar["low"]),
                "close": float(bar["close"]),
                "volume": int(bar["tick_volume"]),
            }
        )
    return out


def submit_order_payload(body: dict[str, Any]) -> dict[str, Any]:
    ensure_mt5_initialized()
    symbol = str(body.get("symbol", "")).strip()
    direction = str(body.get("direction", "")).upper()
    volume = float(body.get("volume", 0))
    stop_loss = float(body.get("stopLoss", 0))
    take_profit = float(body.get("takeProfit", 0))
    comment = str(body.get("comment", "FIE"))[:31]

    if not symbol or direction not in ("BUY", "SELL") or volume <= 0:
        raise ValueError("Invalid order parameters")

    mt5.symbol_select(symbol, True)
    sym_info = mt5.symbol_info(symbol)
    tick = mt5.symbol_info_tick(symbol)
    if sym_info is None or tick is None:
        raise RuntimeError(f"Symbol/tick unavailable for {symbol}")

    order_type = mt5.ORDER_TYPE_BUY if direction == "BUY" else mt5.ORDER_TYPE_SELL
    price = float(tick.ask if direction == "BUY" else tick.bid)

    request = {
        "action": mt5.TRADE_ACTION_DEAL,
        "symbol": symbol,
        "volume": volume,
        "type": order_type,
        "price": price,
        "sl": stop_loss,
        "tp": take_profit,
        "deviation": 20,
        "magic": 20260401,
        "comment": comment,
        "type_time": mt5.ORDER_TIME_GTC,
        "type_filling": detect_filling_mode(sym_info),
    }

    result = mt5.order_send(request)
    if result is None:
        raise RuntimeError(f"order_send returned None: {mt5.last_error()}")

    accepted = result.retcode == mt5.TRADE_RETCODE_DONE
    return {
        "accepted": bool(accepted),
        "orderId": str(result.order) if getattr(result, "order", 0) else None,
        "dealId": str(result.deal) if getattr(result, "deal", 0) else None,
        "fillPrice": float(result.price) if getattr(result, "price", 0) else price,
        "filledVolume": float(getattr(result, "volume", volume) or volume),
        "retCode": str(result.retcode),
        "message": str(getattr(result, "comment", "") or ("Order filled" if accepted else "Order rejected")),
    }


def modify_position_payload(position_id: str, body: dict[str, Any]) -> dict[str, Any]:
    ensure_mt5_initialized()
    ticket = int(position_id)
    positions = mt5.positions_get(ticket=ticket)
    if not positions:
        raise RuntimeError(f"Position #{ticket} not found")
    pos = positions[0]

    request = {
        "action": mt5.TRADE_ACTION_SLTP,
        "symbol": pos.symbol,
        "position": ticket,
        "sl": float(body.get("stopLoss", 0)),
        "tp": float(body.get("takeProfit", 0)),
    }
    result = mt5.order_send(request)
    if result is None:
        return {"modified": False, "message": str(mt5.last_error())}
    return {
        "modified": result.retcode == mt5.TRADE_RETCODE_DONE,
        "retCode": str(result.retcode),
        "message": str(getattr(result, "comment", "")),
    }


def close_position_payload(position_id: str) -> dict[str, Any]:
    ensure_mt5_initialized()
    ticket = int(position_id)
    positions = mt5.positions_get(ticket=ticket)
    if not positions:
        raise RuntimeError(f"Position #{ticket} not found")
    pos = positions[0]
    sym_info = mt5.symbol_info(pos.symbol)
    tick = mt5.symbol_info_tick(pos.symbol)
    if sym_info is None or tick is None:
        raise RuntimeError(f"Market tick unavailable for {pos.symbol}")

    is_buy = pos.type == mt5.POSITION_TYPE_BUY
    close_type = mt5.ORDER_TYPE_SELL if is_buy else mt5.ORDER_TYPE_BUY
    close_price = float(tick.bid if is_buy else tick.ask)

    request = {
        "action": mt5.TRADE_ACTION_DEAL,
        "symbol": pos.symbol,
        "volume": float(pos.volume),
        "type": close_type,
        "position": ticket,
        "price": close_price,
        "deviation": 20,
        "magic": 20260401,
        "comment": "FIE Close",
        "type_time": mt5.ORDER_TIME_GTC,
        "type_filling": detect_filling_mode(sym_info),
    }
    result = mt5.order_send(request)
    if result is None:
        raise RuntimeError(f"close order_send failed: {mt5.last_error()}")

    accepted = result.retcode == mt5.TRADE_RETCODE_DONE
    return {
        "accepted": bool(accepted),
        "orderId": str(result.order) if getattr(result, "order", 0) else None,
        "dealId": str(result.deal) if getattr(result, "deal", 0) else None,
        "fillPrice": float(result.price) if getattr(result, "price", 0) else close_price,
        "filledVolume": float(pos.volume),
        "retCode": str(result.retcode),
        "message": str(getattr(result, "comment", "") or ("Closed" if accepted else "Close rejected")),
    }


class BridgeHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:
        return  # Quiet clean stdout unless explicitly logged

    def _send_json(self, status: int, payload: Any) -> None:
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _is_authorized(self) -> bool:
        if not BRIDGE_TOKEN:
            return True
        header = self.headers.get("Authorization", "")
        if not header.startswith("Bearer "):
            return False
        provided = header[7:].strip()
        return hmac.compare_digest(provided, BRIDGE_TOKEN)

    def _read_json_body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0") or 0)
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def do_GET(self) -> None:
        if not self._is_authorized():
            self._send_json(401, {"message": "Invalid MT5 bridge Bearer token"})
            return

        parsed = urlparse(self.path)
        query = parse_qs(parsed.query)

        try:
            with MT5_LOCK:
                if parsed.path == "/health":
                    acct = get_account_payload()
                    self._send_json(200, {"ok": True, "login": acct["login"], "tradeMode": acct["tradeMode"]})
                elif parsed.path == "/account":
                    self._send_json(200, get_account_payload())
                elif parsed.path == "/positions":
                    self._send_json(200, get_positions_payload())
                elif parsed.path == "/symbols":
                    self._send_json(200, discover_symbols_payload(query))
                elif parsed.path == "/quote":
                    sym = (query.get("symbol") or [""])[0]
                    self._send_json(200, get_quote_payload(sym))
                elif parsed.path == "/candles":
                    sym = (query.get("symbol") or [""])[0]
                    tf = (query.get("timeframe") or ["M15"])[0]
                    limit = int((query.get("limit") or ["1500"])[0])
                    self._send_json(200, get_candles_payload(sym, tf, limit))
                else:
                    self._send_json(404, {"message": f"Unknown endpoint: {parsed.path}"})
        except Exception as exc:
            self._send_json(500, {"message": str(exc)})

    def do_POST(self) -> None:
        if not self._is_authorized():
            self._send_json(401, {"message": "Invalid MT5 bridge Bearer token"})
            return

        parsed = urlparse(self.path)
        try:
            body = self._read_json_body()
            with MT5_LOCK:
                if parsed.path == "/trade":
                    self._send_json(200, submit_order_payload(body))
                    return
                modify_match = re.match(r"^/positions/([^/]+)/modify$", parsed.path)
                if modify_match:
                    self._send_json(200, modify_position_payload(modify_match.group(1), body))
                    return
                close_match = re.match(r"^/positions/([^/]+)/close$", parsed.path)
                if close_match:
                    self._send_json(200, close_position_payload(close_match.group(1)))
                    return
                self._send_json(404, {"message": f"Unknown POST endpoint: {parsed.path}"})
        except Exception as exc:
            self._send_json(500, {"message": str(exc)})


def main() -> None:
    with MT5_LOCK:
        ensure_mt5_initialized()
        acct = get_account_payload()
        print(
            f"[MT5 Bridge] Connected to MT5 account #{acct['login']} "
            f"({acct['server']}, mode={acct['tradeMode']}, balance={acct['balance']} {acct['currency']})"
        )
    server = ThreadingHTTPServer((HOST, PORT), BridgeHandler)
    print(f"[MT5 Bridge] Listening on http://{HOST}:{PORT}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[MT5 Bridge] Shutting down.")
    finally:
        server.server_close()
        mt5.shutdown()


if __name__ == "__main__":
    main()
