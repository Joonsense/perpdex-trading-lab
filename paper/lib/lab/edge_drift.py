"""Is the fade's edge wearing off, and is the live signal pace normal? (2026-10-30, owner "초고도화 · 시장조사 파악 반영").
RESEARCH ONLY: reads the five-year fade replay (lab.deep_prehist bear years + lab.apr_frontier three later years), the forward
program's live rows and BTC daily closes; writes state/lab/edge_drift.json and chronicle lines. Changes no rule, verdict,
program, freeze or order.

Why (market research 2026-10-30): liquidation data is public on HL, so fade bots crowd in, and the forced selling is mostly over
in 30 minutes (arXiv 2608.03616: 88 % within 30 min, 63 % absorbed by venue backstops). If the 15m, 4-bar fade lives off what is
left after them, a crowded market shows up as a falling per-event edge over time. Four questions, one table each:
  drift    per-quarter mean of independent 1-hour events (original exit, every coin), its OLS slope in bp per year and a bootstrap
           P(slope < 0); the last two quarters against the 5-year quarterly spread
  state    per-event mean by what was known at entry: BTC 30-day return and distance from the 365-day high (previous daily close)
  tail     share of all losing-day bp from the worst 10 days (a few crash days or a steady bleed?)
  pace     live signals since the forward program's first row against every same-length window of the replay (all coins)
Reading, fixed before the result (chronicle decision edge_drift_rule): decay = P(slope<0) >= 0.9 and both last quarters below
the 5-year 20th percentile; pace = P(window <= live count) < 5 % (fewer signals than the replay almost never gives: check the
feed before reading the market). Neither changes anything; both go to the research log and the dashboard."""
from __future__ import annotations
import json, os, time
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
OUT = "state/lab/edge_drift.json"
BOOT, SEED = 2000, 11
DECAY_P, DECAY_PCT, PACE_P = 0.9, 20, 0.05
R30_BINS, DD_BINS = [-99, -15, -5, 0, 5, 15, 99], [-99, -50, -35, -20, -10, 0.1]


def trades(sw: str = SW) -> pd.DataFrame:
    from lab import apr_frontier as AF, deep_prehist as DP
    a = pd.concat([DP.fade_trades(sw).assign(era="deep"), AF.combined(sw, AF.trades(sw)).assign(era="bull")], ignore_index=True)
    a = a[a.bp_original.notna()].copy()
    a["entry"] = pd.DatetimeIndex(a.entry); a["day"] = a.entry.dt.floor("D")
    return a


def events(a: pd.DataFrame, btc: pd.Series | None = None) -> pd.DataFrame:
    """One row per independent 1-hour event (mean bp of its trades), with the BTC state known at entry."""
    ev = a.groupby(["era", "event"]).agg(entry=("entry", "min"), bp=("bp_original", "mean"), n=("bp_original", "size")).reset_index()
    ev["q"] = ev.entry.dt.tz_convert(None).dt.to_period("Q").astype(str)
    if btc is not None:
        pc = btc.shift(1); day = ev.entry.dt.floor("D")
        ev["r30"] = (pc / pc.shift(30) - 1).mul(100).reindex(day).values
        ev["dd365"] = (pc / pc.rolling(365, min_periods=200).max() - 1).mul(100).reindex(day).values
    return ev


