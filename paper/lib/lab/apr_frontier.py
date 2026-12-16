"""APR map of the live order program (2026-10-25, "트레이딩 자동시스템 APR/APY 최적화 ... 초고도화"). RESEARCH ONLY: reads the
backtest archives, writes state/lab/apr_frontier.json and a chronicle line; changes no rule, verdict, program or order.

Why: every study so far scored the fade per trade (bp). What the $100 Lighter program earns per year also depends on what
the program can hold: one position per coin, at most max_concurrent at once (config/live_lighter.json), a daily loss stop,
and the exit rule. Three findings point at money the per-trade view does not price: the original 4-bar exit beat the
validated 3 ATR exit on the two untouched years (validated_exit_overfit_prehistory), the 2-slot cap fills on the weaker
first signal of a cascade (live_cap_takes_weaker_fade_trades), and the funding / cluster filters raise the per-trade mean
but cut the count (fade_cluster_confirm_prehistory, forward_watch_prehistory). This puts them in one dollar number.
Trades: the registered fade through the system's own code (learn.journal.build, learn.exits.paths), on three years:
  y1 2023-10..2024-09, y2 2024-10..2025-09 (money/backtest/data/pre, never used to choose anything), y3 2025-10..2026-09
  (the backtest year: params and the validated exit were chosen on it).
Per trade both exits: validated (exits.json rule, learn.exits.evaluate) and original (the strategy's own 4-bar exit,
learn.exits.original), each with its own hold, Lighter cost, HL funding (Binance 8 h / 8 where HL history is missing).
Simulation, one per (exit, filter, cap, notional fraction, seed): $100, entries in time order (same-bar order shuffled by
the seed), a position needs a free slot and its coin not held, notional = fraction x realized equity (compounding), no new
entry on a UTC day once that day's realized loss reaches DAY_STOP of the day's opening equity (the live $1 on $100).
Equity is realized (closed trades); intratrade marks are not in the drawdown.
Information columns (not in the reading): apr_at_dd_ref = 2-year APR scaled to a DD_REF drawdown (linear in the fraction),
vs_park_2y = 2-year APR minus the parking hurdle (learn.apy.hurdle), blended_2y = the trading APR plus the hurdle earned on the
part of the $100 the venue does not need (on_venue = gross / VENUE_LEV + the worst seed's drawdown, an estimate).
Reading, fixed before the result (chronicle decision apr_frontier_rule, 2026-10-25): see READ_* below and the decision text.
Thirty-two configurations are compared after the fact: the result is a ranked map with a paired event bootstrap, not a
selection anyone may apply without owner (exit, cap and filters are the live design)."""
from __future__ import annotations
import json, os, time
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
STRAT = "liquidation_cascade_fade"
YEARS = [("y1", "2023-10-01", "2024-10-01"), ("y2", "2024-10-01", "2025-10-01"), ("y3", "2025-10-01", "2026-10-01")]
BAR = pd.Timedelta(minutes=15)
EXITS = ("validated", "original")
FILTERS = ("none", "c2", "c3", "fund_neg")
CAPS = (2, 3, 4, 6)
FRACS = (0.12, 0.25, 0.5, 1.0)
BASE = ("validated", "none", 2, 0.12)       # the live design (owner 2026-10-22: $12 on $100, 2 at once)
DAY_STOP = 0.01
SEEDS = 20
BOOT = 2000
READ_DD_X, READ_P, LADDER_DD, LADDER_DAY = 1.5, 0.10, 0.15, 0.05
VENUE_LEV = 3.0        # estimate: margin the venue holds per $ of notional is 1 / VENUE_LEV (Lighter allows more; 3x keeps a liquidation far)
DD_REF = 10.0          # information only: 2-year APR scaled to this drawdown (%), linear in the notional fraction (no compounding)
EVENT_GAP = pd.Timedelta(hours=1)


STOP_SL = (3.0, 4.0, 6.0)
FIX_STOP = 0.04             # the live $0.5 cap on $12 is 4.17 %: a 4 % price stop, cost and gaps on top   # chronicle decision tail_stop_rule: the original exit plus a stop only (ATR14 multiples)


