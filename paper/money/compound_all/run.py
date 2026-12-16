"""PAPER ONLY all-venue funding-arb book (18 venues, CEX+DEX). No orders, no keys, no accounts, public endpoints only.
Same rules as compound engine: Hh=168, m=1.0 breakeven rule, net of taker fees + depth slippage ($10k ref), OI/vol/price-gap filters,
alt cap 15% of equity (non-majors), lending 5% APY on idle cash, per-book kill-switch (24h -2% / DD -5%).
Books: ALL (any category) + shadow books per category DEX-DEX / DEX-CEX / CEX-CEX, each $10k virtual."""
import os, sys, json, time, csv, datetime as dt
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(f"{HERE}/../.."); sys.path.insert(0, f"{SW}/lib")
from swanperp import rank as R, venues as V, history as HI
from concurrent.futures import ThreadPoolExecutor
ST = f"{HERE}/state"; os.makedirs(ST, exist_ok=True)
P = dict(capital=10_000.0, Hh=168, m=1.0, lev=2.0, lend_apy=0.05, cap_frac=0.15, majors={"BTC", "ETH", "SOL"},
         dl=2.0, mdd=5.0, max_gap_h=3, spike_x=3.0, hist_cand=60, liq_cand=80, measure=20, unmeasured_h=6, missing_h=3)
CATS = ["DEX-DEX", "DEX-CEX", "CEX-CEX"]; BOOKS = ["ALL"] + CATS
CFG = dict(candidates=40)

def persist(pair, H, cost_pct):
    """7d & 30d avg spread (APR %) from funding history; net = avg - cost amortized over Hh. None if history < 7d."""
    lo, hi = pair["long"], pair["short"]
    (pl, sl), (ph, sh) = H.get(lo), H.get(hi)
    out = dict(src=f"{sl}/{sh}")
    for d in (7, 30):
        a, ca = HI.avg_apr(pl, d); b, cb = HI.avg_apr(ph, d)
        if a is None or b is None: return dict(out, ok=False, hold_ok=None, why=f"history<7d ({lo['venue']} {ca}d, {hi['venue']} {cb}d)")
        out[f"avg{d}"] = round(b - a, 2); out[f"net{d}"] = round(b - a - cost_pct * 8760 / P["Hh"], 2); out[f"cov{d}"] = min(ca, cb)
    cur = pair["gross_apr"]; out["spike"] = out["avg7"] > 0 and cur > P["spike_x"] * out["avg7"]
    out["min_net"] = min(out["net7"], out["net30"])
    out["ok"] = out["net7"] > 0 and out["net30"] > 0 and cur > 0
    out["hold_ok"] = out["net7"] > 0 and out["net30"] > 0     # the exit rule: an hour's flipped spread is the spread exit's call, not this
    out["why"] = "ok" if out["ok"] else f"7d net {out['net7']:.1f}% / 30d net {out['net30']:.1f}%"
    return out

def scan(held=()):
    recs, status = R.collect(V.MARKETS_ALL, workers=18)
    own = HI.OwnStore(f"{ST}/own_hist.sqlite"); own.add([r for r in recs if r["vol_usd"] >= 100_000]); H = HI.Hist(f"{ST}/hist_cache.json", own)
    allp = R.gross_pairs(recs, CFG); qual = {c: 0 for c in CATS}
    allp += R.held_pairs(recs, held, {f'{p["symbol"]}|{p["long"]["venue"]}|{p["short"]["venue"]}' for p in allp}, P["Hh"])
    for p in allp:
        if p["pre"] > 0: qual[V.category(p["long"]["venue"], p["short"]["venue"])] += 1
    # candidates: top-N current per category (spread positive) + any held pair
    cand, seen = [], {}
    for p in allp:
        c = V.category(p["long"]["venue"], p["short"]["venue"]); k = f'{p["symbol"]}|{p["long"]["venue"]}|{p["short"]["venue"]}'
        if k in held or seen.get(c, 0) < P["hist_cand"]: cand.append(p); seen[c] = seen.get(c, 0) + 1
    # + liquid pairs (persistent spreads usually sit on deep markets, not on today's spike list)
    hv = set(HI.FETCH); liq, sl = [], {}
    for p in sorted(allp, key=lambda p: -min(max(p["long"]["oi_usd"], p["long"]["vol_usd"] / 5), max(p["short"]["oi_usd"], p["short"]["vol_usd"] / 5))):
        c = V.category(p["long"]["venue"], p["short"]["venue"])
        if p in cand or not (p["long"]["venue"] in hv and p["short"]["venue"] in hv): continue
        if sl.get(c, 0) < P["liq_cand"]: liq.append(p); sl[c] = sl.get(c, 0) + 1
    cand += liq
    legs = {(r["venue"], r["symbol"]): r for p in cand for r in (p["long"], p["short"])}
    with ThreadPoolExecutor(10) as ex: list(ex.map(H.get, legs.values()))  # warm cache
    pre = []
    for p in cand:
        x = persist(p, H, p["fee_rt_pct"]); p["persist_pre"] = x
        if x["ok"] or f'{p["symbol"]}|{p["long"]["venue"]}|{p["short"]["venue"]}' in held: pre.append(p)
    pre.sort(key=lambda p: p["persist_pre"].get("min_net", -1e9), reverse=True)
    meas, cnt = [], {}
    for p in pre:
        c = V.category(p["long"]["venue"], p["short"]["venue"]); k = f'{p["symbol"]}|{p["long"]["venue"]}|{p["short"]["venue"]}'
        if k in held or cnt.get(c, 0) < P["measure"]: meas.append(p); cnt[c] = cnt.get(c, 0) + 1
    rows = []
    for p, r in zip(meas, _rank_pairs(meas, keep_all=True)):
        if r is None: continue
        x = persist(p, H, r["cost_rt_pct"]); r.update({f"p_{k}": v for k, v in x.items()})
        r["breakeven7_h"] = round(r["cost_rt_pct"] / (x["avg7"] / 8760), 1) if x.get("avg7", 0) > 0 else None
        rows.append(r)
    H.save()
    rows.sort(key=lambda r: r.get("p_min_net", -1e9), reverse=True)
    stats = dict(hist_candidates=len(cand), pass_fee_only=len(pre), no_history=sum(1 for p in cand if "history<7d" in p["persist_pre"]["why"]))
    return recs, status, rows, qual, stats

