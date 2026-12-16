"""Liquidation fade on the years before the backtest (2026-10-24, "트레이딩 자동시스템 초고도화"). RESEARCH ONLY: reads public
archive data the system never used, writes state/lab/prehist.json and a chronicle line; changes no rule, verdict or order.

Why: the live verdict waits for 30 trades (~11 independent cascades, lab.verdict_power: a no-edge fade passes it ~21 % of
the time). The same public archive the backtest came from (data.binance.vision: 5m klines, OI metrics, funding) goes back
before 2025-10. 2023-10-01 .. 2025-09-30 is two untouched years: a far larger out-of-sample test of the REGISTERED rule.
Method, fixed before the result (chronicle decision fade_prehistory_rule, 2026-10-24): the registered fade (zoo registry
params, 15m) through the system's own code: learn.journal.build for the trades, learn.exits.paths / evaluate for the
validated exit (exits.json), Lighter cost per coin. money/backtest lib (BL) is pointed at money/backtest/data/pre/clean for
the run and restored after. HL hourly funding where fetched (data/pre/clean/<coin>_hlfund.pkl), else the Binance 8 h rate
spread over its 8 hours. Harness check: the same harness on the original year must reproduce exits.json's validated
in-sample and out-of-sample means (within HARNESS_TOL_BP), else the result is not read.
Reading: "과거에도 유지" when over the two years n >= 60, mean >= 10 bp, win >= 55 %, PF >= 1.2, average loss <= average win,
and each year (2023-10..2024-09, 2024-10..2025-09) has a positive mean; else "과거에서 미달". Event statistics (trades
within 1 hour = one cascade) are reported next to it. Neither result changes the verdict or the freeze."""
from __future__ import annotations
import glob, json, os, time
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
PRE = f"{SW}/money/backtest/data/pre"
STRAT = "liquidation_cascade_fade"
START, END = pd.Timestamp("2023-10-01", tz="UTC"), pd.Timestamp("2025-10-01", tz="UTC")
YEAR_SPLIT = pd.Timestamp("2024-10-01", tz="UTC")
HARNESS_TOL_BP = 1.0
EVENT_GAP = pd.Timedelta(hours=1)


def build(sw: str = SW) -> dict:
    """Raw archive csv -> the clean pickles money/backtest lib.load reads (same columns as prep.py)."""
    import sys
    sys.path.insert(0, f"{sw}/money/backtest")
    import lib as BL
    raw, out = f"{PRE.replace(SW, sw)}/raw", f"{PRE.replace(SW, sw)}/clean"; os.makedirs(out, exist_ok=True); rep = {}
    for coin in BL.COINS:
        s = coin + "USDT"
        k = pd.concat([pd.read_csv(f) for f in sorted(glob.glob(f"{raw}/{s}-5m-*.csv"))])
        k = k[pd.to_numeric(k.open_time, errors="coerce").notna()]                   # some archive months carry a header row
        k["time"] = pd.to_datetime(k.open_time.astype("int64"), unit="ms", utc=True)
        k = k.set_index("time")[["open", "high", "low", "close", "volume", "quote_volume", "taker_buy_volume"]].astype(float)
        k = k[~k.index.duplicated()].sort_index()
        m = pd.concat([pd.read_csv(f) for f in sorted(glob.glob(f"{raw}/{s}-metrics-*.csv"))])
        m["time"] = pd.to_datetime(m.create_time, utc=True)
        m = m.set_index("time")[["sum_open_interest_value"]].rename(columns={"sum_open_interest_value": "oi"}).astype(float)
        k["oi"] = m[~m.index.duplicated()].sort_index().oi.reindex(k.index).ffill(limit=6)
        k.to_pickle(f"{out}/{coin}_5m.pkl")
        if not os.path.exists(f"{out}/{coin}_hlfund.pkl"):                          # HL history not fetched: Binance 8 h rate / 8 per hour
            bf = pd.concat([pd.read_csv(x) for x in sorted(glob.glob(f"{raw}/{s}-fundingRate-*.csv"))])
            bf = bf[pd.to_numeric(bf.calc_time, errors="coerce").notna()]
            bf["time"] = pd.to_datetime(bf.calc_time.astype("int64"), unit="ms", utc=True).dt.floor("h")
            r = bf.set_index("time").last_funding_rate.astype(float); r = r[~r.index.duplicated()].sort_index()
            hrs = pd.date_range(r.index[0], r.index[-1] + pd.Timedelta(hours=7), freq="1h", tz="UTC")
            pd.DataFrame(dict(fundingRate=r.reindex(hrs, method="ffill") / 8, premium=np.nan), index=hrs).rename_axis("time").to_pickle(f"{out}/{coin}_hlfund.pkl")
            rep[coin] = "binance_funding"
        rep.setdefault(coin, "hl_funding")
        rep[coin] = dict(funding=rep[coin], bars=int(len(k)), first=str(k.index[0]), last=str(k.index[-1]), oi_nan=round(float(k.oi.isna().mean()), 4))
    return rep