def stop_exits(P: dict, EX) -> dict:
    """bp / bars of the original exit with a stop and no take profit, per STOP_SL (column names osl3, osl4, osl6)."""
    out = {}
    for sl in STOP_SL:
        r, k = EX.evaluate(P, tp=None, sl=sl, T=EX.H, sig=True, bars=True)
        out[f"bp_osl{sl:g}"], out[f"bars_osl{sl:g}"] = r * 1e4, k
    Pf = dict(P, atr=np.full(len(P["e"]), FIX_STOP))                       # chronicle decision live_cap_stop_rule: a fixed price stop
    r, k = EX.evaluate(Pf, tp=None, sl=1.0, T=EX.H, sig=True, bars=True)
    out["bp_ofix"], out["bars_ofix"] = r * 1e4, k
    return out


def _replay(sw: str, clean: str | None, start=None, end=None) -> pd.DataFrame:
    """Both exits of the registered fade on one archive (prehist.replay plus hold bars, the original exit and the funding
    bucket at the decision bar)."""
    from zoo import evaluate as E, registry as R
    from learn import journal as J, exits as EX
    BL = E.BL; saved = (BL.CLEAN, BL.START, BL.END)
    try:
        if clean: BL.CLEAN, BL.START, BL.END = clean, start, end
        BL._cache.clear()
        j = J.build({STRAT: R.load()[STRAT]})
        rule = json.load(open(f"{sw}/state/learn/exits.json"))["strategies"][STRAT]["rule"]
        P = EX.paths(j, BL.load, 0.0)
        coins = j.loc[P["idx"], "coin"].values
        P["cost"] = 2 * np.array([BL.SLIPPAGE[c] * E.slip_mult("lighter", c) for c in coins])
        rv, kv = EX.evaluate(P, tp=rule["tp"], sl=rule["sl"], T=rule["T"], sig=rule["sig"], be=rule.get("be"), bars=True)
        ro = EX.original(P)
        out = j.loc[P["idx"], ["coin", "decided", "entry", "side", "f_fund"]].copy(); out["atr"] = P["atr"]
        out["bp_validated"], out["bars_validated"] = rv * 1e4, kv
        out["bp_original"], out["bars_original"] = ro * 1e4, P["orig"]
        for k, v in stop_exits(P, EX).items(): out[k] = v
        out["cost_bp"] = np.broadcast_to(P["cost"], (len(out),)) * 1e4
        for k in ("decided", "entry"): out[k] = pd.DatetimeIndex(out[k])
        return out.reset_index(drop=True)
    finally:
        BL.CLEAN, BL.START, BL.END = saved; BL._cache.clear()


def trades(sw: str = SW) -> pd.DataFrame:
    from lab import prehist as PH
    pre = _replay(sw, f"{PH.PRE.replace(PH.SW, sw)}/clean", PH.START, PH.END)
    pre = pre[(pre.entry >= PH.START) & (pre.entry < PH.END)]
    t = pd.concat([pre, _replay(sw, None)]).sort_values("decided").reset_index(drop=True)
    d = t.decided.values; lo = d - np.timedelta64(int(3 * BAR.total_seconds()), "s")      # this bar and the 3 before: 1 hour, known then
    t["coins_1h"] = [t.coin[(d >= a) & (d <= b)].nunique() for a, b in zip(lo, d)]
    gap = np.r_[False, np.diff(t.entry.values) > np.timedelta64(int(EVENT_GAP.total_seconds()), "s")]
    t["event"] = np.cumsum(gap)
    t["year"] = np.select([t.entry < pd.Timestamp(y[2], tz="UTC") for y in YEARS], [y[0] for y in YEARS], "out")
    return t[t.year != "out"].reset_index(drop=True)


def keep(t: pd.DataFrame, filt: str) -> np.ndarray:
    if filt == "base": return (t.universe == "base").values if "universe" in t else np.ones(len(t), bool)
    if filt.startswith("not_"): return (t.universe != filt[4:]).values
    return dict(none=np.ones(len(t), bool), c2=(t.coins_1h >= 2).values, c3=(t.coins_1h >= 3).values,
                fund_neg=(t.f_fund == "neg").values)[filt]


