# Perp DEX Funding Rate Comparator & Arbitrage Finder

One run = live funding, open interest and fees from **7 perp DEXs**: Hyperliquid, Lighter, Aster, dYdX v4, Paradex, Pacifica, Orderly (~1,400 markets, ~10 s).

- Normalizes every venue to an **hourly rate** and **annualized APR** (handles 1h / 4h / 8h intervals).
- For each symbol on ≥2 venues: long the cheapest, short the richest, and computes **net APR after round-trip taker fees** amortized over a hold period (default 7 days) plus **breakeven hours**.
- Flags: both legs earn funding, price gap (symbol mismatch), OI proxy, extreme spreads.

## Output
`type=market`: symbol, venue, fundingRateHourly, fundingAprPct, fundingIntervalHours, markPrice, openInterestUsd, volume24hUsd, takerFee
`type=arbitrage`: symbol, longVenue, shortVenue, longAprPct, shortAprPct, spreadAprPct, roundTripFeesPct, netAprPctAfterFees, breakevenHours, minLegOpenInterestUsd, flags

## Pricing (pay per event)
| Event | Price |
|---|---|
| Actor start | $0.01 |
| Market record | $0.0005 |
| Arbitrage record | $0.003 |
A full run with all markets costs ≈ $0.75; arbitrage-only (`includeMarkets=false`) ≈ $0.10–0.30.

## Caveats
Funding is a current snapshot and changes every hour. Fees are base taker tiers; slippage, withdrawal/bridge costs and borrow not included. Aster OI is a 24h-volume proxy. Not financial advice.
