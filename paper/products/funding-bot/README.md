# SWAN Funding Spreads — free Telegram channel bot (v0.1)

English-only, one-way channel posting. **Data only, not financial advice. Not available in South Korea.**

- Venues (7): Hyperliquid, Lighter, Extended, Variational, Pacifica (1h-settlement DEXs) + Bybit, dYdX.
- Every hour: fetch all public funding/OI → build every cross-venue pair per symbol → drop pairs with a >1% price gap,
  min-leg OI < $1M, 24h volume < $0.5M → walk live order books for a **$10k/leg** market order (Variational: RFQ quotes
  interpolated between $1k and $100k) → cost = taker fees + slippage, open+close, both legs.
- Net APR = gross APR − cost × 8760 / 168 (7-day hold). Breakeven hours = cost ÷ hourly spread.
- **Free tier**: top 5 symbols (one pair each) from the snapshot taken ≥60 min earlier. First run only stores a snapshot.
- **Pro / API**: `fundingbot/pro.py` stub (AlertRule filters, preview formatter, JSON payload shape). No payments.

## Run
```
python run.py                 # DRY_RUN=1 default → writes out/<ts>_free.txt
python run.py --no-delay --pro-preview   # samples only
python -m pytest -q tests
```
Live posting needs `.env` with TELEGRAM_BOT_TOKEN + TELEGRAM_CHANNEL_ID and `DRY_RUN=0`. launchd template in `launchd/` (not loaded).

Caveats: funding is a current snapshot, annualized; it changes hourly. Withdrawal/bridge costs, margin, liquidation and
hedge-timing risk are not included. Equity/commodity perps can show 0% funding outside market hours (flagged).