def drift(ev: pd.DataFrame) -> dict:
    q = ev.groupby("q").bp.agg(["count", "mean"]).round(1)
    yrs = (ev.entry - ev.entry.min()).dt.total_seconds().values / (365.25 * 86400); y = ev.bp.values
    slope = float(np.polyfit(yrs, y, 1)[0]); rng = np.random.default_rng(SEED); bs = np.empty(BOOT)
    for i in range(BOOT):
        k = rng.integers(0, len(y), len(y)); bs[i] = np.polyfit(yrs[k], y[k], 1)[0]
    lo = float(np.percentile(q["mean"], DECAY_PCT)); last = q.tail(2)
    decay = bool((bs < 0).mean() >= DECAY_P and (last["mean"] < lo).all())
    return dict(quarters=[dict(q=i, n=int(r["count"]), mean_bp=float(r["mean"])) for i, r in q.iterrows()],
                slope_bp_per_year=round(slope, 2), slope_ci90=[round(float(x), 2) for x in np.percentile(bs, [5, 95])],
                p_slope_neg=round(float((bs < 0).mean()), 3), q_pct20_bp=round(lo, 1), q_median_bp=round(float(q["mean"].median()), 1),
                last2=[dict(q=i, mean_bp=float(r["mean"])) for i, r in last.iterrows()], decay=decay,
                status="엣지 감쇠" if decay else "감쇠 증거 없음")


def state(ev: pd.DataFrame) -> dict:
    out = {}
    for col, bins in (("r30", R30_BINS), ("dd365", DD_BINS)):
        if col not in ev: continue
        g = ev.groupby(pd.cut(ev[col], bins), observed=False).bp.agg(["count", "mean", "median"])
        out[col] = [dict(bin=str(i), n=int(r["count"]), mean_bp=round(float(r["mean"]), 1), median_bp=round(float(r["median"]), 1)) for i, r in g.iterrows() if r["count"]]
    allpos = all(r["mean_bp"] > 0 for v in out.values() for r in v)
    return dict(buckets=out, all_positive=allpos, status="모든 구간 플러스 (국면 필터 근거 없음)" if allpos else "음수 구간 있음")


YEARS = [("2021-10", "2022-10"), ("2022-10", "2023-10"), ("2023-10", "2024-10"), ("2024-10", "2025-10"), ("2025-10", "2026-10")]


def years(ev: pd.DataFrame, btc: pd.Series | None) -> list:
    """Per system year: BTC return and peak-to-trough drawdown inside the year, against the fade's per-event mean."""
    out = []
    for a, b in YEARS:
        lo, hi = pd.Timestamp(a + "-01", tz="UTC"), pd.Timestamp(b + "-01", tz="UTC"); e = ev[(ev.entry >= lo) & (ev.entry < hi)]
        r = dict(year=f"{a}~{b}", events=int(len(e)), mean_bp=round(float(e.bp.mean()), 1) if len(e) else None)
        if btc is not None:
            s = btc[(btc.index >= lo) & (btc.index < hi)]
            if len(s): r.update(btc_ret_pct=round(float(s.iloc[-1] / s.iloc[0] - 1) * 100, 1), btc_mdd_pct=round(float((s / s.cummax() - 1).min()) * 100, 1))
        out.append(r)
    return out


GRID = (("3칸 x 12% · 하루 1% 멈춤 (제안)", 3, 0.12, "stop"), ("3칸 x 12% · 멈춤 없음", 3, 0.12, None), ("9칸 x 4% · 멈춤 없음", 9, 0.04, None),
        ("15칸 x 2.4% · 멈춤 없음", 15, 0.024, None), ("2칸 x 11% · 하루 1% 멈춤 ($90 지금)", 2, 0.111, "stop"),
        ("6칸 x 11% · 멈춤 없음 ($90 · $10)", 6, 0.111, None), ("9칸 x 11% · 멈춤 없음 ($90 · $10)", 9, 0.111, None))
BIG_DAY = 10
SEL_SEEDS = 5


