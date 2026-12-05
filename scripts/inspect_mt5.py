"""Windows diagnostic CLI for inspecting live MT5 terminal, account mode, and symbol metadata."""

from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from config import load_config
from core.mt5_client import MT5Client
from data.validation import validate_and_filter_candles
from datetime import datetime, timezone


def main() -> int:
    cfg = load_config()
    client = MT5Client(cfg.mt5, cfg.market)
    ok, msg = client.connect()
    print(f"MT5 Connect: ok={ok} | {msg}")
    if not ok:
        return 1

    try:
        acct = client.get_account_info()
        print("Account Info:", json.dumps(acct.__dict__, default=str, indent=2) if acct else "None")
        now = datetime.now(timezone.utc)
        for sym in cfg.market.base_symbols:
            meta = client.get_symbol_metadata(sym)
            tick = client.get_tick(sym)
            rates = client.get_rates(sym, cfg.market.default_timeframe, 20)
            rep = validate_and_filter_candles(rates, cfg.market.default_timeframe, now)
            print(f"\n--- {sym} ---")
            print("Metadata:", meta)
            print("Tick:", tick)
            print(
                f"Closed bars={len(rep.valid_closed_candles)}, "
                f"excluded_forming={rep.excluded_incomplete_count}, stale={rep.is_stale}"
            )
    finally:
        client.disconnect()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
