"""A third coin set for the liquidation fade (2026-10-25, "APR/APY 최적화 ... 초고도화"). RESEARCH ONLY: public data into
state/xcoins/pre3 and state/xcoins/clean3, results into state/lab/universe3.json and chronicle lines; changes no rule, verdict,
observation row, program or order.

Why: adding the 15 extended coins was the largest gain of the APR map (lab.apr_frontier with_x, 2-year APR +8.5 -> +14.4 %)
and both coin sets sit on parameter plateaus. The coins were fixed by a rule before any result (chronicle decision
universe3_rule, state/xcoins/universe3.json): Lighter active perp with a Binance USDT perp listed before 2024-10, $0.1M Lighter
daily volume, round trip cost <= 10 bp from the measured Lighter spread (same formula as learn.xcoins.cost_side).
Same checks as the extended coins: lab.prehist_x run / plateau, and the fade proposal with and without these coins."""
from __future__ import annotations
import json, os, sys, time
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
PRE3, CLEAN3 = f"{SW}/state/xcoins/pre3", f"{SW}/state/xcoins/clean3"
Y3_MONTHS = ["2025-09"] + [f"2025-{m:02d}" for m in (10, 11, 12)] + [f"2026-{m:02d}" for m in range(1, 10)]


def universe(sw: str = SW) -> dict:
    return json.load(open(f"{sw}/state/xcoins/universe3.json"))


def cost_side(sw: str = SW):
    u = universe(sw)
    return lambda c: None if c not in u else max(u[c]["spread_bp"] / 2 * 1.15 + 0.5, 1.0) / 1e4


def loader3(sw: str = SW, period: str = "pre"):
    from learn import xcoins as XC
    from lab import prehist_x as PX
    if period == "pre": return lambda c, tf="5m": XC.load(c, tf, out=PRE3.replace(SW, sw), start=PX.START - pd.Timedelta(days=30), end=PX.END)
    return lambda c, tf="5m": XC.load(c, tf, out=CLEAN3.replace(SW, sw))


def fetch_all(sw: str = SW, coins=None) -> list:
    from concurrent.futures import ThreadPoolExecutor
    from lab import prehist_x as PX
    out = []
    with ThreadPoolExecutor(8) as pool:
        for c in coins or sorted(universe(sw)):
            for o, kw in ((PRE3.replace(SW, sw), {}), (CLEAN3.replace(SW, sw), dict(months=Y3_MONTHS, first_day="2025-09-01", last_day="2026-09-30"))):
                try: r = PX.fetch(c, pool, out=o, **kw)
                except Exception as e: r = dict(coin=c, ok=False, why=f"{type(e).__name__}: {e}"[:200])   # noqa: BLE001
                r["dir"] = os.path.basename(o); out.append(r); print(time.strftime("%H:%M:%S"), r, flush=True)
                time.sleep(3)                                  # HL fundingHistory rate limit (2026-10-25: parallel fetches came back empty)
    return out


def trades(sw: str = SW) -> pd.DataFrame:
    from lab import prehist_x as PX
    cs = sorted(universe(sw)); co = cost_side(sw)
    pre = PX.replay(sw, [c for c in cs if os.path.exists(f"{PRE3.replace(SW, sw)}/{c}_5m.pkl")], loader3(sw, "pre"), co)
    pre = pre[(pre.entry >= PX.START) & (pre.entry < PX.END)] if len(pre) else pre
    y3 = PX.replay(sw, [c for c in cs if os.path.exists(f"{CLEAN3.replace(SW, sw)}/{c}_5m.pkl")], loader3(sw, "y3"), co)
    return pd.concat([pre, y3]).sort_values("decided").reset_index(drop=True)


