"""Expected value of the market-crash-day fade (2026-11-02, owner "진입했을 때 예상기대값 등 수익 그리고 퀀트"). RESEARCH ONLY,
run by hand or after a rule change: writes state/lab/crash_ev.json and a chronicle line; changes no rule, verdict or order.
publish() copies the summary to config/crash_ev.json, committed: bin/micro_scalp.py reads only that frozen copy for the entry /
exit alerts of book lighter_crash (trading code never reads state/lab, test_lab_is_paper_only_and_not_read_by_trading_code).

The rule (lab.families.fade_crash_day, k 5.4, BTC 2.8 %, 4 bars, long, no OI, Lighter cost, lab engine) on all five years
2021-10..2026-09 (state/lab/deep/clean, money/backtest/data/pre/clean, the backtest year). Reports per trade (n, win, mean,
median, sd, average win / loss, PF, percentiles, worst / best), per coin, per year, events (trades within 3 h = one crash),
the exit comparison (1 h time exit vs ATR stop / target, the reason the book has no stop), and the book's sizing table
(each trade lev x equity, events compounded: CAGR, max drawdown, worst event). Past results, not a promise."""
from __future__ import annotations
import json, os, time
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
PARAMS = dict(k=5.4, btc=0.028, H=4)
EXITS = {"time_1h": {}, "sl2_tp3": dict(sl=2.0, tp=3.0), "sl3": dict(sl=3.0), "sl4": dict(sl=4.0)}
LEVS = (0.25, 0.5, 1.0)
BOOK_LEVS = (0.1, 0.2, 0.25, 0.33, 0.5)
BOOK_LEV = 0.2     # owner 2026-11-02 "합리적인 것으로 추천": 21 coins, 6 open at most -> 0.2 x equity a trade (about quarter Kelly)


def periods(sw: str) -> list:
    from zoo import evaluate as E
    return [("2021-10..22-09", f"{sw}/state/lab/deep/clean", "2021-10-01", "2022-10-01"), ("2022-10..23-09", f"{sw}/state/lab/deep/clean", "2022-10-01", "2023-10-01"),
            ("2023-10..24-09", f"{sw}/money/backtest/data/pre/clean", "2023-10-01", "2024-10-01"), ("2024-10..25-09", f"{sw}/money/backtest/data/pre/clean", "2024-10-01", "2025-10-01"),
            ("2025-10..26-09", E.BL.CLEAN, "2025-10-01", "2026-10-01")]


def trades(sw: str = SW, extra: dict | None = None) -> pd.DataFrame:
    from zoo import evaluate as E
    from lab import engine as EN, families as FA
    BL = E.BL; saved = (BL.CLEAN, BL.START, BL.END); out = []
    try:
        for nm, clean, a, b in periods(sw):
            st, en = pd.Timestamp(a, tz="UTC"), pd.Timestamp(b, tz="UTC"); BL.CLEAN, BL.START, BL.END = clean, st, en; BL._cache.clear()
            fr = {c: BL.load(c, "15m") for c in BL.COINS if os.path.exists(f"{clean}/{c}_5m.pkl")}
            FA.CONTEXT["15m"] = pd.DataFrame({c: f.close for c, f in fr.items()})
            t = EN.trades(FA.fade_crash_day, "15m", dict(PARAMS, **(extra or {})), fr, lambda c: (c, E.slip_mult("lighter", c), 0.0))
            e = pd.DatetimeIndex(t.entry); out.append(t[(e >= st) & (e < en)].assign(period=nm))
    finally:
        BL.CLEAN, BL.START, BL.END = saved; BL._cache.clear(); FA.CONTEXT.pop("15m", None)
    t = pd.concat(out, ignore_index=True); t["bp"] = t.pnl * 1e4
    return t.sort_values("entry").reset_index(drop=True)