def _rank_pairs(pairs, keep_all=False):
    legs = {(r["venue"], r["symbol"]): r for p in pairs for r in (p["long"], p["short"])}
    def g(k):
        try: return k, V.fills(legs[k], 10_000)
        except Exception: return k, None
    with ThreadPoolExecutor(12) as ex: fl = dict(ex.map(g, legs))
    out = []
    for p in pairs:
        a, b = fl.get((p["long"]["venue"], p["symbol"])), fl.get((p["short"]["venue"], p["symbol"]))
        out.append(R.finalize(p, R.rt_slippage_pct(a, p["long"]["mark"]), R.rt_slippage_pct(b, p["short"]["mark"]), CFG) if a and b else None)
    return out

def key(r): return f'{r["symbol"]}|{r["long_venue"]}|{r["short_venue"]}'

def score(r):  # persistent rule: rank by min(7d,30d) net APR; only pairs that pass both
    return r["p_min_net"] if r.get("p_ok") else -1e9

def notional(E, sym): return min(E * P["lev"] / 2, P["cap_frac"] * E * P["lev"] / 2 if sym not in P["majors"] else 1e18)

def step(b, name, rows, rates, now, hours, ev):
    if b.get("paused"): return
    E = b["C"] + b["F"]
    b["C"] += b["C"] * P["lend_apy"] * hours / 8760
    cur = b.get("pos")
    if cur:  # accrue funding (hourly-equivalent; interval mismatch approximated)
        lo, hi = rates.get((cur["long_venue"], cur["symbol"])), rates.get((cur["short_venue"], cur["symbol"]))
        cur["missing"] = cur.get("missing", 0) + 1 if lo is None or hi is None else 0   # a venue's feed down: hold, no accrual
        if cur["missing"] and cur["missing"] <= P["missing_h"]: pass
        elif cur["missing"]:
            ev.append([now, name, "exit_missing", cur["key"], f"{cur['missing']}h"]); b["F"] -= cur["cost"] / 2 * cur["N"]; b["C"] += b["F"]; b["F"] = 0; b["pos"] = None; cur = None
        else:
            g = (hi - lo) * cur["N"] * hours; b["F"] += g; b["n_settle"] += 1; cur["spread_h"] = hi - lo
    cand = [r for r in rows if (name == "ALL" or r["category"] == name) and r.get("p_ok")]
    best = max(cand, key=score) if cand else None
    if cur is not None:  # persistent-rule exit: held pair must still pass 7d & 30d net>0
        hr = next((r for r in rows if key(r) == cur["key"]), None)
        ok = hr.get("p_hold_ok", hr.get("p_ok")) if hr else None
        cur["unmeasured"] = cur.get("unmeasured", 0) + 1 if ok is None else 0   # book or history unreadable: keep holding (funding
        if ok is False or cur["unmeasured"] > P["unmeasured_h"]:              # still accrues above) until it has been for hours
            why = hr.get("p_why", "?") if ok is False else f"not measurable {cur['unmeasured']}h (book/history)"
            b["F"] -= cur["cost"] / 2 * cur["N"]; b["C"] += b["F"]; b["F"] = 0; b["pos"] = None; b["n_exit"] += 1
            ev.append([now, name, "exit_rule", cur["key"], why]); cur = None
    if cur is None:
        if best and score(best) > 0:  # min(7d,30d) net > 0
            N = notional(E, best["symbol"]); cap = N * 2 / P["lev"]; c = best["cost_rt_pct"] / 100
            b["C"] -= cap; b["F"] = cap - c / 2 * N
            b["pos"] = dict(key=key(best), symbol=best["symbol"], long_venue=best["long_venue"], short_venue=best["short_venue"], N=N, cost=c,
                            category=best["category"], opened=now, intervals=[best["long_interval_h"], best["short_interval_h"]], min_net=best["p_min_net"], net7=best["p_net7"], net30=best["p_net30"])
            b["n_enter"] += 1; ev.append([now, name, "enter", key(best), round(-c / 2 * N, 4)])
    else:
        if cur.get("spread_h", 0) * P["Hh"] * cur["N"] < -cur["cost"] / 2 * cur["N"]:
            b["F"] -= cur["cost"] / 2 * cur["N"]; b["C"] += b["F"]; b["F"] = 0; b["pos"] = None; b["n_exit"] += 1; ev.append([now, name, "exit", cur["key"], 0])
        elif best and key(best) != cur["key"] and (best["p_min_net"] - cur.get("min_net", 0)) / 100 / 8760 * P["Hh"] > P["m"] * (cur["cost"] / 2 + best["cost_rt_pct"] / 200):
            c = (cur["cost"] + best["cost_rt_pct"] / 100) / 2 * cur["N"]; b["F"] -= c; b["n_rot"] += 1
            N = notional(b["C"] + b["F"], best["symbol"]); b["C"] += b["F"] - N * 2 / P["lev"]; b["F"] = N * 2 / P["lev"]
            b["pos"] = dict(key=key(best), symbol=best["symbol"], long_venue=best["long_venue"], short_venue=best["short_venue"], N=N, cost=best["cost_rt_pct"] / 100,
                            category=best["category"], opened=now, intervals=[best["long_interval_h"], best["short_interval_h"]], min_net=best["p_min_net"], net7=best["p_net7"], net30=best["p_net30"])
            ev.append([now, name, "rotate", key(best), round(-c, 4)])
    E = b["C"] + b["F"]; b["hist"] = (b.get("hist", []) + [[now, E]])[-24 * 40:]
    day = [e for t, e in b["hist"] if t >= now - 86400]; peak = max(e for _, e in b["hist"])
    if (E / max(day) - 1) * 100 <= -P["dl"] or (E / peak - 1) * 100 <= -P["mdd"]:
        b["paused"] = f"kill-switch {dt.datetime.fromtimestamp(now, dt.timezone.utc):%F %H:%M}Z E={E:.2f}"; ev.append([now, name, "KILL", "", 0])