def simulate(t: pd.DataFrame, exit_: str, filt: str, cap, frac, seed: int, reserve: int = 0, day_stop: float | None = DAY_STOP) -> dict:
    """One path. frac: one notional fraction, or one per trade of t (tiered sizing). Returns taken mask, equity at each year
    boundary, max drawdown and worst day (realized). reserve: extra slots only a funding-negative signal may use (reserved_slot_rule).
    cap may be {sleeve: slots} with a `sleeve` column in t (one account, slots per strategy, still one position per coin)."""
    rng = np.random.default_rng(seed)
    m = keep(t, filt); x = t[m]
    order = np.lexsort((rng.random(len(x)), x.entry.values))
    ent = x.entry.values[order]; ext = ent + (x[f"bars_{exit_}"].values[order] * BAR).astype("timedelta64[ns]")
    bp = x[f"bp_{exit_}"].values[order]; coin = x.coin.values[order]; fr = np.broadcast_to(np.asarray(frac, float), (len(t),))[m][order]
    neg = (x.f_fund.values == "neg")[order]
    sl = x.sleeve.values[order] if isinstance(cap, dict) else np.zeros(len(x), int)
    taken = np.zeros(len(x), bool); eq = 100.0; peak = 100.0; mdd = 0.0; peak_t = None; uw = np.timedelta64(0, "ns")
    open_ = []                                          # (exit time, coin, notional, bp, sleeve)
    day = None; day_open = eq; day_pnl = 0.0; worst_day = 0.0; stopped = set()
    bounds = {y[0]: np.datetime64(pd.Timestamp(y[1], tz="UTC").tz_convert(None)) for y in YEARS}
    eq_at = {}
    def roll(now):
        nonlocal day, day_open, day_pnl, worst_day
        d = now.astype("datetime64[D]")
        if d != day:
            if day is not None: worst_day = min(worst_day, day_pnl / day_open)
            day, day_open, day_pnl = d, eq, 0.0
    def close_until(now):
        nonlocal eq, peak, mdd, day_pnl, peak_t, uw
        open_.sort(key=lambda r: r[0])
        while open_ and open_[0][0] <= now:
            te, _, n, b, _ = open_.pop(0); roll(te)
            pnl = n * b / 1e4; eq += pnl; day_pnl += pnl
            if peak_t is None: peak_t = te
            if eq >= peak: peak, peak_t = eq, te
            else: uw = max(uw, te - peak_t)
            mdd = max(mdd, 1 - eq / peak)
    for i in range(len(ent)):
        now = ent[i].astype("datetime64[ns]").astype("datetime64[ns]")
        close_until(now)
        for k, b in bounds.items():
            if k not in eq_at and now >= b: eq_at[k] = eq
        roll(now)
        if day_stop is not None and day_pnl <= -day_stop * day_open:
            stopped.add(day); continue
        busy = sum(r[4] == sl[i] for r in open_) if isinstance(cap, dict) else len(open_)
        if busy >= (cap[sl[i]] if isinstance(cap, dict) else cap) + (reserve if neg[i] else 0) or any(r[1] == coin[i] for r in open_): continue
        open_.append((ext[i], coin[i], fr[i] * eq, bp[i], sl[i])); taken[i] = True
    close_until(np.datetime64("2100-01-01"))
    if day is not None: worst_day = min(worst_day, day_pnl / day_open)
    eq_at.setdefault("y1", 100.0)
    for k in bounds: eq_at.setdefault(k, eq)
    back = np.empty(len(x), bool); back[order] = taken
    full = np.zeros(len(t), bool); full[np.where(m)[0]] = back
    return dict(taken=full, eq_at=eq_at, end=eq, mdd=mdd, worst_day=worst_day, underwater_days=float(uw / np.timedelta64(1, "D")), stop_days=len(stopped))


def run_config(t: pd.DataFrame, exit_: str, filt: str, cap, frac, reserve: int = 0, day_stop: float | None = DAY_STOP) -> dict:
    sims = [simulate(t, exit_, filt, cap, frac, s, reserve, day_stop) for s in range(SEEDS)]
    names = [y[0] for y in YEARS]
    eq = {k: np.mean([s["eq_at"][k] for s in sims]) for k in names}; end = np.mean([s["end"] for s in sims])
    marks = [eq[k] for k in names] + [end]
    yr = {k: round(float(100 * (marks[i + 1] / marks[i] - 1)), 2) for i, k in enumerate(names)}
    take = np.mean([s["taken"] for s in sims], axis=0)
    bp = t[f"bp_{exit_}"].values
    return dict(exit=exit_, filter=filt, cap=cap, frac=frac if np.ndim(frac) == 0 else "tiered", apr_by_year=yr,
                apr_2y=round(float(100 * ((marks[2] / marks[0]) ** 0.5 - 1)), 2), cagr_3y=round(float(100 * ((end / 100.0) ** (1 / 3) - 1)), 2),
                mdd_pct=round(100 * float(np.mean([s["mdd"] for s in sims])), 2), mdd_worst_seed_pct=round(100 * max(s["mdd"] for s in sims), 2),
                worst_day_pct=round(100 * float(np.min([s["worst_day"] for s in sims])), 2),
                underwater_days=round(float(np.mean([s["underwater_days"] for s in sims])), 1), stop_days=round(float(np.mean([s["stop_days"] for s in sims])), 1),
                taken=round(float(take.sum()), 1), taken_by_year={k: round(float(take[(t.year == k).values].sum()), 1) for k in names},
                mean_bp_taken=round(float((take * bp).sum() / max(take.sum(), 1e-9)), 2),
                _contrib=take * frac * bp / 1e4, _take=take)