def stats(bp) -> dict:
    s = pd.Series(np.asarray(bp, float)); w, l = s[s > 0], -s[s <= 0]
    if not len(s): return dict(n=0)
    return dict(n=int(len(s)), win=round(float((s > 0).mean()), 3), mean_bp=round(float(s.mean()), 1), median_bp=round(float(s.median()), 1),
                sd_bp=round(float(s.std()), 1), avg_win_bp=round(float(w.mean()), 1) if len(w) else None, avg_loss_bp=round(float(l.mean()), 1) if len(l) else None,
                pf=round(float(w.sum() / l.sum()), 2) if l.sum() > 0 else None, p5_bp=round(float(s.quantile(0.05)), 1), p10_bp=round(float(s.quantile(0.1)), 1),
                p90_bp=round(float(s.quantile(0.9)), 1), worst_bp=round(float(s.min()), 1), best_bp=round(float(s.max()), 1),
                t_stat=round(float(s.mean() / (s.std() / np.sqrt(len(s)))), 2) if len(s) > 1 and s.std() > 0 else None)


def x_trades(sw: str = SW) -> pd.DataFrame:
    """The rule on the extended coins (learn.xcoins.COINS under its cost ceiling), the same five years: entry at the decision bar's
    close, out at the close 4 bars later, cost 2 x xcoins.cost_side, one position per coin. The rule was set on the base coins:
    these coins are out of sample for it."""
    from learn import xcoins as XC
    P = [("2021-10..22-09", f"{sw}/state/lab/deep/clean", f"{sw}/state/lab/deep/clean", "2021-10-01", "2022-10-01"),
         ("2022-10..23-09", f"{sw}/state/lab/deep/clean", f"{sw}/state/lab/deep/clean", "2022-10-01", "2023-10-01"),
         ("2023-10..24-09", f"{sw}/state/xcoins/pre/clean", f"{sw}/money/backtest/data/pre/clean", "2023-10-01", "2024-10-01"),
         ("2024-10..25-09", f"{sw}/state/xcoins/pre/clean", f"{sw}/money/backtest/data/pre/clean", "2024-10-01", "2025-10-01"),
         ("2025-10..26-09", f"{sw}/state/xcoins/clean", f"{sw}/money/backtest/data/clean", "2025-10-01", "2026-10-01")]
    k15 = lambda p: pd.read_pickle(p).resample("15min").agg(dict(open="first", high="max", low="min", close="last")).dropna()
    rows = []
    for nm, xd, bd, a, b in P:
        st, en = pd.Timestamp(a, tz="UTC"), pd.Timestamp(b, tz="UTC"); br = k15(f"{bd}/BTC_5m.pkl").close.pct_change(4)
        for c in XC.COINS:
            cs = XC.cost_side(c)
            if not os.path.exists(f"{xd}/{c}_5m.pkl") or cs is None or 2 * cs * 1e4 > XC.MAX_RT_COST_BP: continue
            cl = k15(f"{xd}/{c}_5m.pkl").close; z = cl.pct_change(4) / (cl.pct_change().rolling(2880, min_periods=500).std() * 2)
            last = -10
            for j in np.where(((z < -PARAMS["k"]) & (br.reindex(cl.index) < -PARAMS["btc"])).values)[0]:
                if j <= last + PARAMS["H"] or j + PARAMS["H"] >= len(cl) or not (st <= cl.index[j] < en): continue
                rows.append(dict(period=nm, coin=c, entry=cl.index[j], bp=(cl.iloc[j + PARAMS["H"]] / cl.iloc[j] - 1 - 2 * cs) * 1e4)); last = j
    return pd.DataFrame(rows)


def book_events(t: pd.DataFrame, x: pd.DataFrame, cap: int = 6) -> pd.DataFrame:
    """The trades the book takes: base + extended coins on one clock, events = trades within 3 h, at most `cap` open (one hour each,
    first come). Columns entry, coin, bp, period, ev (event number). Shared by book_sizing and lab.montecarlo."""
    x = x.assign(entry=pd.to_datetime(x.entry, utc=True) + pd.Timedelta("15min"))
    a = pd.concat([t[["entry", "coin", "bp", "period"]], x[["entry", "coin", "bp", "period"]]]).assign(entry=lambda d: pd.to_datetime(d.entry, utc=True))
    a = a.sort_values("entry").reset_index(drop=True); e = a.entry.values
    a["ev"] = np.r_[0, np.cumsum(np.diff(e) > np.timedelta64(3 * 3600, "s"))]
    keep = []
    for _, g in a.groupby("ev"):
        opens = []
        for i, r in g.iterrows():
            opens = [o for o in opens if o > r.entry]
            if len(opens) < cap: keep.append(i); opens.append(r.entry + pd.Timedelta(hours=1))
    return a.loc[keep]