def _stats(x: np.ndarray) -> dict:
    x = np.asarray(x, float); w, l = x[x > 0], -x[x <= 0]
    return dict(n=int(len(x)), win=round(float((x > 0).mean()), 4) if len(x) else None, mean_bp=round(float(x.mean()), 2) if len(x) else None,
                sum_bp=round(float(x.sum()), 1), pf=round(float(w.sum() / l.sum()), 3) if l.sum() > 0 else None,
                avg_win_bp=round(float(w.mean()), 2) if len(w) else None, avg_loss_bp=round(float(l.mean()), 2) if len(l) else None)


def _events(entry: pd.DatetimeIndex, bp: np.ndarray) -> dict:
    o = np.argsort(entry.values); t = entry.values[o]; x = bp[o]
    ev = np.r_[0, np.cumsum(np.diff(t) > np.timedelta64(int(EVENT_GAP.total_seconds()), "s"))] if len(t) else np.array([], int)
    sums = pd.Series(x).groupby(ev).sum().values if len(t) else np.array([])
    return dict(n_events=int(len(sums)), trades_per_event=round(len(x) / max(len(sums), 1), 2), event=_stats(sums))


def replay(sw: str, clean: str | None, start=None, end=None) -> pd.DataFrame:
    """Trades of the registered fade with the validated exit, through the system's own journal + exits code. clean / start /
    end repoint money/backtest lib for the call (None = its own year)."""
    from zoo import evaluate as E, registry as R
    from learn import journal as J, exits as EX
    BL = E.BL; saved = (BL.CLEAN, BL.START, BL.END)
    try:
        if clean: BL.CLEAN, BL.START, BL.END = clean, start, end
        BL._cache.clear()
        spec = R.load()[STRAT]; j = J.build({STRAT: spec})
        rule = json.load(open(f"{sw}/state/learn/exits.json"))["strategies"][STRAT]["rule"]
        P = EX.paths(j, BL.load, 0.0)
        coins = j.loc[P["idx"], "coin"].values
        P["cost"] = 2 * np.array([BL.SLIPPAGE[c] * E.slip_mult("lighter", c) for c in coins])
        ret = EX.evaluate(P, tp=rule["tp"], sl=rule["sl"], T=rule["T"], sig=rule["sig"], be=rule.get("be"))
        out = j.loc[P["idx"], ["coin", "entry", "side"]].assign(bp=ret * 1e4)
        out["entry"] = pd.DatetimeIndex(out.entry)
        return out.reset_index(drop=True)
    finally:
        BL.CLEAN, BL.START, BL.END = saved; BL._cache.clear()


