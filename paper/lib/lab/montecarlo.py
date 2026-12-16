"""Monte Carlo of the market-crash-day fade book (2026-11-07, owner "몬테카를로 시뮬레이션 대입적용 ... 더 붙일 만한 것 찾아서 적용").
RESEARCH ONLY: reads the five-year crash fade replay (lab.crash_ev) and the live paper book's closed trades
(state/micro_scalp/trades.jsonl, book lighter_crash); writes state/lab/montecarlo.json and a chronicle line. Changes no rule,
verdict, book, size or order.

What the existing studies already answer and this one does not repeat: verdict_power (false pass of the 30-trade verdict),
crash_ev.book_sizing (iid event bootstrap over 5 years: DD median / 5 %, Kelly point estimate), edge_drift (edge slope).
Five gaps, each a resampling of the real event returns (never a synthetic price path: the edge lives in fat tails and cascade
clustering that a random walk does not have):

  year       one year of the book, as owner lives it. Crash days cluster (2022 had runs of them), so whole calendar months are
             resampled in blocks (stationary bootstrap, mean block BLOCK_MONTHS months) and compared with iid events. Per lev:
             1-year return p5 / p50 / p95, chance of a losing year, max drawdown p50 / p5, months under water p50 / p95.
  kelly      the growth-optimal lev is a point estimate on 111 events; resampled by month blocks it is a distribution. The book's
             0.2 x is read against its 5th / 25th percentile, not the point.
  haircut    the same year when the edge is 100 / 50 / 25 / 0 % of the measured mean (crowding, edge_drift): every event shifted by
             the same amount, the spread kept. At the book lev.
  regime     the year built only from the bear years (2021-10..2023-09) or only from the bull years (2023-10..2026-09).
  selection  is the event mean beyond chance after the lab's own number of tries? Sign-flip randomization of event returns
             (null: symmetric around 0, same size), then Sidak over the trials logged in state/lab/trials.jsonl, and the number of
             independent tries at which the result would stop clearing 5 %. The rule's k / BTC values were set on these years,
             so this is a lower bound of the real selection.
  cone       where the live book stands: the 5 / 25 / 50 / 75 / 95 % band of the cumulative event return after k events (iid
             events from the replay), the live cumulative and its percentile, and the event count at which the 5 % band turns
             positive (how long until a live record can say anything).
Past results resampled, not a promise."""
from __future__ import annotations
import json, math, os, time
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
OUT = "state/lab/montecarlo.json"
LEVS = (0.1, 0.2, 0.33)
BOOK = "lighter_crash"
BOOKS = ("lighter_crash", "lighter_crash_b2", "lighter_crash4h")
BLOCK_MONTHS = 3
NSIM = 4000
HAIRCUTS = (1.0, 0.5, 0.25, 0.0)
BEAR = ("2021-10..22-09", "2022-10..23-09")
CONE_K = 120
MIN_LIVE = 5       # under this many live events the percentile is printed but read as too few
CAP = 6            # lib/micro_scalp/core.py BOOK_PARAMS lighter_crash* max_same_side
FLIPS = 20000


# ---------- event series ----------
def group_events(a: pd.DataFrame, gap_h: float = 3.0) -> pd.DataFrame:
    """Trades (entry, period, bp) -> one row per event (trades within gap_h hours): entry, period, r (sum of returns, lev-free), n."""
    a = a.assign(entry=pd.to_datetime(a.entry, utc=True)).sort_values("entry").reset_index(drop=True)
    ev = np.r_[0, np.cumsum(np.diff(a.entry.values) > np.timedelta64(int(gap_h * 3600), "s"))] if len(a) else []
    g = a.assign(ev=ev).groupby("ev")
    return pd.DataFrame(dict(entry=g.entry.min(), period=g.period.first(), r=g.bp.sum() / 1e4, n=g.size())).reset_index(drop=True)


def cap_slots(a: pd.DataFrame, cap: int, hold_h: float) -> pd.DataFrame:
    """At most `cap` positions open at once (each held hold_h hours), first come: the live books' max_same_side (6)."""
    a = a.assign(entry=pd.to_datetime(a.entry, utc=True)).sort_values("entry").reset_index(drop=True); opens, keep = [], []
    for i, t in enumerate(a.entry):
        opens = [o for o in opens if o > t]
        if len(opens) < cap: keep.append(i); opens.append(t + pd.Timedelta(hours=hold_h))
    return a.loc[keep]