def boot_p(t: pd.DataFrame, a: np.ndarray, b: np.ndarray, years=("y1", "y2"), seed: int = 7) -> float:
    """Paired event bootstrap: probability that config a's simple return over `years` is <= config b's (1-hour events)."""
    m = t.year.isin(years).values
    d = pd.Series((a - b)[m]).groupby(t.event.values[m]).sum().values
    if not len(d): return 1.0
    rng = np.random.default_rng(seed)
    s = d[rng.integers(0, len(d), (BOOT, len(d)))].sum(axis=1)
    return round(float((s <= 0).mean()), 4)


TIER_HI = (0.25, 0.5, 1.0)       # chronicle decision apr_tiered_size_rule (2026-10-25, post-hoc idea): funding-negative fades sized up
TIER_CAPS = (2, 3)
TIER_DD, TIER_DAY = 10.0, -5.0


def tiered(t: pd.DataFrame, grid: dict) -> list:
    """Funding-negative fades at TIER_HI x equity, the rest at the base fraction; against the same exit and cap at one size."""
    neg = (t.f_fund == "neg").values; out = []
    for e in EXITS:
        for c in TIER_CAPS:
            one = grid[(e, "none", c, BASE[3])]
            for hi in TIER_HI:
                r = run_config(t, e, "none", c, np.where(neg, hi, BASE[3]))
                p = boot_p(t, r["_contrib"], one["_contrib"])
                ok = dict(apr_2y=r["apr_2y"] > one["apr_2y"], years=sum(r["apr_by_year"][y] > one["apr_by_year"][y] for y in r["apr_by_year"]) >= 2,
                          risk=bool(r["mdd_worst_seed_pct"] <= TIER_DD and r["worst_day_pct"] >= TIER_DAY), boot=p < READ_P)
                out.append(dict({k: v for k, v in r.items() if not k.startswith("_")}, hi=hi, vs=dict(apr_by_year=one["apr_by_year"], apr_2y=one["apr_2y"],
                                mdd_pct=one["mdd_pct"]), p_not_better=p, ok=ok, worth=all(ok.values())))
    return out


X_CONFIGS = (("validated", 2, None), ("original", 3, None), ("validated", 3, 0.5))   # chronicle decision xcoins_prehistory_rule: (exit, cap, funding-negative fraction)


def combined(sw: str, t: pd.DataFrame) -> pd.DataFrame | None:
    """Base-coin trades plus the extended coins' (lab.prehist_x), events and years recomputed. None until fetched."""
    from lab import prehist_x as PX
    try: tx = PX.trades(sw)
    except Exception: return None   # noqa: BLE001
    if not len(tx): return None
    tx = tx.assign(universe="x", coins_1h=0)
    a = pd.concat([t.drop(columns=["event", "year"]).assign(universe="base"), tx]).sort_values("entry").reset_index(drop=True)
    gap = np.r_[False, np.diff(a.entry.values) > np.timedelta64(int(EVENT_GAP.total_seconds()), "s")]
    a["event"] = np.cumsum(gap)
    a["year"] = np.select([a.entry < pd.Timestamp(y[2], tz="UTC") for y in YEARS], [y[0] for y in YEARS], "out")
    return a[(a.year != "out") & (a.entry >= pd.Timestamp(YEARS[0][1], tz="UTC"))].reset_index(drop=True)