def run(sw: str = SW) -> dict:
    from zoo import evaluate as E
    split = pd.Timestamp(E.BL.SPLIT); split = split.tz_localize("UTC") if split.tzinfo is None else split
    ex = json.load(open(f"{sw}/state/learn/exits.json"))["strategies"][STRAT]
    own = replay(sw, None)
    ref = dict(is_=(ex.get("is_") or {}).get("mean_bp"), oos=(ex.get("oos") or {}).get("mean_bp"))
    got = dict(is_=round(float(own.bp[own.entry < split].mean()), 2), oos=round(float(own.bp[own.entry >= split].mean()), 2))
    harness_ok = all(ref[k] is not None and abs(ref[k] - got[k]) <= HARNESS_TOL_BP for k in ref)
    res = dict(at=time.time(), strategy=STRAT, period=[str(START)[:10], str(END)[:10]], harness=dict(exits_json=ref, replay=got, ok=harness_ok))
    if not harness_ok:
        res.update(status="harness_mismatch", why=f"재현 검사 실패: exits.json {ref} vs 재생 {got}")
    else:
        t = replay(sw, f"{PRE.replace(SW, sw)}/clean", START, END)
        t = t[(t.entry >= START) & (t.entry < END)]
        y1, y2 = t[t.entry < YEAR_SPLIT], t[t.entry >= YEAR_SPLIT]
        s, a, b = _stats(t.bp.values), _stats(y1.bp.values), _stats(y2.bp.values)
        ok = (s["n"] >= 60 and s["mean_bp"] >= 10 and s["win"] >= 0.55 and (s["pf"] or 0) >= 1.2 and (s["avg_loss_bp"] or 0) <= (s["avg_win_bp"] or 0)
              and (a["mean_bp"] or -1) > 0 and (b["mean_bp"] or -1) > 0)
        res.update(all=s, year1=a, year2=b, events=_events(pd.DatetimeIndex(t.entry), t.bp.values),
                   by_coin={c: _stats(g.bp.values) for c, g in t.groupby("coin")},
                   by_quarter={str(q): _stats(g.bp.values) for q, g in t.groupby(pd.DatetimeIndex(t.entry).tz_convert(None).to_period("Q"))},
                   status="과거에도 유지" if ok else "과거에서 미달",
                   why=f"2년 {s['n']}건 승률 {s['win']:.0%} 거래당 {s['mean_bp']:+.1f}bp PF {s['pf']} 손실/이익 {s['avg_loss_bp']}/{s['avg_win_bp']}bp · "
                       f"1년차 {a['mean_bp']:+.1f}bp ({a['n']}건) · 2년차 {b['mean_bp']:+.1f}bp ({b['n']}건)")
    os.makedirs(f"{sw}/state/lab", exist_ok=True)
    p = f"{sw}/state/lab/prehist.json"; tmp = p + ".tmp"; json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1, default=str); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "fade_prehistory", {k: res.get(k) for k in ("status", "why", "harness", "all", "year1", "year2", "events")})
    except Exception: pass   # noqa: BLE001
    return res


def _pass(s: dict, c: dict) -> bool:
    return bool(s["n"] and s["mean_bp"] >= c["mean_bp_min"] and s["win"] >= c["win_min"] and (s["pf"] or 0) >= c["pf_min"])