def book_sizing(t: pd.DataFrame, x: pd.DataFrame, cap: int = 6, seed: int = 0) -> dict:
    """The book as it trades: base + extended coins, at most `cap` open (one hour each, first come), each trade lev x equity,
    events (trades within 3 h) compounded. Per lev: CAGR, max DD, worst event, worst year, bootstrap of events (DD median / 5 %,
    chance the 5 years end below the start), and the growth-optimal (Kelly) lev per trade."""
    # one clock: the lab engine's entry is the next bar's open (= the signal bar's close); x_trades labels the signal bar by its
    # open, 15 minutes earlier. Unaligned (before 2026-11-02 19:50 KST), extended trades jumped the queue for the 6 slots and split
    # events: the btc2 variant read CAGR +21.9 % vs +14.5 % that way; aligned: base +14.3 % / max DD -17.1 %, btc2 +17.7 % / -18.1 %
    a = book_events(t, x, cap); r1 = a.groupby("ev").bp.sum().values / 1e4; per = a.groupby("ev").period.first().values
    fs = np.linspace(0.01, 1.5, 150); kelly = float(fs[int(np.argmax([np.mean(np.log1p(np.clip(f * r1, -0.99, None))) for f in fs]))])
    rng, out = np.random.default_rng(seed), {}
    for lev in BOOK_LEVS:
        r = r1 * lev; eq = np.cumprod(1 + r); yr = {p: float(np.prod(1 + r[per == p]) - 1) for p in dict.fromkeys(per)}
        dd, fin = [], []
        for _ in range(2000):
            q = np.cumprod(1 + rng.choice(r1, len(r1)) * lev); dd.append((q / np.maximum.accumulate(q) - 1).min()); fin.append(q[-1])
        out[str(lev)] = dict(cagr=round(float(eq[-1] ** (1 / 5) - 1), 4), max_dd=round(float((eq / np.maximum.accumulate(eq) - 1).min()), 4),
                             worst_event=round(float(r.min()), 4), worst_year=round(min(yr.values()), 4), boot_dd_p50=round(float(np.median(dd)), 4),
                             boot_dd_p5=round(float(np.quantile(dd, 0.05)), 4), p_loss_5y=round(float(np.mean(np.array(fin) < 1)), 3))
    return dict(trades=int(len(a)), events=int(len(r1)), coins_per_event=round(float(a.groupby("ev").size().mean()), 2), cap=cap,
                kelly_lev=round(kelly, 2), by_lev=out)


VARIANTS = {"btc2": dict(btc=0.02)}   # owner 2026-11-02 "최대한 이익, 승률": BTC 1h -2.0 % instead of -2.8 % (more crash days; the
                                     # neighbour scan put it at CAGR +17.7 % vs +14.3 % at 0.2 x (aligned clock), read on the same five years, so it
                                     # runs as its own observed book lighter_crash_b2, never replacing the registered rule)


def variant(sw: str = SW, name: str = "btc2") -> dict:
    """One variant's expectation (base coins, extended coins, the book at BOOK_LEV) merged into config/crash_ev.json variants,
    for the alerts of its book. Same engine, costs and years as run()."""
    extra = VARIANTS[name]; t = trades(sw, extra); saved = dict(PARAMS)
    try: PARAMS.update(extra); x = x_trades(sw)
    finally: PARAMS.clear(); PARAMS.update(saved)
    bs = book_sizing(t, x)
    out = dict(rule=dict(PARAMS, **extra, side="long", oi=None, exit="time 4 bars (1 h)", cost="Lighter"), all=stats(t.bp),
               per_year={p: stats(g.bp) for p, g in t.groupby("period")}, by_coin={c: stats(g.bp) for c, g in t.groupby("coin")},
               extended=dict(all=stats(x.bp), by_coin={c: stats(g.bp) for c, g in x.groupby("coin")}) if len(x) else None,
               book=dict(lev_per_trade=BOOK_LEV, **bs["by_lev"][str(BOOK_LEV)], kelly_lev=bs["kelly_lev"], events=bs["events"]), at=time.time())
    p = f"{sw}/config/crash_ev.json"; c = json.load(open(p)); c.setdefault("variants", {})[name] = out
    tmp = p + ".tmp"; json.dump(c, open(tmp, "w"), ensure_ascii=False, indent=1); os.replace(tmp, p)
    return out