def selection(a: pd.DataFrame, sw: str = SW) -> dict:
    """Which trades a first-come slot account takes (original exit, every coin, apr_frontier.simulate): per era, the mean bp of
    the trades taken against all trades, on days with >= BIG_DAY signals too, and the five-year dollars of each GRID row
    (apr_frontier.run_config, bear years with deep_prehist's pointer). Information: the grid is fixed, nothing is picked."""
    from lab import apr_frontier as AF, deep_prehist as DP
    eras = {e: a[a.era == e].reset_index(drop=True) for e in ("deep", "bull")}; take, rows = {}, []
    for nm, cap, fr, ds in GRID:
        stop = AF.DAY_STOP if ds else None; tk = {}
        for e, t in eras.items():
            bp = t.bp_original.values; big = t.groupby("day").bp_original.transform("size").values >= BIG_DAY
            m = np.mean([AF.simulate(t, "original", "none", cap, fr, s, day_stop=stop)["taken"] for s in range(SEL_SEEDS)], axis=0)
            tk[e] = dict(all_bp=round(float(bp.mean()), 1), taken_bp=round(float((m * bp).sum() / m.sum()), 1), big_all_bp=round(float(bp[big].mean()), 1),
                         big_taken_bp=round(float((m[big] * bp[big]).sum() / max(m[big].sum(), 1e-9)), 1), capture_pct=round(float(100 * (m * bp).sum() / bp.sum())))
        with DP._Point(sw): d = AF.run_config(eras["deep"], "original", "none", cap, fr, day_stop=stop)
        b = AF.run_config(eras["bull"], "original", "none", cap, fr, day_stop=stop)
        ys = list(d["apr_by_year"].values()) + list(b["apr_by_year"].values()); cagr = 100 * (float(np.prod([1 + v / 100 for v in ys])) ** (1 / len(ys)) - 1)
        mdd = max(d["mdd_worst_seed_pct"], b["mdd_worst_seed_pct"])
        rows.append(dict(name=nm, slots=cap, frac=fr, gross_pct=round(cap * fr * 100), day_stop=bool(ds), cagr_5y=round(cagr, 1), by_year=[round(v, 1) for v in ys],
                         mdd_pct=mdd, worst_day_pct=min(d["worst_day_pct"], b["worst_day_pct"]), negative_years=sum(v < 0 for v in ys),
                         ratio=round(cagr / max(mdd, 1e-9), 2), min_account_usd=round(10 / fr), take=tk))
    r0 = rows[0]["take"]
    return dict(rows=rows, big_day=BIG_DAY,
                why=(f"신호 {BIG_DAY}건 이상인 날 3칸 계좌가 잡은 거래 평균 하락장 {r0['deep']['big_taken_bp']:+.1f}bp · 상승장 {r0['bull']['big_taken_bp']:+.1f}bp, 같은 날 전체 거래 "
                     f"{r0['deep']['big_all_bp']:+.1f} · {r0['bull']['big_all_bp']:+.1f}bp (먼저 온 신호가 칸을 차지 = 떨어지는 칼) · 같은 명목 합에서 칸을 늘리면 잡은 거래가 전체 평균으로 다가감, 하루 멈춤은 매번 깎음"))


def tail(a: pd.DataFrame, k: int = 10) -> dict:
    d = a.groupby("day").bp_original.sum().sort_values(); neg = float(d[d < 0].sum()); tot = float(d.sum())
    return dict(days=int(len(d)), total_bp=round(tot), loss_bp=round(neg), worst_k=k, worst_share=round(float(d.head(k).sum()) / neg, 3) if neg else None,
                total_without_worst=round(tot - float(d.head(k).sum())),
                worst=[dict(day=str(i)[:10], sum_bp=round(float(v)), trades=int((a.day == i).sum())) for i, v in d.head(5).items()])


def pace(a: pd.DataFrame, sw: str = SW, now: pd.Timestamp | None = None) -> dict:
    rows = list(((_j(f"{sw}/state/lab/forward_program.json") or {}).get("rows") or {}).values())
    if not rows: return dict(status="실전 신호 없음")
    at = pd.DatetimeIndex([pd.Timestamp(r["at"]) for r in rows]); now = now or pd.Timestamp.now(tz="UTC")
    days = max(1, int(round((now - at.min()).total_seconds() / 86400))); n = len(rows)
    b = a[a.era == "bull"]; e = pd.DatetimeIndex(b.decided if "decided" in b else b.entry)
    c = pd.Series(1, index=e).resample("D").sum()
    c = c.reindex(pd.date_range(c.index.min(), c.index.max(), freq="D"), fill_value=0)
    w = c.rolling(days).sum().dropna(); p = float((w <= n).mean())
    last = at.max(); quiet = round((now - last).total_seconds() / 86400, 1)
    gaps = np.diff(np.sort(e.values)).astype("timedelta64[s]").astype(float) / 86400
    return dict(live_n=n, days=days, replay_median=float(w.median()), replay_p10=float(w.quantile(0.1)), p_le_live=round(p, 3),
                quiet_days=quiet, p_gap_ge_quiet=round(float((gaps >= quiet).sum() / max(len(gaps), 1)), 4),
                flag=bool(p < PACE_P), status="신호가 비정상적으로 적음 (수집 점검)" if p < PACE_P else "정상 범위")