def forward(sw: str = SW) -> dict:
    """The forward-watch hypotheses (config/forward_watch.json, registered params) on the same untouched years, through the lab
    engine (lab.engine.trades: Lighter cost, exact entry-to-exit ratio). Reading fixed before the result (chronicle decision
    forward_watch_prehistory_rule): each hypothesis's registered mean / win / PF criteria over the two years and a positive
    mean in each year; fade_fund_neg must also beat the unfiltered fade (same engine, same params) in both years."""
    from zoo import evaluate as E
    from lab import engine as EN, families as FA
    BL = E.BL; saved = (BL.CLEAN, BL.START, BL.END); ctx = (dict(FA.CONTEXT), dict(FA.CONTEXT_OI))
    watch = json.load(open(f"{sw}/config/forward_watch.json"))["watch"]; out = {}
    plain = lambda df, coin, k=4.0, oi_drop=0.02, H=4: FA.machine(*FA._fade_core(df, k, oi_drop), np.zeros(len(df), bool), np.zeros(len(df), bool), max_bars=H)
    try:
        BL.CLEAN, BL.START, BL.END = f"{PRE.replace(SW, sw)}/clean", START, END; BL._cache.clear()
        cost = lambda c: (c, E.slip_mult("lighter", c), 0.0)
        frames = {}
        for key, w in list(watch.items()) + [("fade_plain", dict(params=watch["fade_fund_neg"]["params"], tf="15m"))]:
            tf = w["tf"]
            if tf not in frames:
                frames[tf] = {c: BL.load(c, tf) for c in BL.COINS}
                FA.CONTEXT[tf] = pd.DataFrame({c: f.close for c, f in frames[tf].items()}); FA.CONTEXT_OI[tf] = pd.DataFrame({c: f.oi for c, f in frames[tf].items()})
            fn = plain if key == "fade_plain" else FA.FAMILIES[key][0]
            t = EN.trades(fn, tf, w["params"], frames[tf], cost)
            t = t[(pd.DatetimeIndex(t.entry) >= START) & (pd.DatetimeIndex(t.entry) < END)] if len(t) else t
            en = pd.DatetimeIndex(t.entry) if len(t) else pd.DatetimeIndex([])
            bp = t.pnl.values * 1e4 if len(t) else np.array([])
            r = dict(params=w["params"], tf=tf, all=_stats(bp), year1=_stats(bp[en < YEAR_SPLIT]), year2=_stats(bp[en >= YEAR_SPLIT]), events=_events(en, bp))
            if key != "fade_plain":
                c = w["criteria"]; ok = _pass(r["all"], c) and (r["year1"]["mean_bp"] or -1) > 0 and (r["year2"]["mean_bp"] or -1) > 0
                r.update(criteria={k: c[k] for k in ("mean_bp_min", "win_min", "pf_min")}, status="과거에도 유지" if ok else "과거에서 미달")
            out[key] = r
        f, p = out["fade_fund_neg"], out["fade_plain"]
        f["filter"] = "필터 유효" if all((f[y]["mean_bp"] or -1e9) > (p[y]["mean_bp"] or 1e9) for y in ("year1", "year2")) else "필터 효과 없음"
    finally:
        BL.CLEAN, BL.START, BL.END = saved; BL._cache.clear()
        FA.CONTEXT.clear(); FA.CONTEXT.update(ctx[0]); FA.CONTEXT_OI.clear(); FA.CONTEXT_OI.update(ctx[1])
    p = f"{sw}/state/lab/prehist_forward.json"; tmp = p + ".tmp"; json.dump(dict(at=time.time(), watch=out), open(tmp, "w"), ensure_ascii=False, indent=1, default=str); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "forward_watch_prehistory", {k: {x: v.get(x) for x in ("status", "filter", "all", "year1", "year2")} for k, v in out.items()})
    except Exception: pass   # noqa: BLE001
    return out


PLATEAU = dict(k=(3.5, 4.0, 4.5), oi_drop=(0.015, 0.02, 0.025), H=(3, 4, 5))
PLATEAU_SHARE, PLATEAU_MEDIAN = 0.8, 0.5


def plateau(sw: str = SW) -> dict:
    """Chronicle decision fade_plateau_rule: the 27 neighbours of the registered fade on the untouched years (original exit,
    lab engine). Not a selection: only whether the registered point sits on a plateau."""
    import itertools
    from zoo import evaluate as E
    from lab import engine as EN, families as FA
    BL = E.BL; saved = (BL.CLEAN, BL.START, BL.END)
    plain = lambda df, coin, k=4.0, oi_drop=0.02, H=4: FA.machine(*FA._fade_core(df, k, oi_drop), np.zeros(len(df), bool), np.zeros(len(df), bool), max_bars=H)
    cells = []
    try:
        BL.CLEAN, BL.START, BL.END = f"{PRE.replace(SW, sw)}/clean", START, END; BL._cache.clear()
        frames = {c: BL.load(c, "15m") for c in BL.COINS}; cost = lambda c: (c, E.slip_mult("lighter", c), 0.0)
        for k, o, H in itertools.product(PLATEAU["k"], PLATEAU["oi_drop"], PLATEAU["H"]):
            t = EN.trades(plain, "15m", dict(k=k, oi_drop=o, H=H), frames, cost)
            en = pd.DatetimeIndex(t.entry); m = (en >= START) & (en < END); bp = t.pnl.values[m] * 1e4; y1 = en[m] < YEAR_SPLIT
            cells.append(dict(k=k, oi_drop=o, H=H, all=_stats(bp), year1=_stats(bp[y1]), year2=_stats(bp[~y1])))
    finally:
        BL.CLEAN, BL.START, BL.END = saved; BL._cache.clear()
    reg = next(c for c in cells if (c["k"], c["oi_drop"], c["H"]) == (4.0, 0.02, 4))
    both = [c for c in cells if (c["year1"]["mean_bp"] or -1) > 0 and (c["year2"]["mean_bp"] or -1) > 0]
    med = float(np.median([c["all"]["mean_bp"] or 0 for c in cells]))
    ok = len(both) >= PLATEAU_SHARE * len(cells) and med >= PLATEAU_MEDIAN * (reg["all"]["mean_bp"] or 0)
    res = dict(at=time.time(), cells=cells, registered=reg, both_positive=len(both), n=len(cells), median_bp=round(med, 2), status="고원" if ok else "봉우리",
               why=f"주변 {len(cells)}개 중 두 해 모두 플러스 {len(both)}개, 거래당 중앙값 {med:+.1f}bp (등록 조합 {reg['all']['mean_bp']:+.1f}bp), 최저 {min(c['all']['mean_bp'] or 0 for c in cells):+.1f}bp")
    p = f"{sw}/state/lab/prehist_plateau.json"; tmp = p + ".tmp"; json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1, default=str); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "fade_plateau", dict(status=res["status"], why=res["why"]))
    except Exception: pass   # noqa: BLE001
    return res


