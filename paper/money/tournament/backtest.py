"""ESTIMATE backtest of S1-S4 over cached 30d funding history (venues with public history only).
Pair universe = today's measured pairs (selection bias: picked using today's data). Costs = today's measured fee+slippage.
'cur' proxy = trailing 8h realized spread (true predicted rate not archived). Hourly buckets of settlement payments."""
import os, sys, json, time, numpy as np
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, f"{HERE}/../../lib"); sys.path.insert(0, HERE)
import core as C
from swanperp import history as HI
cache = json.load(open(f"{HERE}/state/hist_cache.json")); rows = json.load(open(f"{HERE}/state/rows_latest.json"))
now_h = int(time.time() // 3600); T0 = now_h - 30 * 24; NH = now_h - T0
def series(v, s):
    e = cache.get(f"{v}|{s}")
    if not e or not e["pts"]: return None
    a = np.zeros(NH); m = min(p[0] for p in e["pts"]) // 3600_000
    if m > T0 + 24: return None  # need ~30d
    for t, r in e["pts"]:
        h = int(t // 3600_000) - T0
        if 0 <= h < NH: a[h] += r
    return a
U = []
for r in rows:
    lo, hi = series(r["long_venue"], r["symbol"]), series(r["short_venue"], r["symbol"])
    if lo is not None and hi is not None: U.append((r, hi - lo, lo, hi))
print("universe pairs with 30d history:", len(U), {c: sum(1 for u in U if u[0]["category"] == c) for c in ("DEX-DEX", "DEX-CEX", "CEX-CEX")})
def mean(a, t, w): s = a[max(0, t - w):t]; return s.sum() / len(s) * C.HY * 100 if len(s) else None
class NJ:
    def __init__(self): self.n = 0
    def add(self, **e): self.n += 1
res = {}
for st in C.STRATS:
    b = C.new_book(); J = NJ(); start = 168
    for t in range(start, NH):
        rr, rates = {}, {}
        for r, sp, lo, hi in U:
            k = r["key"]; rates[(r["long_venue"], r["symbol"])] = lo[t]; rates[(r["short_venue"], r["symbol"])] = hi[t]
            rr[k] = dict(r, cur=mean(sp, t, 8), avg24=mean(sp, t, 24), avg7=mean(sp, t, 168), avg30=mean(sp, t, 720))
            if rr[k]["cur"] <= 0: del rr[k]  # gross_pairs only lists pairs whose spread is positive in that direction
        C.step(b, st, rr, rates, (T0 + t) * 3600, 1 if t > start else 0, J)
    m = C.metrics(b, (T0 + start) * 3600, (T0 + NH) * 3600); m.pop("open"); res[st] = m
lb = sorted(res.items(), key=lambda x: -x[1]["equity"])
json.dump(dict(label="ESTIMATE: 23d sim on cached history, selection-biased universe, today's costs", universe=len(U), results=dict(lb)), open(f"{HERE}/state/backtest_estimate.json", "w"), indent=1)
for s, m in lb: print(s, m)
