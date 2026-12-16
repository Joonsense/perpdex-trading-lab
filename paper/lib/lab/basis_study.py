"""Lighter - HL price gap study (idea queue 2026-10-22 "Lighter−HL 가격 괴리 수렴"). RESEARCH ONLY: reads the live job's
minute log (state/live/minute.jsonl: per coin per minute, lighter_hl_bp = Lighter mid vs HL mid in bp), writes
state/lab/basis.json and a chronicle line when the answer changes.

Per coin:
  level       median and spread of the gap: a steady offset is not an opportunity, a moving one may be
  excursions  minutes where the gap sits >= TH bp away from its trailing 60-minute median (known at that minute)
  reversion   the gap's move over the next 1 / 5 / 15 / 30 minutes toward that median (bp, positive = came back), and the
              share of excursions that came back at least half way within 15 minutes
  edge        what a convergence pair (buy the cheap venue, sell the rich one, close both after 15 min) would keep: the mean
              15-minute reversion minus the round trip of both legs (zoo.live.cost_rate, per side, both venues, in and out)
  tradable    (2026-10-24, before the first 72-hour verdict) the same excursion only when the gap is still at least half
              there one minute later, entered then: reversion from t+1 to t+16 minus the round trip. Reason: HL allMids
              updates every 2-5 s while Lighter market_stats is ~0.2 s old, so in a fast move a minute snapshot compares a
              stale HL mid with a fresh Lighter mid and shows a gap that is gone a minute later (1-minute reversion ~ the
              15-minute one at every threshold in the first 71.7 hours) and cannot be traded.
Verdict: "데이터 부족" under MIN_HOURS of minutes per coin; "엣지 있음" when for some threshold the TRADABLE mean net edge > 0
over >= MIN_EVENTS tradable excursions; else "엣지 없음". Re-run daily from bin/lab.py as the log grows."""
from __future__ import annotations
import json, os, time

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
TH = (5.0, 10.0, 20.0)
HORIZONS = (1, 5, 15, 30)
MIN_HOURS, MIN_EVENTS = 72, 30


def load(sw: str = SW):
    import pandas as pd
    p = f"{sw}/state/live/minute.jsonl"
    if not os.path.exists(p): return pd.DataFrame()
    rows = []
    for ln in open(p):
        try:
            r = json.loads(ln)
            if r.get("lighter_hl_bp") is not None: rows.append((r["at"], r["coin"], float(r["lighter_hl_bp"])))
        except (ValueError, KeyError):
            pass
    d = pd.DataFrame(rows, columns=["at", "coin", "gap"])
    if len(d): d["at"] = pd.to_datetime(d["at"], unit="s", utc=True).dt.floor("min")
    return d