def _j(p, d=None):
    try: return json.load(open(p))
    except Exception: return d   # noqa: BLE001


def btc_daily(sw: str = SW) -> pd.Series | None:
    try: return pd.read_pickle(f"{sw}/state/lab/deep/btc_1d.pkl").close   # (safe: local file written by this repo from the public archive)
    except Exception: return None   # noqa: BLE001


def run(sw: str = SW) -> dict:
    a = trades(sw); ev = events(a, btc_daily(sw))
    btc = btc_daily(sw); dr, st, tl, pc, yr = drift(ev), state(ev), tail(a), pace(a, sw), years(ev, btc)
    sel = selection(a, sw)
    why = (f"5년 독립 사건 {len(ev)}개 · 분기 평균 기울기 {dr['slope_bp_per_year']:+.1f}bp/년 (90% {dr['slope_ci90'][0]:+.1f}~{dr['slope_ci90'][1]:+.1f}, "
           f"감소 확률 {dr['p_slope_neg']:.0%}) · 최근 두 분기 {' · '.join(f'{x['q']} {x['mean_bp']:+.0f}bp' for x in dr['last2'])} (5년 분기 중앙 {dr['q_median_bp']:+.0f}·하위 20% {dr['q_pct20_bp']:+.0f}) "
           f"→ {dr['status']} · BTC 국면 {st['status']} · 최악 {tl['worst_k']}일이 손실의 {tl['worst_share']:.0%} (1위 {tl['worst'][0]['day']} {tl['worst'][0]['sum_bp']:+,}bp) · "
           f"실전 신호 {pc.get('live_n', 0)}건/{pc.get('days', '-')}일 (재생 같은 길이 중앙 {pc.get('replay_median', '-')}, 이하 확률 {pc.get('p_le_live', 0):.0%}) {pc['status']} · {sel['why']}")
    res = dict(selection=sel, at=time.time(), events=int(len(ev)), drift=dr, state=st, tail=tl, pace=pc, years=yr, why=why,
               rule="chronicle decision edge_drift_rule · 감쇠 = 기울기 감소 확률 ≥ 90% 이고 최근 두 분기 모두 5년 분기 하위 20% 아래 · 속도 = 같은 길이 재생 창이 실전보다 적거나 같을 확률 < 5%")
    p = f"{sw}/{OUT}"; tmp = p + ".tmp"; os.makedirs(os.path.dirname(p), exist_ok=True)
    json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1, default=str); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "edge_drift", dict(why=why, slope=dr["slope_bp_per_year"], p_slope_neg=dr["p_slope_neg"], decay=dr["decay"],
                                                  last2=dr["last2"], state_all_positive=st["all_positive"], worst_share=tl["worst_share"],
                                                  pace=dict((k, pc.get(k)) for k in ("live_n", "days", "p_le_live", "flag")),
                                                  years=yr, selection=[{k: r[k] for k in ("name", "cagr_5y", "mdd_pct", "worst_day_pct", "negative_years", "ratio")} for r in sel["rows"]]))
    except Exception: pass   # noqa: BLE001
    return res


if __name__ == "__main__":
    import sys; sys.path.insert(0, os.path.join(SW, "lib"))
    print(run(SW)["why"])
