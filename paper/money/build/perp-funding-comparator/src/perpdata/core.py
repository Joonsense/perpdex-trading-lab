from __future__ import annotations
import asyncio, time
from .venues import VENUES
from .fees import TAKER

HOURS_YEAR = 8760

def annualize(hourly: float) -> float:
    return hourly * HOURS_YEAR * 100

async def collect_markets(venues=None):
    """Fetch all venues concurrently. Returns (records, status)."""
    names = list(venues or VENUES)
    async def one(n):
        t = time.time()
        try:
            recs = await asyncio.to_thread(VENUES[n])
            for r in recs:
                r["fundingAprPct"] = round(annualize(r["fundingRateHourly"]), 3)
                r["takerFee"] = TAKER[n]
            return recs, dict(venue=n, ok=True, markets=len(recs), ms=int((time.time() - t) * 1000))
        except Exception as e:  # noqa
            return [], dict(venue=n, ok=False, markets=0, error=str(e)[:200], ms=int((time.time() - t) * 1000))
    res = await asyncio.gather(*(one(n) for n in names))
    return [r for recs, _ in res for r in recs], [s for _, s in res]

def find_arbitrage(recs, min_oi_usd=1_000_000, hold_days=7):
    """For each symbol pick long on lowest-funding venue, short on highest. Net APR amortizes
    round-trip taker fees (open+close on both legs) over hold_days."""
    by = {}
    for r in recs:
        if r["openInterestUsd"] >= min_oi_usd and r["markPrice"] > 0:
            by.setdefault(r["symbol"], []).append(r)
    out = []
    for sym, rs in by.items():
        if len(rs) < 2: continue
        lo = min(rs, key=lambda r: r["fundingRateHourly"]); hi = max(rs, key=lambda r: r["fundingRateHourly"])
        if lo["venue"] == hi["venue"]: continue
        spread = annualize(hi["fundingRateHourly"] - lo["fundingRateHourly"])
        fees = 2 * (TAKER[lo["venue"]] + TAKER[hi["venue"]]) * 100
        net = spread - fees * 365 / hold_days
        be = fees / spread * HOURS_YEAR if spread > 0 else None
        flags = []
        if lo["fundingRateHourly"] < 0 and hi["fundingRateHourly"] > 0: flags.append("both legs earn funding")
        if abs(lo["markPrice"] / hi["markPrice"] - 1) > 0.01: flags.append("price gap >1% (check symbol match)")
        if lo.get("oiIsProxy") or hi.get("oiIsProxy"): flags.append("OI proxy (aster)")
        if spread > 200: flags.append("extreme spread")
        out.append(dict(symbol=sym, longVenue=lo["venue"], shortVenue=hi["venue"],
                        longAprPct=round(annualize(lo["fundingRateHourly"]), 3), shortAprPct=round(annualize(hi["fundingRateHourly"]), 3),
                        spreadAprPct=round(spread, 3), roundTripFeesPct=round(fees, 4), holdDays=hold_days,
                        netAprPctAfterFees=round(net, 3), breakevenHours=round(be, 1) if be else None,
                        minLegOpenInterestUsd=min(lo["openInterestUsd"], hi["openInterestUsd"]), flags=flags))
    return sorted(out, key=lambda a: a["netAprPctAfterFees"], reverse=True)