def with_x(sw: str, t: pd.DataFrame, a: pd.DataFrame | None = None) -> dict | None:
    """The same program with the extended coins' signals added, against the base coins only, paired on the same events."""
    a = combined(sw, t) if a is None else a
    if a is None: return None
    neg = (a.f_fund == "neg").values; out = []
    for e, c, hi in X_CONFIGS:
        fr = BASE[3] if hi is None else np.where(neg, hi, BASE[3])
        b, x = run_config(a, e, "base", c, fr), run_config(a, e, "none", c, fr)
        p = boot_p(a, x["_contrib"], b["_contrib"])
        ok = dict(apr_2y=x["apr_2y"] > b["apr_2y"], years=sum(x["apr_by_year"][y] > b["apr_by_year"][y] for y in x["apr_by_year"]) >= 2,
                  dd=x["mdd_pct"] <= READ_DD_X * max(b["mdd_pct"], 1e-9), boot=p < READ_P)
        out.append(dict(exit=e, cap=c, hi=hi, base={k: b[k] for k in ("apr_by_year", "apr_2y", "mdd_pct", "worst_day_pct", "taken")},
                        with_x={k: x[k] for k in ("apr_by_year", "apr_2y", "mdd_pct", "mdd_worst_seed_pct", "worst_day_pct", "taken", "mean_bp_taken")},
                        x_taken=round(float(x["_take"][(a.universe == "x").values].sum()), 1), p_not_better=p, ok=ok, worth=all(ok.values())))
    return dict(trades_x={y: int(((a.universe == "x") & (a.year == y)).sum()) for y in [y[0] for y in YEARS]},
                coins_x=sorted(a.coin[a.universe == "x"].unique().tolist()), configs=out)


def tail(a: pd.DataFrame | None, cap: int = 3) -> dict | None:
    """Chronicle decision tail_stop_rule: original exit vs original + stop, base + extended coins, cap 3, 12 %."""
    if a is None: return None
    ref = run_config(a, "original", "none", cap, BASE[3]); rows = []
    for sl in STOP_SL:
        e = f"osl{sl:g}"; r = run_config(a, e, "none", cap, BASE[3])
        ok = dict(day=r["worst_day_pct"] >= ref["worst_day_pct"] + 1.0, dd=bool(r["mdd_worst_seed_pct"] <= ref["mdd_worst_seed_pct"]),
                  apr=r["apr_2y"] >= 0.85 * ref["apr_2y"], years=all(v > 0 for v in r["apr_by_year"].values()))
        rows.append(dict({k: v for k, v in r.items() if not k.startswith("_")}, sl=sl, ok=ok, worth=all(ok.values()),
))
    good = [r for r in rows if r["worth"]]
    best = max(good, key=lambda r: r["apr_2y"]) if good else None
    return dict(ref={k: v for k, v in ref.items() if not k.startswith("_")}, stops=rows, best=best, status="worth_proposing" if best else "not_better",
                why=(f"원래 청산 최악 하루 {ref['worst_day_pct']}% 낙폭 {ref['mdd_worst_seed_pct']}% 2년 {ref['apr_2y']:+.1f}% · "
                     + (f"손절 {best['sl']:g} ATR: 최악 하루 {best['worst_day_pct']}% 낙폭 {best['mdd_worst_seed_pct']}% 2년 {best['apr_2y']:+.1f}%" if best
                        else "어느 손절도 기준(최악 하루 1%p 개선·낙폭 이하·APR 85% 유지·세 해 플러스)을 넘지 못함")))


COST_X = (1.0, 1.5, 2.0)
COST_SCAN = tuple(np.round(np.arange(1.0, 6.01, 0.5), 1))
COST_CONFIGS = (("now", "validated", "base", 2), ("orig3", "original", "base", 3), ("orig3_x", "original", "none", 3))


