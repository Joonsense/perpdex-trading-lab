"""Multi-strategy PAPER funding tournament: pure scoring + book logic (testable). PAPER ONLY, no orders/keys.
Accrual: hourly-equivalent (rate_per_interval / interval_h each hour). Real venues pay at settlement times; this
approximation shifts timing within an interval but not the total. Documented in REPORT."""
from __future__ import annotations
import json, hashlib, time, sys, os
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "lib"))
from swanperp import points as PT
HY = 8760
MAJORS = {"BTC", "ETH", "SOL"}
STRATS = {
    "S1_all":  dict(sig="cur",   H=48,  cats=None,        desc="current net APR, all venues"),
    "S1_dex":  dict(sig="cur",   H=48,  cats={"DEX-DEX"}, desc="current net APR, DEX-DEX only"),
    "S2_24h":  dict(sig="avg24", H=72,  cats=None,        desc="24h avg net APR"),
    "S3_pers": dict(sig="pers",  H=168, cats=None,        desc="min(7d,30d) net APR, both >0"),
    "S4_blend":dict(sig="blend", H=96,  cats=None,        desc="0.2*cur+0.3*24h+0.5*7d net APR"),
}
P = dict(capital=10_000.0, lev=2.0, K=4, cap_frac=0.15, hurdle=1.5, min_hold_h=8, lend_apy=0.05, dl=2.0, mdd=5.0, unmeasured_h=6, missing_h=3)

def score(row, st):
    """Net APR % for strategy st, or None if signal unavailable. row has cur/avg24/avg7/avg30 (gross spread APR %) + cost_rt_pct."""
    c = STRATS[st]; amort = row["cost_rt_pct"] * HY / c["H"]
    if c["cats"] and row["category"] not in c["cats"]: return None
    g = lambda k: row.get(k)
    if c["sig"] == "cur": return row["cur"] - amort
    if c["sig"] == "avg24": return None if g("avg24") is None else g("avg24") - amort
    if c["sig"] == "pers":
        if g("avg7") is None or g("avg30") is None: return None
        n7, n30 = g("avg7") - amort, g("avg30") - amort
        return min(n7, n30) if n7 > 0 and n30 > 0 else min(n7, n30)
    if c["sig"] == "blend":
        if g("avg24") is None or g("avg7") is None: return None
        return 0.2 * row["cur"] + 0.3 * g("avg24") + 0.5 * g("avg7") - amort

def new_book():
    return dict(cash=P["capital"], pos=[], closed=[], fund=0.0, costs=0.0, n_switch=0, n_enter=0, n_exit=0, hist=[], paused=None)

def equity(b): return b["cash"] + sum(p["margin"] + p["fund"] - p["cost_paid"] for p in b["pos"])

def notional(E, sym, K):
    n = E * P["lev"] / 2 / K
    return min(n, P["cap_frac"] * E * P["lev"] / 2) if sym not in MAJORS else n

class Journal:
    """Append-only, hash-chained jsonl."""
    def __init__(self, path): self.p = path; self.prev = self._last()
    def _last(self):
        try: return json.loads(open(self.p).read().strip().splitlines()[-1])["h"]
        except Exception: return "0" * 16
    def add(self, **e):
        e["prev"] = self.prev; e["h"] = hashlib.sha256(json.dumps(e, sort_keys=True).encode()).hexdigest()[:16]; self.prev = e["h"]
        open(self.p, "a").write(json.dumps(e) + "\n")

def _open(b, st, row, now, J, why):
    E = equity(b); N = notional(E, row["symbol"], P["K"]); m = N * 2 / P["lev"]
    if b["cash"] < m: return False
    c = row["cost_rt_pct"] / 100 * N / 2
    b["cash"] -= m; b["costs"] += c; b["n_enter"] += 1
    for v in (row["long_venue"], row["short_venue"]): PT.add(b.setdefault("points", {}), v, vol=N)
    b["pos"].append(dict(key=row["key"], symbol=row["symbol"], lv=row["long_venue"], sv=row["short_venue"], cat=row["category"], N=N, margin=m,
                         cost_rt=row["cost_rt_pct"] / 100, cost_paid=c, fund=0.0, opened=now, score=score(row, st)))
    J.add(t=now, book=st, ev="enter", key=row["key"], N=round(N, 2), score=round(score(row, st), 2), why=why, points_bonus=dict(live_venues=[v for v in (row["long_venue"], row["short_venue"]) if PT.live(v)], volume_usd=N)); return True

def _close(b, st, p, now, J, why, ev="exit"):
    c = p["cost_rt"] * p["N"] / 2; p["cost_paid"] += c; b["costs"] += c
    for v in (p["lv"], p["sv"]): PT.add(b.setdefault("points", {}), v, vol=p["N"])
    pnl = p["fund"] - p["cost_paid"]; b["cash"] += p["margin"] + pnl; b["pos"].remove(p); b["n_exit"] += 1
    b["closed"].append(dict(key=p["key"], pnl=round(pnl, 4), fund=round(p["fund"], 4), cost=round(p["cost_paid"], 4), hours=round((now - p["opened"]) / 3600, 1)))
    J.add(t=now, book=st, ev=ev, key=p["key"], pnl=round(pnl, 4), why=why, points_bonus=dict(live_venues=[v for v in (p["lv"], p["sv"]) if PT.live(v)], volume_usd=p["N"], oi_usd_h=round(p["N"] * (now - p["opened"]) / 3600, 1)))