def publish(sw: str = SW) -> dict:
    """state/lab/crash_ev.json -> config/crash_ev.json (the fields the alerts use), to be committed with the reason."""
    r = json.load(open(f"{sw}/state/lab/crash_ev.json"))
    out = dict(_note="Published from lib/lab/crash_ev.py (5 years 2021-10..2026-09, Lighter cost). Past results, not a promise.",
               at=r["at"], rule=r["rule"], all=r["all"], by_coin=r["by_coin"], events=r["events"], sizing=r["sizing"], book=r["book"], book_sizing=r.get("book_sizing"),
               extended=r.get("extended"), variants=(json.load(open(f"{sw}/config/crash_ev.json")).get("variants") if os.path.exists(f"{sw}/config/crash_ev.json") else None))
    p = f"{sw}/config/crash_ev.json"; tmp = p + ".tmp"; json.dump(out, open(tmp, "w"), ensure_ascii=False, indent=1); os.replace(tmp, p)
    return out


def run(sw: str = SW) -> dict:
    t = trades(sw); e = pd.DatetimeIndex(t.entry)
    t["ev"] = np.r_[0, np.cumsum(np.diff(e.values) > np.timedelta64(3 * 3600, "s"))]
    ev = t.groupby("ev").bp.sum()
    sizing = {}
    for lev in LEVS:
        r = ev.values / 1e4 * lev; eq = np.cumprod(1 + r)
        sizing[str(lev)] = dict(cagr=round(float(eq[-1] ** (1 / 5) - 1), 4), max_dd=round(float((eq / np.maximum.accumulate(eq) - 1).min()), 4),
                                worst_event=round(float(r.min()), 4), event_mean=round(float(r.mean()), 4), total_x=round(float(eq[-1]), 2))
    ex = {}
    for k, v in EXITS.items():
        x = t if not v else trades(sw, v)
        ex[k] = dict(all=stats(x.bp), worst_year_mean_bp=round(float(x.groupby("period").bp.mean().min()), 1))
    res = dict(at=time.time(), rule=dict(PARAMS, side="long", oi=None, exit="time 4 bars (1 h)", cost="Lighter"), all=stats(t.bp),
               per_year={p: stats(g.bp) for p, g in t.groupby("period")}, by_coin={c: stats(g.bp) for c, g in t.groupby("coin")},
               events=dict(n=int(len(ev)), per_year=round(len(ev) / 5, 1), coins_per_event=round(float(t.groupby("ev").size().mean()), 2),
                           win=round(float((ev > 0).mean()), 3), mean_bp=round(float(ev.mean()), 1)),
               exits=ex, sizing=sizing, book=dict(name="lighter_crash", lev_per_trade=BOOK_LEV))
    x = x_trades(sw)
    if len(x): res["book_sizing"] = book_sizing(t, x)
    if len(x): res["extended"] = dict(all=stats(x.bp), per_year={p: stats(g.bp) for p, g in x.groupby("period")}, by_coin={c: stats(g.bp) for c, g in x.groupby("coin")})
    os.makedirs(f"{sw}/state/lab", exist_ok=True); p = f"{sw}/state/lab/crash_ev.json"; tmp = p + ".tmp"
    json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1, default=str); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "crash_ev", {k: res[k] for k in ("rule", "all", "events", "sizing")})
    except Exception: pass   # noqa: BLE001
    return res