def cost_stress(a: pd.DataFrame | None, park: float) -> dict | None:
    """Chronicle decision cost_stress_rule: every round trip x m (bp minus the extra cost), the three designs re-simulated."""
    if a is None or "cost_bp" not in a or a.cost_bp.isna().any(): return None
    bpc = [c for c in a.columns if c.startswith("bp_")]
    stress = lambda m: a.assign(**{c: a[c] - (m - 1) * a.cost_bp for c in bpc})
    out = {}
    for name, e, f, c in COST_CONFIGS:
        rows = {}
        for m in sorted(set(COST_X) | set(COST_SCAN)):
            r = run_config(stress(m), e, f, c, BASE[3]); rows[m] = dict(apr_by_year=r["apr_by_year"], apr_2y=r["apr_2y"], mdd_pct=r["mdd_pct"])
        below = [m for m in COST_SCAN if rows[m]["apr_2y"] < park]
        out[name] = dict(exit=e, filter=f, cap=c, by_mult={str(m): rows[m] for m in COST_X}, park_breakeven_x=below[0] if below else None,
                         zero_breakeven_x=next((m for m in COST_SCAN if rows[m]["apr_2y"] <= 0), None))
    m2 = str(COST_X[-1]); rec, now = out["orig3_x"]["by_mult"][m2], out["now"]["by_mult"][m2]
    ok = rec["apr_2y"] > now["apr_2y"] and all(v > 0 for v in rec["apr_by_year"].values())
    return dict(designs=out, status="비용에 견딤" if ok else "비용 민감",
                why=f"비용 {m2}배: 추천(원래 청산·3건·확장) 2년 {rec['apr_2y']:+.1f}% 연 " + "·".join(f"{v:+.1f}" for v in rec["apr_by_year"].values())
                    + f"% vs 지금 설계 {now['apr_2y']:+.1f}% · 예치보다 못해지는 비용 배율 추천 {out['orig3_x']['park_breakeven_x']}·지금 {out['now']['park_breakeven_x']}")


GROSS = (0.24, 0.36, 0.48)
SPLIT_CAPS = (2, 3, 4, 6, 9)
MIN_NOTIONAL = 10.0       # Lighter minimum order ($), at the $100 start


def gross_split(a: pd.DataFrame | None) -> dict | None:
    """Chronicle decision gross_split_rule: the same gross notional over more or fewer slots (original exit, base + extended)."""
    if a is None: return None
    ref_g, ref_c = 0.36, 3; cells = {}; ref = None
    for g in GROSS:
        for c in SPLIT_CAPS:
            r = run_config(a, "original", "none", c, g / c)
            if (g, c) == (ref_g, ref_c): ref = r
            cells[(g, c)] = r
    rows = []
    for (g, c), r in cells.items():
        p = boot_p(a, r["_contrib"], ref["_contrib"])
        q = pd.Series(r["_contrib"], index=pd.DatetimeIndex(a.entry).tz_convert(None).to_period("Q")).groupby(level=0).sum() * 4 * 100
        ok = dict(apr_2y=r["apr_2y"] > ref["apr_2y"], dd=bool(r["mdd_worst_seed_pct"] <= ref["mdd_worst_seed_pct"]), day=bool(r["worst_day_pct"] >= ref["worst_day_pct"]), boot=bool(p < READ_P))
        rows.append(dict({k: v for k, v in r.items() if not k.startswith("_")}, gross=g, feasible=g / c * 100 >= MIN_NOTIONAL, p_not_better=p, ok=ok,
                         worth=g == ref_g and c != ref_c and all(ok.values()) and g / c * 100 >= MIN_NOTIONAL,
                         quarters={str(k): round(float(v), 1) for k, v in q.items()}, quarters_negative=int((q < 0).sum()), quarters_n=int(len(q))))
    good = [r for r in rows if r["worth"]]; best = max(good, key=lambda r: r["apr_2y"]) if good else None
    r0 = next(r for r in rows if (r["gross"], r["cap"]) == (ref_g, ref_c))
    return dict(rows=rows, best=best, status="worth_proposing" if best else "not_better",
                why=f"3건 x 12%: 2년 {r0['apr_2y']:+.1f}% 낙폭 {r0['mdd_worst_seed_pct']}% 최악 하루 {r0['worst_day_pct']}% 손실 회복 최장 {r0['underwater_days']}일 · 음수 분기 {r0['quarters_negative']}/{r0['quarters_n']}"
                    + (f" · 제안 {best['cap']}건 x {best['frac'] * 100:.0f}%: 2년 {best['apr_2y']:+.1f}% 낙폭 {best['mdd_worst_seed_pct']}% 최악 하루 {best['worst_day_pct']}% (이하 확률 {best['p_not_better']:.0%})"
                       if best else " · 같은 gross 를 다르게 나눠 기준(APR·낙폭·최악 하루·재표본)을 모두 넘는 칸 없음"))


