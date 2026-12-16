"""Hourly unified tracker + micro100 PAPER book ($100). No orders, no keys, no accounts. Public data only.
Rule #1: enter only if expected net profit over expected hold > ALL modeled costs (fees, slippage, gas, deposit+withdraw, settlement timing via min hold)."""
import os, sys, json, time, sqlite3, datetime as dt
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(f"{HERE}/../.."); sys.path.insert(0, HERE); sys.path.insert(0, f"{SW}/money/tournament")
import sources as S, parked as PK
from swanperp import points as PT
from core import Journal
from swanperp import rank as R, venues as V, history as HI
ST = f"{HERE}/state"; os.makedirs(ST, exist_ok=True)
P = dict(capital=100.0, k=0.7, dl=2.0, mdd=5.0, hurdle=1.2, min_hold_h=8, max_hold_h=24 * 7)

def deploy_size(E):  # owner sizing: absolute size grows after profit, fraction of equity falls (power 0.7)
    g = E / P["capital"]; return min(E, P["capital"] * (g ** P["k"] if g >= 1 else g))

def gap_track(gaps, now):
    db = sqlite3.connect(f"{ST}/gaps.sqlite"); db.execute("create table if not exists g(hr int, key text, gap real, primary key(hr,key))")
    hr = now // 3600; db.executemany("insert or replace into g values(?,?,?)", [(hr, x["key"], x["exec_gap_pct"]) for x in gaps]); db.commit()
    for x in gaps:
        hs = [h for (h,) in db.execute("select hr from g where key=? and hr>=? order by hr", (x["key"], hr - 72))]
        run = 0
        for h in range(hr, hr - 73, -1):
            if h in hs: run += 1
            else: break
        x["persist_h"] = run   # consecutive hourly snapshots the gap was seen
    return gaps

def opp_value(x):  # expected net $ per day per $ deployed
    return x["exp_net_usd"] / max(x["hold_h"] / 24, 1) / x["capital"]