def study(sw: str = SW) -> dict:
    from lab import prehist as PH, prehist_x as PX, apr_frontier as AF
    t = trades(sw); res = dict(at=time.time(), coins=sorted(t.coin.unique().tolist()))
    p2 = t[(t.entry >= PX.START) & (t.entry < PX.END)]; y1 = (p2.entry < PX.YEAR_SPLIT).values
    for e in ("validated", "original"):
        b = p2[f"bp_{e}"].values
        res[e] = dict(all=PH._stats(b), year1=PH._stats(b[y1]), year2=PH._stats(b[~y1]), y3=PH._stats(t[f"bp_{e}"].values[(t.entry >= PX.END).values]))
    s, a, b = res["validated"]["all"], res["validated"]["year1"], res["validated"]["year2"]
    res["status"] = "과거에도 유지" if (s["n"] >= 60 and (s["mean_bp"] or -1) >= 10 and (s["win"] or 0) >= 0.55 and (s["pf"] or 0) >= 1.2
                                    and (s["avg_loss_bp"] or 0) <= (s["avg_win_bp"] or 0) and (a["mean_bp"] or -1) > 0 and (b["mean_bp"] or -1) > 0) else "과거에서 미달"
    res["by_coin"] = {c: PH._stats(g.bp_original.values) for c, g in p2.groupby("coin")}
    # the fade proposal (original exit, 3 at once) with and without these coins, paired on the same events
    a0 = AF.combined(sw, AF.trades(sw))
    u = t.assign(universe="u3", coins_1h=0)
    a1 = pd.concat([a0.drop(columns=["event", "year"]), u]).sort_values("entry").reset_index(drop=True)
    a1["event"] = np.cumsum(np.r_[False, np.diff(a1.entry.values) > np.timedelta64(3600, "s")])
    a1["year"] = np.select([a1.entry < pd.Timestamp(y[2], tz="UTC") for y in AF.YEARS], [y[0] for y in AF.YEARS], "out")
    a1 = a1[(a1.year != "out") & (a1.entry >= pd.Timestamp(AF.YEARS[0][1], tz="UTC"))].reset_index(drop=True)
    r0, r1 = AF.run_config(a1, "original", "not_u3", 3, AF.BASE[3]), AF.run_config(a1, "original", "none", 3, AF.BASE[3])
    p = AF.boot_p(a1, r1["_contrib"], r0["_contrib"])
    ok = dict(apr_2y=r1["apr_2y"] > r0["apr_2y"], years=sum(r1["apr_by_year"][y] > r0["apr_by_year"][y] for y in r1["apr_by_year"]) >= 2,
              dd=bool(r1["mdd_pct"] <= AF.READ_DD_X * max(r0["mdd_pct"], 1e-9)), boot=bool(p < AF.READ_P))
    keep = ("apr_by_year", "apr_2y", "mdd_pct", "mdd_worst_seed_pct", "worst_day_pct", "taken", "mean_bp_taken")
    res["program"] = dict(without={k: r0[k] for k in keep}, with_u3={k: r1[k] for k in keep}, u3_taken=round(float(r1["_take"][(a1.universe == "u3").values].sum()), 1),
                          p_not_better=p, ok=ok, worth=all(ok.values()))
    try: res["plateau"] = {k: v for k, v in plateau(sw).items() if k != "cells"}
    except Exception as e: res["plateau"] = dict(status="error", why=f"{type(e).__name__}: {e}"[:200])   # noqa: BLE001
    g = res["program"]
    res["why"] = (f"세 번째 묶음 {len(res['coins'])}코인 과거 2년 검증 청산 {s['n']}건 {s['mean_bp']:+.1f}bp PF {s['pf']} ({res['status']}), 원래 청산 {res['original']['all']['mean_bp']:+.1f}bp · "
                  f"페이드 제안에 더하면 2년 APR {g['without']['apr_2y']:+.1f}% → {g['with_u3']['apr_2y']:+.1f}%, 낙폭 {g['without']['mdd_pct']}% → {g['with_u3']['mdd_pct']}% "
                  f"(이하 확률 {p:.0%}, {'더할 가치' if g['worth'] else '더할 가치 없음'}) · 고원 {res['plateau'].get('status')}")
    pth = f"{sw}/state/lab/universe3.json"; tmp = pth + ".tmp"
    json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1, default=str); os.replace(tmp, pth)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "universe3", dict(why=res["why"], status=res["status"], program=res["program"], plateau=res["plateau"]))
    except Exception: pass   # noqa: BLE001
    return res


def plateau(sw: str = SW) -> dict:
    """lab.prehist.plateau's 27 neighbours on this coin set's untouched years (original exit, lab engine)."""
    import itertools
    from lab import prehist as PH, prehist_x as PX, engine as EN, families as FA
    ld = loader3(sw, "pre"); co = cost_side(sw)
    cs = [c for c in sorted(universe(sw)) if os.path.exists(f"{PRE3.replace(SW, sw)}/{c}_5m.pkl")]
    frames = {c: ld(c, "15m") for c in cs}; cost = lambda c: ("BTC", 0.0, co(c))
    plain = lambda df, coin, k=4.0, oi_drop=0.02, H=4: FA.machine(*FA._fade_core(df, k, oi_drop), np.zeros(len(df), bool), np.zeros(len(df), bool), max_bars=H)
    cells = []
    for k, o, H in itertools.product(PH.PLATEAU["k"], PH.PLATEAU["oi_drop"], PH.PLATEAU["H"]):
        t = EN.trades(plain, "15m", dict(k=k, oi_drop=o, H=H), frames, cost)
        en = pd.DatetimeIndex(t.entry); m = (en >= PX.START) & (en < PX.END); bp = t.pnl.values[m] * 1e4; y1 = en[m] < PX.YEAR_SPLIT
        cells.append(dict(k=k, oi_drop=o, H=H, all=PH._stats(bp), year1=PH._stats(bp[y1]), year2=PH._stats(bp[~y1])))
    reg = next(c for c in cells if (c["k"], c["oi_drop"], c["H"]) == (4.0, 0.02, 4))
    both = [c for c in cells if (c["year1"]["mean_bp"] or -1) > 0 and (c["year2"]["mean_bp"] or -1) > 0]
    med = float(np.median([c["all"]["mean_bp"] or 0 for c in cells]))
    ok = len(both) >= PH.PLATEAU_SHARE * len(cells) and med >= PH.PLATEAU_MEDIAN * (reg["all"]["mean_bp"] or 0)
    return dict(cells=cells, both_positive=len(both), n=len(cells), median_bp=round(med, 2), status="고원" if ok else "봉우리",
                why=f"주변 {len(cells)}개 중 두 해 모두 플러스 {len(both)}개, 중앙값 {med:+.1f}bp (등록 {reg['all']['mean_bp']:+.1f}bp), 최저 {min(c['all']['mean_bp'] or 0 for c in cells):+.1f}bp")


if __name__ == "__main__":
    sys.path[:0] = [f"{SW}/lib", f"{SW}/money/backtest"]
    if sys.argv[1:2] == ["fetch"]: fetch_all(SW, sys.argv[2:] or None)
    else: r = study(SW); print(r["why"])