def reserved(a: pd.DataFrame | None) -> dict | None:
    """Chronicle decision reserved_slot_rule: general signals up to `cap`, funding-negative ones may use one more slot."""
    if a is None: return None
    rows = []
    for c in (2, 3):
        r, ref = run_config(a, "original", "none", c, BASE[3], reserve=1), run_config(a, "original", "none", c + 1, BASE[3])
        p = boot_p(a, r["_contrib"], ref["_contrib"])
        ok = dict(apr_2y=r["apr_2y"] > ref["apr_2y"], dd=bool(r["mdd_worst_seed_pct"] <= ref["mdd_worst_seed_pct"]), day=bool(r["worst_day_pct"] >= ref["worst_day_pct"]), boot=bool(p < READ_P))
        rows.append(dict(general=c, reserve=1, total=c + 1, rule={k: r[k] for k in ("apr_by_year", "apr_2y", "mdd_worst_seed_pct", "worst_day_pct", "taken", "mean_bp_taken")},
                         ref={k: ref[k] for k in ("apr_by_year", "apr_2y", "mdd_worst_seed_pct", "worst_day_pct", "taken", "mean_bp_taken")}, p_not_better=p, ok=ok, worth=all(ok.values())))
    good = [r for r in rows if r["worth"]]
    return dict(rows=rows, status="worth_proposing" if good else "not_better",
                why=" · ".join(f"일반 {r['general']}+예약 1: 2년 {r['rule']['apr_2y']:+.1f}% 낙폭 {r['rule']['mdd_worst_seed_pct']}% 최악 하루 {r['rule']['worst_day_pct']}% vs 예약 없는 {r['total']}건 "
                               f"{r['ref']['apr_2y']:+.1f}% {r['ref']['mdd_worst_seed_pct']}% {r['ref']['worst_day_pct']}% (이하 확률 {r['p_not_better']:.0%})" for r in rows))


