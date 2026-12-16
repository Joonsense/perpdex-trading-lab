"""Hourly PAPER tournament cycle: 5 strategies x $10k virtual books, 18 venues, public data only. No orders/keys/accounts."""
import os, sys, json, time
from concurrent.futures import ThreadPoolExecutor
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(f"{HERE}/../.."); sys.path.insert(0, f"{SW}/lib"); sys.path.insert(0, HERE)
from swanperp import rank as R, venues as V, history as HI
import core as C
ST = f"{HERE}/state"; os.makedirs(ST, exist_ok=True)
CFG = dict(candidates=40)

def key(p): return f'{p["symbol"]}|{p["long"]["venue"]}|{p["short"]["venue"]}'

def signals(p, H):
    (pl, _), (ph, _) = H.get(p["long"]), H.get(p["short"]); out = {}
    for d, nm, mn in ((1, "avg24", 1), (7, "avg7", 7), (30, "avg30", 7)):
        a, _ = HI.avg_apr(pl, d, min_days=mn); b, _ = HI.avg_apr(ph, d, min_days=mn)
        out[nm] = None if a is None or b is None else round(b - a, 2)
    return out

def build_rows(held):
    recs, status = R.collect(V.MARKETS_ALL, workers=18)
    own = HI.OwnStore(f"{SW}/money/compound_all/state/own_hist.sqlite"); own.add([r for r in recs if r["vol_usd"] >= 100_000])
    H = HI.Hist(f"{ST}/hist_cache.json", own)
    allp = R.gross_pairs(recs, CFG); allp += R.held_pairs(recs, held, {key(p) for p in allp}); hv = set(HI.FETCH); pool, n, nl = {}, {}, {}
    for p in allp:
        c = V.category(p["long"]["venue"], p["short"]["venue"]); k = key(p)
        if k in held or n.get(c, 0) < 60: pool[k] = p; n[c] = n.get(c, 0) + 1
    for p in sorted(allp, key=lambda p: -min(max(p["long"]["oi_usd"], p["long"]["vol_usd"] / 5), max(p["short"]["oi_usd"], p["short"]["vol_usd"] / 5))):
        c = V.category(p["long"]["venue"], p["short"]["venue"])
        if key(p) not in pool and p["long"]["venue"] in hv and p["short"]["venue"] in hv and nl.get(c, 0) < 80: pool[key(p)] = p; nl[c] = nl.get(c, 0) + 1
    legs = {(r["venue"], r["symbol"]): r for p in pool.values() for r in (p["long"], p["short"])}
    with ThreadPoolExecutor(10) as ex: list(ex.map(H.get, legs.values()))
    pre = {}
    for k, p in pool.items():
        pre[k] = dict(key=k, symbol=p["symbol"], long_venue=p["long"]["venue"], short_venue=p["short"]["venue"], category=V.category(p["long"]["venue"], p["short"]["venue"]),
                      cur=round(p["gross_apr"], 2), cost_rt_pct=p["fee_rt_pct"], **signals(p, H))
    meas = set(held)
    for st in C.STRATS:  # measure books for each strategy's top 25 (fee-only score)
        ss = sorted(((C.score(r, st), k) for k, r in pre.items() if C.score(r, st) is not None), reverse=True)[:25]; meas |= {k for _, k in ss}
    meas &= set(pool)
    ml = {(pool[k]["long"]["venue"], pool[k]["symbol"]): pool[k]["long"] for k in meas} | {(pool[k]["short"]["venue"], pool[k]["symbol"]): pool[k]["short"] for k in meas}
    def g(x):
        try: return x, V.fills(ml[x], 10_000)
        except Exception: return x, None
    with ThreadPoolExecutor(12) as ex: fl = dict(ex.map(g, ml))
    rows = {}
    for k in meas:
        p = pool[k]; a, b = fl.get((p["long"]["venue"], p["symbol"])), fl.get((p["short"]["venue"], p["symbol"]))
        if not (a and b): continue
        f = R.finalize(p, R.rt_slippage_pct(a, p["long"]["mark"]), R.rt_slippage_pct(b, p["short"]["mark"]), CFG)
        rows[k] = dict(pre[k], cost_rt_pct=f["cost_rt_pct"], fees_rt_pct=f["fees_rt_pct"], intervals=[f["long_interval_h"], f["short_interval_h"]], flags=f["flags"])
    H.save()
    return recs, status, rows

def main():
    if os.path.exists(f"{SW}/state/PAUSED"): print("global PAUSED, skip"); return
    now = int(time.time()); bp = f"{ST}/books.json"
    books = json.load(open(bp)) if os.path.exists(bp) else dict(_start=now, _last=None, **{s: C.new_book() for s in C.STRATS})
    held = {p["key"] for s in C.STRATS for p in books[s]["pos"]}
    recs, status, rows = build_rows(held)
    rates = {(r["venue"], r["symbol"]): r["hourly"] for r in recs}
    hours = 0 if books["_last"] is None else min(max((now - books["_last"]) / 3600, 0), 3)
    J = C.Journal(f"{ST}/journal.jsonl")
    for s in C.STRATS: C.step(books[s], s, rows, rates, now, hours, J)
    books["_last"] = now; json.dump(books, open(bp, "w"))
    lb = sorted(({"strategy": s, "desc": C.STRATS[s]["desc"], **C.metrics(books[s], books["_start"], now)} for s in C.STRATS), key=lambda x: -x["equity"])
    _old = json.load(open(f"{ST}/leaderboard.json")) if os.path.exists(f"{ST}/leaderboard.json") else {}
    json.dump(dict(micro100=_old.get("micro100"), micro100_parked=_old.get("micro100_parked"), updated=now, started=books["_start"], note="PAPER ONLY, virtual $10k per strategy", venues_ok=sum(x["ok"] for x in status), venues=len(status),
                   measured_pairs=len(rows), leaderboard=lb), open(f"{ST}/leaderboard.json", "w"), indent=1)
    json.dump(sorted(rows.values(), key=lambda r: -r["cur"]), open(f"{ST}/rows_latest.json", "w"))
    import datetime as dt
    print(f"{dt.datetime.fromtimestamp(now, dt.timezone(dt.timedelta(hours=9))):%m-%d %H:%M} KST | venues {sum(x['ok'] for x in status)}/{len(status)} | measured {len(rows)} | " +
          " | ".join(f'{x["strategy"]} ${x["equity"]:,.2f} pos{len(x["open"])}' for x in lb))
    print("NOTE: paper only. No orders, deposits or sign-ups are ever made.")

if __name__ == "__main__":
    main()
