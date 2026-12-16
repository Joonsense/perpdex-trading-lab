"""SWAN Funding Router engine. Reuses perp-funding-comparator data layer (perpdata)."""
from __future__ import annotations
import asyncio, os, sys, time
COMP = os.environ.get("PERPDATA_PATH", os.path.join(os.path.dirname(__file__), "..", "..", "perp-funding-comparator", "src"))
sys.path.insert(0, os.path.abspath(COMP))
from perpdata import collect_markets, find_arbitrage, TAKER  # noqa: E402

_CACHE = {"t": 0, "recs": [], "status": []}
TTL = 60

def snapshot(force=False):
    if force or time.time() - _CACHE["t"] > TTL:
        recs, st = asyncio.run(collect_markets())
        _CACHE.update(t=time.time(), recs=recs, status=st)
    return _CACHE["recs"], _CACHE["status"]

def venue_costs(recs, symbol, side, notional, hold_days):
    """All-in cost per venue (USD, + = you pay). side long pays funding when rate>0."""
    sgn = 1 if side == "long" else -1
    out = []
    for r in recs:
        if r["symbol"] != symbol.upper(): continue
        fund = sgn * r["fundingRateHourly"] * 24 * hold_days * notional
        fees = 2 * TAKER[r["venue"]] * notional
        out.append(dict(venue=r["venue"], fundingUsd=round(fund, 2), feesUsd=round(fees, 2), totalUsd=round(fund + fees, 2),
                        fundingAprPct=r["fundingAprPct"], openInterestUsd=r["openInterestUsd"], markPrice=r["markPrice"]))
    return sorted(out, key=lambda x: x["totalUsd"])

def risk_score(best, notional, hold_days):
    """0 (low) - 100 (high): OI depth vs size, funding extremity, hold length."""
    if not best: return None
    s = min(40, 40 * notional / max(best["openInterestUsd"] * 0.01, 1))
    s += min(40, abs(best["fundingAprPct"]) / 2.5)
    s += min(20, hold_days * 1.5)
    return round(s)

def route(symbol="ETH", side="long", notional=10_000, hold_days=7, recs=None):
    recs = recs if recs is not None else snapshot()[0]
    costs = venue_costs(recs, symbol, side, notional, hold_days)
    if not costs: return dict(error=f"no venue lists {symbol}")
    best = costs[0]
    hedge = next((a for a in find_arbitrage([r for r in recs if r["symbol"] == symbol.upper()], min_oi_usd=0, hold_days=hold_days)), None)
    vs_hl = next((c for c in costs if c["venue"] == "hyperliquid"), None)
    return dict(symbol=symbol.upper(), side=side, notional=notional, holdDays=hold_days, best=best, ranking=costs,
                savingVsHyperliquidUsd=round(vs_hl["totalUsd"] - best["totalUsd"], 2) if vs_hl else None,
                hedge=hedge, riskScore=risk_score(best, notional, hold_days),
                note="Snapshot funding; slippage & withdrawal costs excluded. Advisory only, never executes trades.")