def main():
    if os.path.exists(f"{SW}/state/PAUSED"): print("global PAUSED"); return
    now = int(time.time()); recs, status = R.collect(V.MARKETS_ALL, workers=18)
    H = HI.Hist(f"{SW}/money/tournament/state/hist_cache.json", HI.OwnStore(f"{SW}/money/compound_all/state/own_hist.sqlite"), ttl=12 * 3600)
    try: ys = S.yields(); yerr = None
    except Exception as e: ys, yerr = [], str(e)[:120]
    ft = S.slip_check([x for x in S.funding(recs, H) if x["ok"]], recs, 15); fm = S.funding(recs, None, maker=True)[:10]
    blockers = [x for x in S.funding(recs)[:60] if not x["ok"]][:15]
    gaps = gap_track(S.price_gaps(recs), now)
    opps = dict(updated=now, size_usd=100, yield_=ys[:15], funding_taker=ft, funding_maker_variant=fm, min_notional_blockers=blockers, price_gaps=gaps[:15], yield_error=yerr,
                venues_ok=sum(s["ok"] for s in status))
    json.dump(opps, open(f"{ST}/opportunities.json", "w"), indent=1)
    # ---- micro100 book: one position at a time ($100 split $50/$50 for two-leg trades) ----
    bp = f"{ST}/book.json"; b = json.load(open(bp)) if os.path.exists(bp) else dict(cash=100.0, pos=None, hist=[], closed=[], start=now, last=now, paused=None, costs=0.0, earned=0.0, switches=0)
    J = Journal(f"{ST}/journal.jsonl"); hours = min((now - b["last"]) / 3600, 3); b["last"] = now
    allc = [x for x in ys + ft + [g for g in gaps if g.get("persist_h", 0) >= 2] if x["ok"] and x["exp_net_usd"] > 0]
    best = max(allc, key=opp_value) if allc else None
    if not b["paused"]:
        p = b["pos"]
        if p:  # accrue
            if p["source"] == "yield": g = p["size"] * p["apy"] / 100 / 8760 * hours
            elif p["source"] == "funding":
                lo = next((r for r in recs if r["venue"] == p["lv"] and r["symbol"] == p["symbol"]), None); hi = next((r for r in recs if r["venue"] == p["sv"] and r["symbol"] == p["symbol"]), None)
                g = (hi["hourly"] - lo["hourly"]) * p["size"] * hours if lo and hi else 0
                for v in (p["lv"], p["sv"]): PT.add(b.setdefault("points", {}), v, oih=p["size"] * hours)
            else: g = 0
            p["earned"] += g; b["earned"] += g; age = (now - p["opened"]) / 3600
            cur = next((x for x in allc if x["key"] == p["key"]), None)
            reason = None
            if age >= p["hold_h"]: reason = f"planned hold {p['hold_h']}h done"
            elif age >= P["min_hold_h"] and cur is None: reason = "no longer passes rule #1 (exp net <= costs)"
            elif age >= P["min_hold_h"] and best and best["key"] != p["key"] and (opp_value(best) - (opp_value(cur) if cur else 0)) * best["capital"] * best["hold_h"] / 24 > P["hurdle"] * best["cost_usd"]:
                reason = f"switch to {best['key']} (better net $/day after switch cost)"; b["switches"] += 1
            if reason:
                b["cash"] += p["size_cap"] + p["earned"] - p["cost_usd"]; b["closed"].append(dict(key=p["key"], pnl=round(p["earned"] - p["cost_usd"], 4), hours=round(age, 1)))
                J.add(t=now, book="micro100", ev="exit", key=p["key"], pnl=round(p["earned"] - p["cost_usd"], 4), why=reason); b["pos"] = None
        if b["pos"] is None and best:
            E = b["cash"]; size_cap = deploy_size(E); scale = size_cap / 100
            cost = best["cost_usd"] if best["source"] != "yield" else best["cost_usd"]   # fixed costs don't scale down
            size = (S.LEG if best["source"] != "yield" else 100) * scale
            b["cash"] -= size_cap; b["costs"] += cost
            b["pos"] = dict(key=best["key"], source=best["source"].replace("_maker", ""), symbol=best.get("symbol"), lv=best.get("lv"), sv=best.get("sv"), apy=best.get("apy"),
                            size=size, size_cap=size_cap, cost_usd=cost, earned=0.0, opened=now, hold_h=best["hold_h"], exp_net=best["exp_net_usd"])
            J.add(t=now, book="micro100", ev="enter", key=best["key"], why=f"best net $/day/$ {opp_value(best):.5f}; exp net ${best['exp_net_usd']:.3f} over {best['hold_h']}h > costs ${best['cost_usd']:.3f}")
    p = b["pos"]; E = b["cash"] + ((p["size_cap"] + p["earned"] - p["cost_usd"]) if p else 0)
    b["hist"] = (b["hist"] + [[now, round(E, 4)]])[-24 * 60:]; day = [e for t, e in b["hist"] if t >= now - 86400]; peak = max(e for _, e in b["hist"])
    if not b["paused"] and ((E / max(day) - 1) * 100 <= -P["dl"] or (E / peak - 1) * 100 <= -P["mdd"]):
        b["paused"] = f"kill-switch E={E:.2f}"; J.add(t=now, book="micro100", ev="KILL", key="", why=b["paused"])
    json.dump(b, open(bp, "w"), indent=1)
    eq = [e for _, e in b["hist"]]; dd = min(e / max(eq[: i + 1]) - 1 for i, e in enumerate(eq))
    summ = dict(equity=round(E, 4), ret_pct=round((E / 100 - 1) * 100, 3), position=(p or {}).get("key"), deployed=round((p or {}).get("size_cap", 0), 2),
                earned=round(b["earned"], 4), costs=round(b["costs"], 4), switches=b["switches"], points_activity_bonus_only=b.get("points", {}), closed=len(b["closed"]), maxdd_pct=round(dd * 100, 3), paused=b["paused"],
                top_yield=(ys[0]["name"], ys[0]["net_usd_day"]) if ys else None, top_funding=(ft[0]["name"], ft[0]["exp_net_usd"]) if ft else None,
                top_gap=(gaps[0]["name"], gaps[0]["exp_net_usd"]) if gaps else None)
    json.dump(summ, open(f"{ST}/micro100.json", "w"), indent=1)
    lbp = f"{SW}/money/tournament/state/leaderboard.json"
    if os.path.exists(lbp):
        lb = json.load(open(lbp)); lb["micro100"] = summ; json.dump(lb, open(lbp, "w"), indent=1)
    parked_cycle(now, recs, H)
    print(f"{dt.datetime.fromtimestamp(now, dt.timezone(dt.timedelta(hours=9))):%m-%d %H:%M} KST | micro100 ${E:.4f} pos {summ['position']} | yields {len(ys)} funding {len(ft)} gaps {len(gaps)}")
    print("NOTE: paper only. No orders, deposits or sign-ups are ever made.")



