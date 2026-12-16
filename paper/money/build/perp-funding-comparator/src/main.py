"""Apify Actor entrypoint (also runs locally: python src/main.py --json)."""
import asyncio, json, os, sys
sys.path.insert(0, os.path.dirname(__file__))
from perpdata import collect_markets, find_arbitrage

async def run(inp, push, charge):
    recs, status = await collect_markets(inp.get("venues") or None)
    sym = {s.upper() for s in inp.get("symbols") or []}
    if sym: recs = [r for r in recs if r["symbol"] in sym]
    arbs = find_arbitrage(recs, inp.get("minOpenInterestUsd", 1_000_000), inp.get("holdDays", 7))
    arbs = [a for a in arbs if a["netAprPctAfterFees"] >= inp.get("minNetAprPct", 0)][: inp.get("maxArbitrage", 100)]
    if inp.get("includeMarkets", True):
        await push([dict(r, type="market") for r in recs]); await charge("market-record", len(recs))
    await push([dict(a, type="arbitrage") for a in arbs]); await charge("arbitrage-record", len(arbs))
    return recs, arbs, status

async def apify_main():
    from apify import Actor
    async with Actor:
        await Actor.charge("apify-actor-start")  # also auto-charged by platform for PPE actors
        inp = await Actor.get_input() or {}
        async def charge(ev, n):
            if n: await Actor.charge(ev, count=n)
        _, _, status = await run(inp, Actor.push_data, charge)
        await Actor.set_value("STATUS", status)

if __name__ == "__main__":
    if os.environ.get("APIFY_IS_AT_HOME") or os.environ.get("ACTOR_RUN_ID"):
        asyncio.run(apify_main())
    else:
        out = []
        async def push(x): out.extend(x)
        async def charge(*a): pass
        recs, arbs, st = asyncio.run(run({}, push, charge))
        print(json.dumps(dict(status=st, markets=len(recs), top=arbs[:10]), indent=1) if "--json" in sys.argv else
              "\n".join([str(s) for s in st] + [f"{a['symbol']:8} L:{a['longVenue']:11} S:{a['shortVenue']:11} net7d {a['netAprPctAfterFees']:7.2f}%  {'; '.join(a['flags'])}" for a in arbs[:15]]))