def replay_trades(sw: str = SW, book: str = BOOK) -> pd.DataFrame:
    """The trades a live crash book takes over the five years (entry, coin, period, bp), from the same replay that set its alerts."""
    from lab import crash_ev as C
    if book == "lighter_crash": a = C.book_events(C.trades(sw), C.x_trades(sw))
    elif book == "lighter_crash_b2":
        extra = C.VARIANTS["btc2"]; t = C.trades(sw, extra); saved = dict(C.PARAMS)
        try: C.PARAMS.update(extra); x = C.x_trades(sw)
        finally: C.PARAMS.clear(); C.PARAMS.update(saved)
        a = C.book_events(t, x)
    elif book == "lighter_crash4h":
        from lab import crash_horizons as CH
        a = cap_slots(CH.trades(sw, "4h", 1.0).rename(columns={"dec": "entry"}), CAP, 4.0)
    else: raise KeyError(book)
    return a.assign(entry=pd.to_datetime(a.entry, utc=True))[["entry", "coin", "period", "bp"]].reset_index(drop=True)


def replay_events(sw: str = SW, book: str = BOOK) -> pd.DataFrame:
    """One row per event of a live crash book over the five years."""
    return group_events(replay_trades(sw, book))


def month_table(ev: pd.DataFrame, start: str = "2021-10-01", end: str = "2026-10-01") -> list:
    """Event returns per calendar month, empty months kept (they are most months: the year's path needs them)."""
    m = pd.to_datetime(ev.entry, utc=True).dt.strftime("%Y-%m")
    by = {k: list(v) for k, v in ev.r.groupby(m.values)}
    months = pd.period_range(start[:7], pd.Timestamp(end) - pd.Timedelta(days=1), freq="M").strftime("%Y-%m")
    return [np.asarray(by.get(k, []), float) for k in months]


def stationary_idx(rng, n: int, length: int, block: float) -> np.ndarray:
    """Politis-Romano stationary bootstrap indices (circular): each step continues the block with prob 1 - 1/block."""
    out = np.empty(length, int); i = rng.integers(n)
    for t in range(length):
        if t and rng.random() < 1 / block: i = rng.integers(n)
        out[t] = i; i = (i + 1) % n
    return out


def path_stats(months_r: list, lev: float) -> tuple:
    """(year return, max DD at event granularity, months under water at month end) of one sampled path."""
    eq, peak, dd, under, cur = 1.0, 1.0, 0.0, 0, 0
    for r in months_r:
        for x in r:
            eq *= 1 + lev * x; peak = max(peak, eq); dd = min(dd, eq / peak - 1)
        cur = cur + 1 if eq < peak else 0; under = max(under, cur)
    return eq - 1, dd, under


def _q(a, q) -> float: return round(float(np.quantile(a, q)), 4)


def year_sim(months: list, lev: float, rng, nsim: int = NSIM, block: float = BLOCK_MONTHS) -> dict:
    rs, dds, uw = [], [], []
    for _ in range(nsim):
        idx = stationary_idx(rng, len(months), 12, block)
        y, d, u = path_stats([months[i] for i in idx], lev); rs.append(y); dds.append(d); uw.append(u)
    rs, dds, uw = map(np.asarray, (rs, dds, uw))
    return dict(ret_p5=_q(rs, .05), ret_p50=_q(rs, .5), ret_p95=_q(rs, .95), p_loss=round(float(np.mean(rs < 0)), 3),
                dd_p50=_q(dds, .5), dd_p5=_q(dds, .05), p_dd_10=round(float(np.mean(dds <= -0.10)), 3), p_dd_20=round(float(np.mean(dds <= -0.20)), 3),
                under_p50=int(np.median(uw)), under_p95=int(np.quantile(uw, .95)))


