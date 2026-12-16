"""The strategy record's 18 basket strategies on the years before the backtest (2026-10-25, "APR/APY 최적화 ... 초고도화").
RESEARCH ONLY: reads money/backtest/data/pre, writes state/lab/zoo_prehist.json and a chronicle line; changes no tier, wallet,
plan, verdict or order.

Why: lab.apr_frontier found the fade program's risk is set by its gross exposure alone (cascades move every coin together),
so a higher APR at the same risk needs a second stream that does not lose on the same days. The zoo's other 17 strategies
were only judged on the backtest year. Same untouched years and harness as lab.prehist: learn.journal.build (registered
params, each strategy's own exit, exact entry-to-exit ratio, Lighter costs) with money/backtest lib pointed at the archive.
Reading, fixed before the result (chronicle decision zoo_prehistory_rule): n >= 60, mean >= 10 bp, PF >= 1.2 over the two years
and a positive mean in each year = "과거에도 유지". For the ones that hold: daily pnl correlation with the fade."""
from __future__ import annotations
import json, os, time
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
FADE = "liquidation_cascade_fade"


def journal(sw: str = SW) -> pd.DataFrame:
    from zoo import evaluate as E, registry as R
    from learn import journal as J
    from lab import prehist as PH
    BL = E.BL; saved = (BL.CLEAN, BL.START, BL.END)
    try:
        BL.CLEAN, BL.START, BL.END = f"{PH.PRE.replace(PH.SW, sw)}/clean", PH.START, PH.END; BL._cache.clear()
        j = J.build({k: v for k, v in R.load().items() if v["kind"] == "basket"})
    finally:
        BL.CLEAN, BL.START, BL.END = saved; BL._cache.clear()
    j["entry"] = pd.DatetimeIndex(j.entry)
    return j[(j.entry >= PH.START) & (j.entry < PH.END)].reset_index(drop=True)


def run(sw: str = SW) -> dict:
    from lab import prehist as PH
    j = journal(sw); j["bp"] = j.pnl * 1e4
    day = lambda g: g.groupby(pd.DatetimeIndex(g.entry).tz_convert(None).normalize()).bp.sum()
    fade_day = day(j[j.strategy == FADE]); out = {}
    for k, g in j.groupby("strategy"):
        y1 = (g.entry < PH.YEAR_SPLIT).values
        s, a, b = PH._stats(g.bp.values), PH._stats(g.bp.values[y1]), PH._stats(g.bp.values[~y1])
        ok = s["n"] >= 60 and (s["mean_bp"] or -1) >= 10 and (s["pf"] or 0) >= 1.2 and (a["mean_bp"] or -1) > 0 and (b["mean_bp"] or -1) > 0
        d = day(g); both = d.index.intersection(fade_day.index)
        corr = round(float(np.corrcoef(d[both], fade_day[both])[0, 1]), 3) if k != FADE and len(both) >= 20 else None
        out[k] = dict(all=s, year1=a, year2=b, status="과거에도 유지" if ok else "과거에서 미달", corr_fade_daily=corr, days_with_fade=int(len(both)))
    held = [k for k, v in out.items() if v["status"] == "과거에도 유지"]
    res = dict(at=time.time(), strategies=out, held=held,
               why=f"18종 중 과거에도 유지 {len(held)}개: " + (", ".join(f"{k} {out[k]['all']['mean_bp']:+.1f}bp/{out[k]['all']['n']}건" for k in held) or "없음"))
    p = f"{sw}/state/lab/zoo_prehist.json"; tmp = p + ".tmp"
    json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1, default=str); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "zoo_prehistory", dict(why=res["why"], held=held, table={k: dict(status=v["status"], n=v["all"]["n"], mean_bp=v["all"]["mean_bp"], pf=v["all"]["pf"],
                                                                                                y1=v["year1"]["mean_bp"], y2=v["year2"]["mean_bp"], corr=v["corr_fade_daily"]) for k, v in out.items()}))
    except Exception: pass   # noqa: BLE001
    return res


if __name__ == "__main__":
    import sys
    sys.path[:0] = [f"{SW}/lib", f"{SW}/money/backtest"]
    r = run(); print(r["why"])
    for k, v in sorted(r["strategies"].items(), key=lambda x: -(x[1]["all"]["mean_bp"] or -1e9)):
        print(f"{k:36} {v['status']:8} n {v['all']['n']:5} {v['all']['mean_bp']:+7.1f}bp PF {v['all']['pf']}  y1 {v['year1']['mean_bp']}  y2 {v['year2']['mean_bp']}  corr {v['corr_fade_daily']}")