SQ_PLATEAU = dict(k=(0.75, 1.0, 1.25), oi_th=(0.02, 0.03, 0.04), H=(6, 8, 12))


def squeeze_plateau(sw: str = SW) -> dict:
    """Chronicle decision squeeze_plateau_rule: the 27 neighbours of the registered oi_funding_squeeze (zoo registry function)."""
    import itertools
    from zoo import evaluate as E, registry as R
    from lab import engine as EN
    BL = E.BL; saved = (BL.CLEAN, BL.START, BL.END); spec = R.load()["oi_funding_squeeze"]; cells = []
    try:
        BL.CLEAN, BL.START, BL.END = f"{PRE.replace(SW, sw)}/clean", START, END; BL._cache.clear()
        frames = {c: BL.load(c, spec["tf"]) for c in BL.COINS}; cost = lambda c: (c, E.slip_mult("lighter", c), 0.0)
        for k, o, H in itertools.product(SQ_PLATEAU["k"], SQ_PLATEAU["oi_th"], SQ_PLATEAU["H"]):
            t = EN.trades(spec["fn"], spec["tf"], dict(k=k, oi_th=o, H=H), frames, cost)
            en = pd.DatetimeIndex(t.entry); m = (en >= START) & (en < END); bp = t.pnl.values[m] * 1e4; y1 = en[m] < YEAR_SPLIT
            cells.append(dict(k=k, oi_th=o, H=H, all=_stats(bp), year1=_stats(bp[y1]), year2=_stats(bp[~y1])))
    finally:
        BL.CLEAN, BL.START, BL.END = saved; BL._cache.clear()
    reg = next(c for c in cells if (c["k"], c["oi_th"], c["H"]) == (spec["params"]["k"], spec["params"]["oi_th"], spec["params"]["H"]))
    both = [c for c in cells if (c["year1"]["mean_bp"] or -1) > 0 and (c["year2"]["mean_bp"] or -1) > 0]
    med = float(np.median([c["all"]["mean_bp"] or 0 for c in cells]))
    ok = len(both) >= PLATEAU_SHARE * len(cells) and med >= PLATEAU_MEDIAN * (reg["all"]["mean_bp"] or 0)
    res = dict(at=time.time(), cells=cells, registered=reg, both_positive=len(both), n=len(cells), median_bp=round(med, 2), status="고원" if ok else "봉우리",
               why=f"주변 {len(cells)}개 중 두 해 모두 플러스 {len(both)}개, 거래당 중앙값 {med:+.1f}bp (등록 조합 {reg['all']['mean_bp']:+.1f}bp), 최저 {min(c['all']['mean_bp'] or 0 for c in cells):+.1f}bp")
    p = f"{sw}/state/lab/prehist_squeeze_plateau.json"; tmp = p + ".tmp"; json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1, default=str); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "squeeze_plateau", dict(status=res["status"], why=res["why"]))
    except Exception: pass   # noqa: BLE001
    return res
