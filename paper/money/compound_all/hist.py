"""ESTIMATE: 30d average funding spread for top snapshot pairs, where both venues expose public funding history. PAPER/DATA ONLY."""
import os, sys, json, time, requests
HERE = os.path.dirname(os.path.abspath(__file__))
S = requests.Session(); S.headers["User-Agent"] = "swan-paper/0.1"; NOW = int(time.time() * 1000); T0 = NOW - 30 * 86400 * 1000
def g(u, **p): r = S.get(u, params=p, timeout=20); r.raise_for_status(); return r.json()
def avg_apr(pts):  # pts = [(ms, rate_per_interval, interval_h)]
    pts = [p for p in pts if p[0] >= T0]
    if not pts: return None, 0
    hours = 30 * 24; tot = sum(r for _, r, _ in pts)
    return tot / hours * 8760 * 100, len(pts)   # realized sum over window / window hours
def hl(sym):
    out, st = [], T0
    while st < NOW:
        d = requests.post("https://api.hyperliquid.xyz/info", json={"type": "fundingHistory", "coin": sym, "startTime": st}, timeout=20).json()
        if not d: break
        out += [(x["time"], float(x["fundingRate"]), 1) for x in d]; st = d[-1]["time"] + 1
        if len(d) < 500: break
    return out
def binance(sym): return [(x["fundingTime"], float(x["fundingRate"]), 0) for x in g("https://fapi.binance.com/fapi/v1/fundingRate", symbol=sym + "USDT", startTime=T0, limit=1000)]
def bybit(sym):
    out, end = [], NOW
    for _ in range(6):
        d = g("https://api.bybit.com/v5/market/funding/history", category="linear", symbol=sym + "USDT", endTime=end, limit=200)["result"]["list"]
        if not d: break
        out += [(int(x["fundingRateTimestamp"]), float(x["fundingRate"]), 0) for x in d]; end = int(d[-1]["fundingRateTimestamp"]) - 1
        if end < T0: break
    return out
def okx(sym):
    out, after = [], ""
    for _ in range(8):
        p = dict(instId=f"{sym}-USDT-SWAP", limit=100); 
        if after: p["after"] = after
        d = g("https://www.okx.com/api/v5/public/funding-rate-history", **p)["data"]
        if not d: break
        out += [(int(x["fundingTime"]), float(x["realizedRate"] or x["fundingRate"]), 0) for x in d]; after = d[-1]["fundingTime"]
        if int(after) < T0: break
    return out
def bitget(sym):
    out = []
    for pg in range(1, 5):
        d = g("https://api.bitget.com/api/v2/mix/market/history-fund-rate", symbol=sym + "USDT", productType="USDT-FUTURES", pageSize=100, pageNo=pg)["data"]
        if not d: break
        out += [(int(x["fundingTime"]), float(x["fundingRate"]), 0) for x in d]
        if int(d[-1]["fundingTime"]) < T0: break
    return out
def gate(sym): return [(int(x["t"]) * 1000, float(x["r"]), 0) for x in g("https://api.gateio.ws/api/v4/futures/usdt/funding_rate", contract=sym + "_USDT", limit=1000)]
H = dict(hyperliquid=hl, binance=binance, bybit=bybit, okx=okx, bitget=bitget, gate=gate)
snap = json.load(open(f"{HERE}/state/opps_latest.json")); res = []
for cat in ["DEX-DEX", "DEX-CEX", "CEX-CEX"]:
    n = 0
    for r in [x for x in snap["rows"] if x["category"] == cat]:
        if r["long_venue"] in H and r["short_venue"] in H and n < 3:
            try:
                (la, ln), (sa, sn) = avg_apr(H[r["long_venue"]](r["symbol"])), avg_apr(H[r["short_venue"]](r["symbol"]))
            except Exception as e:
                print("ERR", r["symbol"], e); continue
            if la is None or sa is None: continue
            n += 1; spread = sa - la
            res.append(dict(category=cat, symbol=r["symbol"], long=r["long_venue"], short=r["short_venue"], now_gross_apr=r["gross_apr"], avg30_long_apr=round(la, 2), avg30_short_apr=round(sa, 2),
                            avg30_spread_apr=round(spread, 2), avg30_net_apr_est=round(spread - r["cost_rt_pct"] * 8760 / 168, 2), n_points=(ln, sn)))
json.dump(res, open(f"{HERE}/state/hist30_latest.json", "w"), indent=1)
for x in res: print(x)