def run(sw: str = SW) -> dict:
    t0 = time.time(); t = trades(sw)
    from learn import apy as AP
    park = AP.hurdle(sw)
    res = dict(at=time.time(), strategy=STRAT, park=park, years={y[0]: [y[1], y[2]] for y in YEARS},
               trades={y: int((t.year == y).sum()) for y in t.year.unique()}, events=int(t.event.nunique()),
               day_stop=DAY_STOP, seeds=SEEDS, configs=[])
    grid = {}
    for e in EXITS:
        for f in FILTERS:
            for c in CAPS:
                for fr in FRACS:
                    grid[(e, f, c, fr)] = run_config(t, e, f, c, fr)
    base = grid[BASE]
    for (e, f, c, fr), r in grid.items():
        if fr != BASE[3]: continue
        ladder = [g for g in (grid[(e, f, c, x)] for x in FRACS) if g["mdd_worst_seed_pct"] <= 100 * LADDER_DD and g["worst_day_pct"] >= -100 * LADDER_DAY]
        top = max(ladder, key=lambda g: g["frac"]) if ladder else None
        better_years = sum(r["apr_by_year"][y] > base["apr_by_year"][y] for y in r["apr_by_year"])
        p = boot_p(t, r["_contrib"], base["_contrib"])                # P(this <= base) over the two untouched years
        ok = dict(apr_2y=r["apr_2y"] > base["apr_2y"], years=better_years >= 2, dd=r["mdd_pct"] <= READ_DD_X * max(base["mdd_pct"], 1e-9),
                  boot=p < READ_P)
        res["configs"].append(dict({k: v for k, v in r.items() if not k.startswith("_")}, better_years=better_years, p_not_better=p, ok=ok,
                                   apr_at_dd_ref=round(r["apr_2y"] * DD_REF / max(r["mdd_pct"], 1e-9), 2), vs_park_2y=round(r["apr_2y"] - park["apy_pct"], 2),
                                   on_venue=(ov := round(min(1.0, c * fr / VENUE_LEV + r["mdd_worst_seed_pct"] / 100), 3)),
                                   blended_2y=round(r["apr_2y"] + park["apy_pct"] * (1 - ov), 2),
                                   worth=all(ok.values()) and (e, f, c) != BASE[:3],
                                   ladder=None if not top else dict(frac=top["frac"], apr_by_year=top["apr_by_year"], cagr_3y=top["cagr_3y"],
                                                                    mdd_worst_seed_pct=top["mdd_worst_seed_pct"], worst_day_pct=top["worst_day_pct"])))
    res["configs"].sort(key=lambda r: -min(r["apr_by_year"].values()))
    res["tiered"] = tiered(t, grid)
    a = combined(sw, t)
    res["with_x"] = with_x(sw, t, a)
    res["tail"] = tail(a)
    res["cost"] = cost_stress(a, park["apy_pct"])
    res["split"] = gross_split(a)
    res["reserved"] = reserved(a)
    res["baseline"] = next(r for r in res["configs"] if (r["exit"], r["filter"], r["cap"]) == BASE[:3])
    good = [r for r in res["configs"] if r["worth"]]
    res.update(status="worth_proposing" if good else "not_better", best=good[0] if good else None, secs=round(time.time() - t0, 1))
    b = res["baseline"]; g = good[0] if good else None
    res["why"] = (f"예치 {park['apy_pct']}%{' (추정)' if park.get('estimate') else ''} 대비 · 지금 설계 연 {b['apr_by_year']['y1']:+.1f}·{b['apr_by_year']['y2']:+.1f}·{b['apr_by_year']['y3']:+.1f}% (2년 {b['apr_2y']:+.1f}%, 낙폭 {b['mdd_pct']}%)"
                  + (f" · 제안 {g['exit']}·{g['filter']}·{g['cap']}건 연 {g['apr_by_year']['y1']:+.1f}·{g['apr_by_year']['y2']:+.1f}·{g['apr_by_year']['y3']:+.1f}% "
                     f"(2년 {g['apr_2y']:+.1f}%, 낙폭 {g['mdd_pct']}%, 기준선 이하 확률 {g['p_not_better']:.0%})" if g else " · 기준(2년 APR·세 해 중 두 해·낙폭·재표본)을 모두 넘는 설정 없음"))
    tw = [r for r in res["tiered"] if r["worth"]]
    res["tiered_best"] = max(tw, key=lambda r: r["apr_2y"]) if tw else None
    if res["tiered_best"]:
        x = res["tiered_best"]
        res["why"] += (f" · 차등 비중(사후 착안) {x['exit']}·{x['cap']}건·펀딩 음수 {int(x['hi'] * 100)}%: 연 " + "·".join(f"{v:+.1f}" for v in x["apr_by_year"].values())
                       + f"% (2년 {x['apr_2y']:+.1f}% vs 단일 {x['vs']['apr_2y']:+.1f}%, 최악 순서 낙폭 {x['mdd_worst_seed_pct']}%, 이하 확률 {x['p_not_better']:.0%})")
    os.makedirs(f"{sw}/state/lab", exist_ok=True)
    p = f"{sw}/state/lab/apr_frontier.json"; tmp = p + ".tmp"
    json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1, default=str); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "apr_frontier", dict(status=res["status"], why=res["why"], trades=res["trades"], events=res["events"],
                                                    baseline={k: b[k] for k in ("apr_by_year", "apr_2y", "mdd_pct", "worst_day_pct", "taken")},
                                                    best=None if not g else {k: g[k] for k in ("exit", "filter", "cap", "apr_by_year", "apr_2y", "mdd_pct", "p_not_better", "ladder")},
                                                    tiered_best=None if not res["tiered_best"] else {k: res["tiered_best"][k] for k in ("exit", "cap", "hi", "apr_by_year", "apr_2y", "mdd_worst_seed_pct", "worst_day_pct", "p_not_better", "vs")}))
    except Exception: pass   # noqa: BLE001
    return res


if __name__ == "__main__":
    import sys
    sys.path[:0] = [f"{SW}/lib", f"{SW}/money/backtest"]
    r = run(SW)
    print(r["status"], "·", r["why"], f"({r['secs']}s)")
    for c in r["configs"][:12]:
        print(f"{c['exit']:9} {c['filter']:8} cap{c['cap']}  연 {c['apr_by_year']}  2y {c['apr_2y']:+.2f}%  dd {c['mdd_pct']}%  day {c['worst_day_pct']}%  "
              f"@dd{DD_REF:.0f} {c['apr_at_dd_ref']:+.1f}%  n {c['taken']:.0f}  {c['mean_bp_taken']:+.1f}bp  p {c['p_not_better']}  {'WORTH' if c['worth'] else ''}  ladder {c['ladder'] and (c['ladder']['frac'], c['ladder']['cagr_3y'])}")
