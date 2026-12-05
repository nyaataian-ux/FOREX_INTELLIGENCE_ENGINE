# Windows 10/11 Setup & Troubleshooting

## Prerequisites
- Windows 10 or Windows 11 (64-bit)
- Python 3.11 (64-bit)
- MetaTrader 5 desktop terminal logged into a **DEMO** broker account
- VS Code with Python extension

## Step-by-Step Verification
1. Open VS Code terminal (`Ctrl + ~`) in `FOREX_INTELLIGENCE_ENGINE`.
2. Create and activate `.venv`:
   ```powershell
   py -3.11 -m venv .venv
   .\.venv\Scripts\Activate.ps1
   pip install -r requirements.txt
   ```
3. Optionally copy `.env.example` to `.env` and set `MT5_TERMINAL_PATH` and `FIE_SYMBOL_SUFFIX`.
4. Open MT5 and log into the account to monitor. FIE detects the mode from the terminal: DEMO accounts can use the guarded demo-order workflow; REAL accounts are read-only.
5. Run `python scripts\inspect_mt5.py` while MT5 is open and verify the reported account mode and fresh symbol data.
6. Run `pytest -v`.
7. Run `streamlit run app.py`.

## Common Issues
- **`MetaTrader5` install fails on 32-bit Python**: Uninstall 32-bit Python and install Python 3.11 64-bit.
- **`No money` / `Invalid volume` in `order_check`**: Broker minimum lot size (`0.01`) may exceed your `0.5%` equity risk budget on wide ATR stops with small demo balances. `RiskManager` intentionally rejects rather than oversizing.
- **Broker uses suffix like `EURUSD.m`**: Set `FIE_SYMBOL_SUFFIX=".m"` in `.env`.
- **REAL account shows read-only status**: This is intentional. Switch the MT5 desktop terminal to a DEMO account to access demo-order controls; FIE never submits orders to REAL accounts.