def year_iid(r: np.ndarray, per_year: float, lev: float, rng, nsim: int = NSIM) -> dict:
    """Same year with events drawn iid (Poisson count): the clustering effect is the gap to year_sim."""
    rs, dds = [], []
    for _ in range(nsim):
        y, d, _ = path_stats([rng.choice(r, rng.poisson(per_year))], lev); rs.append(y); dds.append(d)
    rs, dds = np.asarray(rs), np.asarray(dds)
    return dict(ret_p5=_q(rs, .05), ret_p50=_q(rs, .5), p_loss=round(float(np.mean(rs < 0)), 3), dd_p50=_q(dds, .5), dd_p5=_q(dds, .05))


def kelly(r: np.ndarray, fs=np.linspace(0.01, 4.0, 400)) -> float:
    if not len(r): return 0.0
    g = [np.mean(np.log1p(np.clip(f * r, -0.99, None))) for f in fs]
    return float(fs[int(np.argmax(g))]) if max(g) > 0 else 0.0


def kelly_dist(months: list, rng, nsim: int = 1000, block: float = BLOCK_MONTHS) -> dict:
    ks = []
    for _ in range(nsim):
        idx = stationary_idx(rng, len(months), len(months), block)
        ks.append(kelly(np.concatenate([months[i] for i in idx])))
    ks = np.asarray(ks)
    return dict(p5=_q(ks, .05), p25=_q(ks, .25), p50=_q(ks, .5), p_zero=round(float(np.mean(ks <= 0.01)), 3))


def sign_flip_p(r: np.ndarray, rng, flips: int = FLIPS) -> float:
    """One-sided p of the event mean under a symmetric zero-mean null (random signs, same sizes); (k + 1) / (flips + 1)."""
    m = r.mean(); s = rng.choice((-1.0, 1.0), size=(flips, len(r)))
    return float((np.sum((s * np.abs(r)).mean(1) >= m) + 1) / (flips + 1))


def selection(r: np.ndarray, trials: int, rng) -> dict:
    p = sign_flip_p(r, rng)
    t = float(r.mean() / (r.std(ddof=1) / math.sqrt(len(r))))
    pn = 0.5 * math.erfc(t / math.sqrt(2))                      # normal tail of the event t, finer than the flip floor
    sidak = lambda q: -math.expm1(max(trials, 1) * math.log1p(-min(q, 1 - 1e-15)))   # 1 - (1 - q)^N without losing a tiny q
    breakeven = (math.log(0.95) / math.log1p(-pn)) if 0 < pn < 1 else None
    return dict(events=int(len(r)), t_events=round(t, 2), p_flip=round(p, 6), p_normal=float(f"{pn:.3g}"), trials=int(trials),
                p_sidak_flip=round(sidak(p), 4), p_sidak_normal=float(f"{sidak(pn):.3g}"),
                breakeven_trials=int(breakeven) if breakeven else None, survives=bool(sidak(pn) < 0.05))


def live_events(sw: str = SW, book: str = BOOK) -> list:
    """The live paper book's closed trades grouped like the replay (signal bars within 3 h = one event): lev-free event returns."""
    p = f"{sw}/state/micro_scalp/trades.jsonl"
    if not os.path.exists(p): return []
    rows = [json.loads(l) for l in open(p) if l.strip()]
    rows = sorted((r for r in rows if r.get("book") == book and r.get("net_bp") is not None), key=lambda r: r["signal_bar"])
    out, last = [], None
    for r in rows:
        t = pd.Timestamp(r["signal_bar"])
        if last is None or t - last > pd.Timedelta(hours=3): out.append(dict(at=str(t), r=0.0, n=0))
        out[-1]["r"] += r["net_bp"] / 1e4; out[-1]["n"] += 1; last = t
    return out


def cone(r: np.ndarray, live: list, rng, k_max: int = CONE_K, nsim: int = NSIM) -> dict:
    c = np.cumsum(rng.choice(r, size=(nsim, k_max)), axis=1)
    band = {f"p{q}": [round(float(x), 4) for x in np.quantile(c, q / 100, axis=0)] for q in (5, 25, 50, 75, 95)}
    pos = np.where(np.asarray(band["p5"]) > 0)[0]
    out = dict(k_max=k_max, band=band, k_p5_positive=int(pos[0]) + 1 if len(pos) else None, live_events=len(live), live=live)
    if live:
        k = min(len(live), k_max); v = float(sum(e["r"] for e in live[:k]))
        pct = float(np.mean(c[:, k - 1] <= v))
        out.update(live_cum=round(v, 4), live_pct=round(pct, 3),
                   live_status=("표본 부족 " if len(live) < MIN_LIVE else "") + ("5% 아래" if pct < 0.05 else "25% 아래" if pct < 0.25 else "범위 안"))
    return out