def parked_cycle(now, recs, H):
    """micro100_parked: $100 parked once on best DEX venue set; per-trade = fees + slippage; transfers only on rebalance."""
    sets = PK.best_set(recs, H, lambda g: gap_track(g, now)); bs = sets[0]; vs = bs["venues"]
    ft = PK.with_slip(PK.funding(recs, vs, H, maker=False), recs); fm = PK.with_slip(PK.funding(recs, vs, H, maker=True), recs); gp = gap_track(PK.gaps(recs, vs), now)
    try: bas = PK.basis()
    except Exception as e: bas = [dict(error=str(e)[:100])]
    json.dump(dict(updated=now, venue_sets=sets, chosen=bs, funding_taker=ft, funding_maker=fm, gaps=gp, spot_perp_basis_binance=bas), open(f"{ST}/parked_opps.json", "w"), indent=1)
    bp = f"{ST}/book_parked.json"
    b = json.load(open(bp)) if os.path.exists(bp) else dict(cash=100.0, pos=None, hist=[], closed=[], start=now, last=now, paused=None, costs=0.0, earned=0.0, switches=0,
                                                         venues=vs, setup_usd=bs["setup_usd"], transfers=0.0, rebalances=0)
    J = Journal(f"{ST}/journal.jsonl"); hours = min((now - b["last"]) / 3600, 3); b["last"] = now
    idx = {(r["venue"], r["symbol"]): r for r in recs}
    cands = [x for x in ft + [g for g in gp if g.get("persist_h", 0) >= 2] if x["exp_net_usd"] > 0 and x["lv"] in b["venues"] and x["sv"] in b["venues"]]
    best = max(cands, key=opp_value) if cands else None; p = b["pos"]
    if not b["paused"]:
        if p:
            lo, hi = idx.get((p["lv"], p["symbol"])), idx.get((p["sv"], p["symbol"]))
            if p["source"] == "parked_funding" and lo and hi: g = (hi["hourly"] - lo["hourly"]) * p["size"] * hours; p["earned"] += g; b["earned"] += g
            for v in (p["lv"], p["sv"]): PT.add(b.setdefault("points", {}), v, oih=p["size"] * hours)
            if lo and abs(lo["mark"] / p["entry_px"] - 1) > PK.REBAL_MOVE:   # one leg's margin buffer gone -> move cash between venues
                t = K.WITHDRAW.get(p["lv"] if lo["mark"] > p["entry_px"] else p["sv"], 1) + K.DEPOSIT_GAS
                p["cost_usd"] += t; b["transfers"] += t; b["rebalances"] += 1; p["entry_px"] = lo["mark"]
                J.add(t=now, book="micro100_parked", ev="rebalance", key=p["key"], why=f"price moved >{PK.REBAL_MOVE:.0%}; transfer ${t:.2f}")
            age = (now - p["opened"]) / 3600; cur = next((x for x in cands if x["key"] == p["key"]), None); reason = None
            if age >= p["hold_h"]: reason = "planned hold done"
            elif age >= P["min_hold_h"] and cur is None: reason = "fails rule #1 now"
            elif age >= P["min_hold_h"] and best and best["key"] != p["key"] and (opp_value(best) - (opp_value(cur) if cur else 0)) * 100 * best["hold_h"] / 24 > P["hurdle"] * best["cost_usd"]:
                reason = f"switch to {best['key']}"; b["switches"] += 1
            if reason:
                b["cash"] += p["size_cap"] + p["earned"] - p["cost_usd"]; b["closed"].append(dict(key=p["key"], pnl=round(p["earned"] - p["cost_usd"], 4), hours=round(age, 1)))
                for v in (p["lv"], p["sv"]): PT.add(b.setdefault("points", {}), v, vol=p["size"])
                J.add(t=now, book="micro100_parked", ev="exit", key=p["key"], pnl=round(p["earned"] - p["cost_usd"], 4), why=reason, points_bonus=dict(live_venues=[v for v in (p["lv"], p["sv"]) if PT.live(v)], volume_usd=round(p["size"], 2), oi_usd_h=round(p["size"] * age, 1))); b["pos"] = p = None
        if p is None and best:
            cap = deploy_size(b["cash"]); size = S.LEG * cap / 100; b["cash"] -= cap; b["costs"] += best["cost_usd"]
            lo = idx.get((best["lv"], best["symbol"]))
            b["pos"] = p = dict(key=best["key"], source=best["source"], symbol=best["symbol"], lv=best["lv"], sv=best["sv"], size=size, size_cap=cap, cost_usd=best["cost_usd"],
                                earned=0.0, opened=now, hold_h=best["hold_h"], entry_px=lo["mark"] if lo else 0)
            for v in (best["lv"], best["sv"]): PT.add(b.setdefault("points", {}), v, vol=size)
            J.add(t=now, book="micro100_parked", ev="enter", key=best["key"], why=f"exp net ${best['exp_net_usd']:.3f}/{best['hold_h']}h > trade costs ${best['cost_usd']:.3f} (parked on {'+'.join(b['venues'])})", points_bonus=dict(live_venues=[v for v in (best["lv"], best["sv"]) if PT.live(v)], volume_usd=round(size, 2)))
        elif p is None:
            J.add(t=now, book="micro100_parked", ev="idle", key="", why=f"no opportunity on {'+'.join(b['venues'])} beats trade costs") if not b["hist"] else None
    E = b["cash"] + ((p["size_cap"] + p["earned"] - p["cost_usd"]) if p else 0)
    b["hist"] = (b["hist"] + [[now, round(E, 4)]])[-24 * 60:]; day = [e for t, e in b["hist"] if t >= now - 86400]; peak = max(e for _, e in b["hist"])
    if not b["paused"] and ((E / max(day) - 1) * 100 <= -P["dl"] or (E / peak - 1) * 100 <= -P["mdd"]):
        b["paused"] = f"kill-switch E={E:.2f}"; J.add(t=now, book="micro100_parked", ev="KILL", key="", why=b["paused"])
    json.dump(b, open(bp, "w"), indent=1)
    summ = dict(equity=round(E, 4), equity_after_setup=round(E - b["setup_usd"], 4), venues=b["venues"], setup_usd=b["setup_usd"], position=(p or {}).get("key"),
                earned=round(b["earned"], 4), trade_costs=round(b["costs"], 4), transfers=round(b["transfers"], 2), rebalances=b["rebalances"], switches=b["switches"],
                closed=len(b["closed"]), paused=b["paused"], best_set_now=bs, points_activity_bonus_only=b.get("points", {}), points_live_in_set=[v for v in b["venues"] if PT.live(v)], top_funding_taker=(ft[0]["name"], ft[0]["exp_net_usd"]) if ft else None,
                top_funding_maker=(fm[0]["name"], fm[0]["exp_net_usd"]) if fm else None, top_gap=(gp[0]["name"], gp[0]["exp_net_usd"]) if gp else None)
    json.dump(summ, open(f"{ST}/micro100_parked.json", "w"), indent=1)
    lbp = f"{SW}/money/tournament/state/leaderboard.json"
    if os.path.exists(lbp):
        lb = json.load(open(lbp)); lb["micro100_parked"] = summ; json.dump(lb, open(lbp, "w"), indent=1)

if __name__ == "__main__":
    main()