def main():
    if os.path.exists(f"{SW}/state/PAUSED"): print("global PAUSED, skip"); return
    now = int(time.time()); bp0 = f"{ST}/books.json"
    held = {(b.get("pos") or {}).get("key") for n, b in (json.load(open(bp0)).items() if os.path.exists(bp0) else []) if isinstance(b, dict) and b.get("pos")}
    recs, status, rows, qual, stats = scan(held)
    rates = {(r["venue"], r["symbol"]): r["hourly"] for r in recs}
    bp = f"{ST}/books.json"
    books = json.load(open(bp)) if os.path.exists(bp) else {n: dict(C=P["capital"], F=0.0, pos=None, n_settle=0, n_enter=0, n_exit=0, n_rot=0) for n in BOOKS}
    last = books.get("_last", now - 3600); hours = min(max((now - last) / 3600, 0), P["max_gap_h"]); ev = []
    for n in BOOKS: step(books[n], n, rows, rates, now, hours if "_last" in books else 0, ev)
    books["_last"] = now; json.dump(books, open(bp, "w"), indent=1)
    snap = dict(taken_at=now, rule="persistent: 7d&30d net>0, rank min(7d,30d) net", status=status, qualifying_pairs_pre_slippage=qual, stats=stats, rows=rows[:200])
    json.dump(snap, open(f"{ST}/opps_latest.json", "w"), indent=1)
    new = not os.path.exists(f"{ST}/equity_log.csv")
    with open(f"{ST}/equity_log.csv", "a") as f:
        w = csv.writer(f)
        if new: w.writerow(["time", "book", "equity", "pos", "settles", "enters", "exits", "rotations", "paused"])
        for n in BOOKS:
            b = books[n]; w.writerow([dt.datetime.fromtimestamp(now, dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), n, round(b["C"] + b["F"], 4), (b["pos"] or {}).get("key", "-"), b["n_settle"], b["n_enter"], b["n_exit"], b["n_rot"], b.get("paused", "")])
    if ev:
        with open(f"{ST}/events.csv", "a") as f: csv.writer(f).writerows(ev)
    ok = sum(s["ok"] for s in status)
    print(f"{dt.datetime.fromtimestamp(now, dt.timezone(dt.timedelta(hours=9))):%m-%d %H:%M} KST | venues ok {ok}/{len(status)} | rows {len(rows)} | " +
          " | ".join(f'{n} ${books[n]["C"] + books[n]["F"]:,.2f} {(books[n]["pos"] or {}).get("key", "-")}' for n in BOOKS))
    print("NOTE: paper only. No orders, deposits or sign-ups are ever made.")

if __name__ == "__main__":
    main()