# ---------- run ----------
def study(ev: pd.DataFrame, live: list, trials: int, book_lev: float, rng) -> dict:
    r = ev.r.values; months = month_table(ev); per_year = len(r) / (len(months) / 12)
    year = {str(l): dict(block=year_sim(months, l, rng), iid=year_iid(r, per_year, l, rng)) for l in LEVS}
    kd = kelly_dist(months, rng)
    hc = {}
    for s in HAIRCUTS:
        sh = (1 - s) * r.mean()
        hc[str(s)] = year_sim([m - sh if len(m) else m for m in months], book_lev, rng)
    regime = dict(bear=year_sim(month_table(ev[ev.period.isin(BEAR)], "2021-10-01", "2023-10-01"), book_lev, rng),
                  bull=year_sim(month_table(ev[~ev.period.isin(BEAR)], "2023-10-01", "2026-10-01"), book_lev, rng))
    sel = selection(r, trials, rng); cn = cone(r, live, rng)
    b = year[str(book_lev)]["block"]; bi = year[str(book_lev)]["iid"]
    why = (f"{book_lev}x 1년: 중앙 {b['ret_p50']:+.1%}, 하위5% {b['ret_p5']:+.1%}, 손실 확률 {b['p_loss']:.0%} (독립 가정 {bi['p_loss']:.0%}), "
           f"최대낙폭 중앙 {b['dd_p50']:.1%} · 하위5% {b['dd_p5']:.1%} · 켈리 하위5% {kd['p5']}x · 엣지 절반이면 손실 확률 {hc['0.5']['p_loss']:.0%} · "
           f"이벤트 t {sel['t_events']} (p {sel['p_normal']}, {sel['trials']}회 보정 {sel['p_sidak_normal']}) · "
           f"실시간 {cn['live_events']}건 {cn.get('live_status', '없음')} · 하위5% 띠가 0 위로 가는 이벤트 수 {cn['k_p5_positive']}")
    return dict(events=int(len(r)), months=len(months), events_per_year=round(per_year, 1), year=year,
                kelly=dict(point=round(kelly(r), 2), **kd, book_over_p5=round(book_lev / kd["p5"], 2) if kd["p5"] else None),
                haircut=hc, regime=regime, selection=sel, cone=cn, why=why)


def run(sw: str = SW, seed: int = 7, books=BOOKS, events: dict | None = None) -> dict:
    """events: {book: event frame} to skip the replay (tests)."""
    from lab import crash_ev as C
    rng = np.random.default_rng(seed); book_lev = C.BOOK_LEV
    tp = f"{sw}/state/lab/trials.jsonl"; trials = sum(1 for _ in open(tp)) if os.path.exists(tp) else 1
    out = {}
    for b in books:
        ev = (events or {}).get(b)
        out[b] = study(replay_events(sw, b) if ev is None else ev, live_events(sw, b), trials, book_lev, rng)
    res = dict(at=time.time(), book_lev=book_lev, block_months=BLOCK_MONTHS, nsim=NSIM, trials=trials, books=out,
               why=out[books[0]]["why"], research_only=True)
    p = f"{sw}/{OUT}"; os.makedirs(os.path.dirname(p), exist_ok=True)
    tmp = p + ".tmp"; json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "montecarlo", {b: dict(why=v["why"], year=v["year"][str(book_lev)]["block"], kelly=v["kelly"],
                                                      haircut={k: x["p_loss"] for k, x in v["haircut"].items()},
                                                      regime={k: x["p_loss"] for k, x in v["regime"].items()}, selection=v["selection"],
                                                      live=dict(events=v["cone"]["live_events"], pct=v["cone"].get("live_pct"),
                                                                k_p5_positive=v["cone"]["k_p5_positive"])) for b, v in out.items()})
    except Exception:
        pass
    return res


if __name__ == "__main__":
    import sys
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    for b, v in run()["books"].items(): print(b, "|", v["why"])