def step(b, st, rows, rates, now, hours, J):
    """rows: dict key->row (measured). rates: (venue,symbol)->hourly. One hourly cycle for book b of strategy st."""
    if b.get("paused"): return
    b["cash"] += b["cash"] * P["lend_apy"] * hours / HY
    for p in list(b["pos"]):  # accrue funding, hourly-equivalent
        lo, hi = rates.get((p["lv"], p["symbol"])), rates.get((p["sv"], p["symbol"]))
        p["missing"] = p.get("missing", 0) + 1 if lo is None or hi is None else 0   # a venue's feed down for an hour: hold, no accrual
        if p["missing"] > P["missing_h"]:
            _close(b, st, p, now, J, f"market missing from feed {p['missing']}h"); continue
        if p["missing"]: continue
        g = (hi - lo) * p["N"] * hours; p["fund"] += g; b["fund"] += g
        for v in (p["lv"], p["sv"]): PT.add(b.setdefault("points", {}), v, oih=p["N"] * hours)
    sc = {k: score(r, st) for k, r in rows.items()}
    held = {p["key"] for p in b["pos"]}
    for p in list(b["pos"]):  # decay exit; a held pair without a score (book or history unreadable) is held, funding accrues above
        s = sc.get(p["key"]); age = (now - p["opened"]) / 3600
        p["unmeasured"] = p.get("unmeasured", 0) + 1 if s is None else 0
        if s is not None: p["last_score"] = s
        if age >= P["min_hold_h"] and (s is not None and s <= 0 or p["unmeasured"] > P["unmeasured_h"]):
            _close(b, st, p, now, J, f"decayed: score {round(s, 1)} after {age:.0f}h" if s is not None else f"not measurable {p['unmeasured']}h after {age:.0f}h"); held.discard(p["key"])
    pts = lambda k: PT.live(rows[k]["long_venue"]) + PT.live(rows[k]["short_venue"])
    cands = sorted([(s, k) for k, s in sc.items() if s is not None and s > 0 and k not in held], reverse=True)
    cands = sorted(cands, key=lambda x: (-round(x[0] / max(cands[0][0], 1e-9), 1), -pts(x[1]), -x[0])) if cands else cands  # tie-break: ~10% buckets, then live points
    syms = {p["symbol"] for p in b["pos"]}
    for s, k in cands:  # fill empty slots (one pair per symbol)
        if len(b["pos"]) >= P["K"]: break
        if rows[k]["symbol"] in syms: continue
        if _open(b, st, rows[k], now, J, f"slot fill, score {s:.1f}%"): syms.add(rows[k]["symbol"]); held.add(k)
    # switch weakest held -> best outsider if gain over horizon > hurdle * switch cost
    H = STRATS[st]["H"]
    for s, k in cands:
        if k in held or rows[k]["symbol"] in syms or len(b["pos"]) < P["K"]: continue
        el = [p for p in b["pos"] if (now - p["opened"]) / 3600 >= P["min_hold_h"]]
        if not el: break
        last = lambda p: sc.get(p["key"]) if sc.get(p["key"]) is not None else p.get("last_score", p.get("score") or 0)
        w = min(el, key=last); sw = last(w)
        gain = (s - sw) / 100 / HY * H * w["N"]; cost = (w["cost_rt"] / 2 + rows[k]["cost_rt_pct"] / 100) * w["N"]
        if gain > P["hurdle"] * cost:
            _close(b, st, w, now, J, f"switch out: {sw:.1f}% -> {k} {s:.1f}% (gain ${gain:.2f} > {P['hurdle']}x cost ${cost:.2f})", ev="switch_out")
            syms.discard(w["symbol"]); b["n_switch"] += 1
            if _open(b, st, rows[k], now, J, f"switch in, score {s:.1f}%"): syms.add(rows[k]["symbol"]); held.add(k)
        else: break
    E = equity(b); b["hist"] = (b["hist"] + [[now, round(E, 4)]])[-24 * 60:]
    day = [e for t, e in b["hist"] if t >= now - 86400]; peak = max(e for _, e in b["hist"])
    if (E / max(day) - 1) * 100 <= -P["dl"] or (E / peak - 1) * 100 <= -P["mdd"]:
        b["paused"] = f"kill-switch E={E:.2f}"; J.add(t=now, book=st, ev="KILL", key="", why=b["paused"])

def metrics(b, start_ts, now):
    E = equity(b); eq = [e for _, e in b["hist"]] or [E]; dd = min(e / max(eq[: i + 1]) - 1 for i, e in enumerate(eq))
    cl = b["closed"]; yrs = max((now - start_ts) / 3600, 1) / HY
    return dict(equity=round(E, 2), ret_pct=round((E / P["capital"] - 1) * 100, 3), net_apr_since_start=round((E / P["capital"] - 1) / yrs * 100, 1),
                funding=round(b["fund"], 2), costs=round(b["costs"], 2), switches=b["n_switch"], enters=b["n_enter"], exits=b["n_exit"],
                net_per_switch=round(sum(c["pnl"] for c in cl) / max(b["n_switch"], 1), 2) if b["n_switch"] else None,
                maxdd_pct=round(dd * 100, 3), win_rate=round(sum(c["pnl"] > 0 for c in cl) / len(cl), 2) if cl else None, closed=len(cl),
                open=[p["key"] for p in b["pos"]], paused=b.get("paused"), points_activity_bonus_only=b.get("points", {}))
