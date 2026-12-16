"""Fetch real historical hourly funding for 6 coins from Lighter, dYdX v4, Aster (HL already in ../backtest/data/clean).
Output: data/{venue}_{coin}.pkl  Series of per-hour funding rate (fraction; positive = longs pay shorts)."""
import time, requests, pandas as pd, sys
COINS = ["BTC", "ETH", "SOL", "XRP", "DOGE", "SUI"]
START = int(pd.Timestamp("2025-09-25", tz="UTC").timestamp()); END = int(time.time())
LIGHTER_ID = {"ETH": 0, "BTC": 1, "SOL": 2, "DOGE": 3, "XRP": 7, "SUI": 16}
S = requests.Session(); S.headers["User-Agent"] = "compound-sim/1.0"

def lighter(coin):
    B = "https://mainnet.zklighter.elliot.ai/api/v1/fundings"; rows = {}; t = START
    while t < END:
        e = min(t + 30 * 86400, END)
        d = S.get(B, params=dict(market_id=LIGHTER_ID[coin], resolution="1h", start_timestamp=t, end_timestamp=e, count_back=1000), timeout=30).json()
        for x in d.get("fundings", []):
            r = float(x["rate"]) / 100.0   # API rate is in percent per hour
            rows[x["timestamp"]] = r if x["direction"] == "long" else -r
        t = e; time.sleep(0.2)
    s = pd.Series(rows).sort_index(); s.index = pd.to_datetime(s.index, unit="s", utc=True); return s

def dydx(coin):
    B = f"https://indexer.dydx.trade/v4/historicalFunding/{coin}-USD"; rows = {}; before = None
    while True:
        p = dict(limit=100) if before is None else dict(limit=100, effectiveBeforeOrAt=before)
        d = S.get(B, params=p, timeout=30).json().get("historicalFunding", [])
        if not d: break
        for x in d: rows[pd.Timestamp(x["effectiveAt"]).floor("h")] = float(x["rate"])
        last = pd.Timestamp(d[-1]["effectiveAt"])
        if last.timestamp() < START or len(d) < 100: break
        before = (last - pd.Timedelta(milliseconds=1)).isoformat().replace("+00:00", "Z"); time.sleep(0.05)
    return pd.Series(rows).sort_index()

def aster(coin):
    B = "https://fapi.asterdex.com/fapi/v1/fundingRate"; rows = {}; t = START * 1000
    while True:
        d = S.get(B, params=dict(symbol=coin + "USDT", startTime=t, limit=1000), timeout=30).json()
        if not isinstance(d, list) or not d: break
        for x in d: rows[pd.Timestamp(x["fundingTime"], unit="ms", tz="UTC").floor("h")] = float(x["fundingRate"])
        t = d[-1]["fundingTime"] + 1
        if len(d) < 1000: break
        time.sleep(0.2)
    return pd.Series(rows).sort_index()   # NOTE: settlement interval may be 8h/4h/1h; kept as settlement events

if __name__ == "__main__":
    for v, fn in dict(lighter=lighter, dydx=dydx, aster=aster).items():
        for c in COINS:
            try:
                s = fn(c); s.to_pickle(f"data/{v}_{c}.pkl")
                print(v, c, len(s), s.index.min(), s.index.max(), f"mean/h {s.mean():.2e}", flush=True)
            except Exception as ex:
                print(v, c, "FAIL", ex, flush=True)