def study(d, cost_side) -> dict:
    """d: at, coin, gap (bp). cost_side(venue, coin) -> per side fraction."""
    import numpy as np, pandas as pd
    out = {}
    for c, g in d.groupby("coin"):
        s = g.drop_duplicates("at").set_index("at").gap.sort_index()
        s = s.reindex(pd.date_range(s.index[0], s.index[-1], freq="1min")).interpolate(limit=3)
        hours = round(len(s.dropna()) / 60, 1)
        med = s.rolling(60, min_periods=30).median()
        dev = s - med                                                    # how far from the trailing level, known at that minute
        rt = 2 * (cost_side("lighter", c) + cost_side("hyperliquid", c)) * 1e4   # both legs, in and out, bp
        row = dict(hours=hours, median_bp=round(float(s.median()), 2), iqr_bp=round(float(s.quantile(0.75) - s.quantile(0.25)), 2),
                   abs_p95_bp=round(float(dev.abs().quantile(0.95)), 2) if dev.notna().any() else None, round_trip_bp=round(rt, 2), by_th={})
        for th in TH:
            ev = dev[dev.abs() >= th].dropna()
            ev = ev[~(ev.index.to_series().diff() < pd.Timedelta("15min"))]   # one event per 15 minutes (no overlapping counts)
            res = dict(n=int(len(ev)))
            if len(ev):
                for h in HORIZONS:
                    fut = s.reindex(ev.index + pd.Timedelta(minutes=h)).values
                    back = -np.sign(ev.values) * (fut - s.reindex(ev.index).values)        # toward the median = positive
                    res[f"rev_{h}m_bp"] = round(float(np.nanmean(back)), 2) if np.isfinite(back).any() else None
                fut15 = s.reindex(ev.index + pd.Timedelta(minutes=15)).values
                half = (np.abs(fut15 - med.reindex(ev.index).values) <= np.abs(ev.values) / 2)
                res["half_back_15m"] = round(float(np.nanmean(half)), 3)
                res["net_15m_bp"] = None if res.get("rev_15m_bp") is None else round(res["rev_15m_bp"] - rt, 2)
                # tradable: the gap must still be there one minute later, when a pair could actually be entered
                at1 = s.reindex(ev.index + pd.Timedelta(minutes=1)).values; base = med.reindex(ev.index).values
                keep = np.abs(at1 - base) >= np.abs(ev.values) / 2
                res["persist_1m"] = round(float(np.nanmean(keep)), 3)
                if keep.any():
                    e1 = ev.index[keep] + pd.Timedelta(minutes=1)
                    back1 = -np.sign(ev.values[keep]) * (s.reindex(e1 + pd.Timedelta(minutes=15)).values - s.reindex(e1).values)
                    res["tradable"] = dict(n=int(keep.sum()), rev_15m_bp=round(float(np.nanmean(back1)), 2) if np.isfinite(back1).any() else None)
                    res["tradable"]["net_15m_bp"] = None if res["tradable"]["rev_15m_bp"] is None else round(res["tradable"]["rev_15m_bp"] - rt, 2)
                else: res["tradable"] = dict(n=0, rev_15m_bp=None, net_15m_bp=None)
            row["by_th"][str(th)] = res
        out[c] = row
    return out


def verdict(res: dict) -> tuple[str, str]:
    if not res: return "데이터 없음", "분 단위 기록이 아직 없음"
    hrs = min(r["hours"] for r in res.values())
    if hrs < MIN_HOURS: return "데이터 부족", f"코인당 기록 {hrs}시간 < {MIN_HOURS}시간"
    T = lambda x: x.get("tradable") or {}
    best = [(c, th, x) for c, r in res.items() for th, x in r["by_th"].items() if T(x).get("n", 0) >= MIN_EVENTS and (T(x).get("net_15m_bp") or -1e9) > 0]
    if best:
        c, th, x = max(best, key=lambda b: T(b[2])["net_15m_bp"])
        return "엣지 있음", f"{c} 괴리 ≥ {th}bp 가 1분 뒤에도 남은 {T(x)['n']}회, 그때 들어가 15분 되돌림이 왕복 비용보다 {T(x)['net_15m_bp']}bp 큼"
    seen = [x for r in res.values() for x in r["by_th"].values() if x.get("n")]
    p1 = round(sum(x["persist_1m"] * x["n"] for x in seen if x.get("persist_1m") is not None) / max(sum(x["n"] for x in seen), 1), 2)
    return "엣지 없음", (f"1분 뒤에도 남는 괴리에서 들어가면 어느 코인·문턱에서도 15분 되돌림이 두 거래소 왕복 비용을 못 넘음 ({MIN_EVENTS}회 이상 기준) · "
                       f"괴리의 {round((1 - p1) * 100)}%는 1분 안에 절반 넘게 사라짐 (HL 중간가 2~5초 갱신)")


def run(sw: str = SW) -> dict:
    from zoo import live as L
    d = load(sw); res = study(d, L.cost_rate) if len(d) else {}
    st, why = verdict(res)
    out = dict(at=time.time(), status=st, why=why, rows=int(len(d)), coins=res, rule=__doc__.split("\n")[0])
    os.makedirs(f"{sw}/state/lab", exist_ok=True)
    t = f"{sw}/state/lab/basis.json.tmp"; json.dump(out, open(t, "w"), ensure_ascii=False, default=str); os.replace(t, f"{sw}/state/lab/basis.json")
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "lighter_hl_gap", dict(status=st, why=why, min_hours=min((r["hours"] for r in res.values()), default=0) // 24))   # a line per verdict change or new day of data
    except Exception: pass   # noqa: BLE001
    return out
