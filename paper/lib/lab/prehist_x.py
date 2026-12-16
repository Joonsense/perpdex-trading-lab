"""Liquidation fade on the 15 extended coins, on the years before the backtest (2026-10-25, "APR/APY 최적화 ... 초고도화").
RESEARCH ONLY: public data into state/xcoins/pre/clean, results into state/lab/prehist_x.json and a chronicle line; changes no
rule, verdict, observation row, program or order.

Why: the extended coins carry the fade at +49.7 bp out of sample on one year (board row "청산 페이드 · 확장 15코인"), but that
year is the one the rule was tuned on for the base coins and the coins were picked after it. More coins = more signals for
the $100 program (lab.apr_frontier), so whether the edge holds on them before 2025-10 is a dollar question.
Data: the same public sources and format as learn.xcoins (Binance USDT-M 5m klines, daily OI metrics, Binance funding) for
2023-09 .. 2025-09, Hyperliquid hourly funding where HL listed the coin, else the Binance 8 h rate / 8 (share recorded per
coin). A coin listed later has what exists. Cost: learn.xcoins.cost_side (today's measured Lighter spread; the same
10 bp round-trip exclusion). Trades: learn.xcoins.journal (the registered rule) + learn.exits (validated rule and original).
Reading, fixed before the result (chronicle decision xcoins_prehistory_rule, 2026-10-25): as lab.prehist for the base coins.
"""
from __future__ import annotations
import json, os, sys, time
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
PRE_X = f"{SW}/state/xcoins/pre/clean"
MONTHS = [f"{y}-{m:02d}" for y, m in [(2023, 9), (2023, 10), (2023, 11), (2023, 12)] + [(2024, i) for i in range(1, 13)] + [(2025, i) for i in range(1, 10)]]
START, END = pd.Timestamp("2023-10-01", tz="UTC"), pd.Timestamp("2025-10-01", tz="UTC")
YEAR_SPLIT = pd.Timestamp("2024-10-01", tz="UTC")


def coins(sw: str = SW) -> list:
    return list(json.load(open(f"{sw}/state/xcoins/verdict.json")).get("coins") or [])


KL_COLS = ["open_time", "open", "high", "low", "close", "volume", "close_time", "quote_volume", "count", "taker_buy_volume", "taker_buy_quote_volume", "ignore"]


def _named(x: pd.DataFrame) -> pd.DataFrame:
    """One monthly kline file with named columns. Archive files before 2022 have no header row, so read_csv took the first
    bar as the header: put it back as a row (per file, so mixed periods concat cleanly)."""
    if "open_time" in x.columns: return x
    first = pd.DataFrame([list(x.columns)], columns=KL_COLS[: len(x.columns)])
    x = x.copy(); x.columns = KL_COLS[: len(x.columns)]
    return pd.concat([first, x], ignore_index=True)


def fetch(coin: str, pool, out: str = PRE_X, months=None, first_day: str = "2023-09-01", last_day: str = "2025-09-30") -> dict:
    """learn.xcoins.fetch for the earlier period (or months / first_day / last_day); zips read in memory, nothing raw kept."""
    months = months or MONTHS
    from learn import xcoins as XC
    sys.path.insert(0, f"{SW}/money/backtest")
    import fetch_hl as FH
    B, s = XC.B, f"{coin}USDT"
    kl = [x for x in pool.map(XC._csv, [f"{B}/monthly/klines/{s}/5m/{s}-5m-{m}.zip" for m in months]) if x is not None]
    if not kl: return dict(coin=coin, ok=False, why="no klines in the period")
    k = pd.concat([_named(x) for x in kl])
    k["time"] = pd.to_datetime(pd.to_numeric(k.open_time, errors="coerce"), unit="ms", utc=True)
    k = k.dropna(subset=["time"]).set_index("time")[["open", "high", "low", "close", "volume", "quote_volume", "taker_buy_volume"]].astype(float)
    k = k[~k.index.duplicated()].sort_index()
    days = pd.date_range(max(k.index.min().normalize(), pd.Timestamp(first_day, tz="UTC")), pd.Timestamp(last_day, tz="UTC"), freq="D")
    mt = [x for x in pool.map(XC._csv, [f"{B}/daily/metrics/{s}/{s}-metrics-{d:%Y-%m-%d}.zip" for d in days]) if x is not None]
    if mt:
        m = pd.concat(mt); m["time"] = pd.to_datetime(m.create_time, utc=True)
        m = m.set_index("time")[["sum_open_interest_value"]].rename(columns={"sum_open_interest_value": "oi"}).astype(float)
        k["oi"] = m[~m.index.duplicated()].sort_index().oi.reindex(k.index).ffill(limit=6)
    else:
        k["oi"] = float("nan")
    fr = [x for x in pool.map(XC._csv, [f"{B}/monthly/fundingRate/{s}/{s}-fundingRate-{m}.zip" for m in months]) if x is not None]
    hrs = pd.date_range(k.index.min().floor("h"), pd.Timestamp(last_day, tz="UTC") + pd.Timedelta(hours=23), freq="1h")
    bn = pd.Series(np.nan, index=hrs)
    if fr:
        b = pd.concat(fr); b = b[pd.to_numeric(b.calc_time, errors="coerce").notna()]
        b["time"] = pd.to_datetime(b.calc_time.astype("int64"), unit="ms", utc=True).dt.floor("h")
        r = b.set_index("time").last_funding_rate.astype(float); r = r[~r.index.duplicated()].sort_index()
        bn = r.reindex(hrs, method="ffill") / 8
    try: hl = FH.funding(coin, int(hrs[0].timestamp() * 1000), int((pd.Timestamp(last_day, tz="UTC") + pd.Timedelta(days=1)).timestamp() * 1000))
    except Exception: hl = pd.DataFrame(columns=["fundingRate", "premium"])   # noqa: BLE001  (coin not on HL then)
    hf = pd.DataFrame(dict(fundingRate=hl.fundingRate.reindex(hrs) if len(hl) else np.nan, premium=hl.premium.reindex(hrs) if len(hl) else np.nan), index=hrs)
    hl_share = float(hf.fundingRate.notna().mean())
    hf["fundingRate"] = hf.fundingRate.fillna(bn)
    os.makedirs(out, exist_ok=True)
    k.to_pickle(f"{out}/{coin}_5m.pkl"); hf.rename_axis("time").to_pickle(f"{out}/{coin}_hlfund.pkl")
    return dict(coin=coin, ok=True, bars=len(k), first=str(k.index.min()), last=str(k.index.max()), oi_nan=round(float(k.oi.isna().mean()), 3),
                hl_funding_share=round(hl_share, 3))


def loader(out: str = PRE_X):
    from learn import xcoins as XC
    return lambda c, tf="5m": XC.load(c, tf, out=out, start=START - pd.Timedelta(days=30), end=END)


def replay(sw: str, cs: list, load=None, cost_of=None) -> pd.DataFrame:
    """Both exits of the registered fade on the extended coins (journal format plus bp / bars per exit, f_fund)."""
    from learn import xcoins as XC, exits as EX
    j = XC.journal(cs, loader=load, cost_of=cost_of)
    if not len(j): return pd.DataFrame()
    rule = json.load(open(f"{sw}/state/learn/exits.json"))["strategies"][XC.STRAT]["rule"]
    P = EX.paths(j, load or XC.load, 0.0)
    rows = j.loc[P["idx"]]; P["cost"] = 2 * rows.cost_side.values
    rv, kv = EX.evaluate(P, tp=rule["tp"], sl=rule["sl"], T=rule["T"], sig=rule["sig"], be=rule.get("be"), bars=True)
    out = rows[["coin", "decided", "entry", "side", "f_fund"]].copy(); out["atr"] = P["atr"]
    out["bp_validated"], out["bars_validated"] = rv * 1e4, kv
    out["bp_original"], out["bars_original"] = EX.original(P) * 1e4, P["orig"]
    from lab.apr_frontier import stop_exits
    for k, v in stop_exits(P, EX).items(): out[k] = v
    out["cost_bp"] = P["cost"] * 1e4
    for k in ("decided", "entry"): out[k] = pd.DatetimeIndex(out[k])
    return out.reset_index(drop=True)


def trades(sw: str = SW) -> pd.DataFrame:
    """Extended-coin trades over the three apr_frontier years (pre archive + the backtest year)."""
    cs = [c for c in coins(sw) if os.path.exists(f"{PRE_X.replace(SW, sw)}/{c}_5m.pkl")]
    pre = replay(sw, cs, loader(PRE_X.replace(SW, sw)))
    pre = pre[(pre.entry >= START) & (pre.entry < END)] if len(pre) else pre
    return pd.concat([pre, replay(sw, coins(sw))]).sort_values("decided").reset_index(drop=True)


def run(sw: str = SW) -> dict:
    from lab import prehist as PH
    from learn import xcoins as XC
    cs = [c for c in coins(sw) if os.path.exists(f"{PRE_X.replace(SW, sw)}/{c}_5m.pkl")]
    t = replay(sw, cs, loader(PRE_X.replace(SW, sw)))
    t = t[(t.entry >= START) & (t.entry < END)]
    res = dict(at=time.time(), coins=cs, period=[str(START)[:10], str(END)[:10]],
               excluded_cost=[c for c in cs if (XC.cost_side(c) or 1) * 2e4 > XC.MAX_RT_COST_BP])
    out = {}
    for e in ("validated", "original"):
        b = t[f"bp_{e}"].values; y1 = (t.entry < YEAR_SPLIT).values
        out[e] = dict(all=PH._stats(b), year1=PH._stats(b[y1]), year2=PH._stats(b[~y1]), events=PH._events(pd.DatetimeIndex(t.entry), b),
                      fund_neg=PH._stats(b[(t.f_fund == "neg").values]))
    s, a, b = out["validated"]["all"], out["validated"]["year1"], out["validated"]["year2"]
    ok = (s["n"] >= 60 and (s["mean_bp"] or -1) >= 10 and (s["win"] or 0) >= 0.55 and (s["pf"] or 0) >= 1.2 and (s["avg_loss_bp"] or 0) <= (s["avg_win_bp"] or 0)
          and (a["mean_bp"] or -1) > 0 and (b["mean_bp"] or -1) > 0)
    res.update(out, by_coin={c: PH._stats(g.bp_validated.values) for c, g in t.groupby("coin")},
               status="과거에도 유지" if ok else "과거에서 미달",
               why=f"확장 {t.coin.nunique()}코인 2년 {s['n']}건 승률 {(s['win'] or 0):.0%} 거래당 {s['mean_bp']:+.1f}bp PF {s['pf']} 손실/이익 {s['avg_loss_bp']}/{s['avg_win_bp']}bp · "
                   f"1년차 {a['mean_bp']:+.1f}bp ({a['n']}건) · 2년차 {b['mean_bp']:+.1f}bp ({b['n']}건) · 원래 청산 {out['original']['all']['mean_bp']:+.1f}bp")
    p = f"{sw}/state/lab/prehist_x.json"; tmp = p + ".tmp"
    json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1, default=str); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "fade_prehistory_x", {k: res.get(k) for k in ("status", "why", "coins")} | {e: {k: out[e][k] for k in ("all", "year1", "year2", "fund_neg")} for e in out})
    except Exception: pass   # noqa: BLE001
    return res


if __name__ == "__main__":
    sys.path[:0] = [f"{SW}/lib", f"{SW}/money/backtest"]
    from concurrent.futures import ThreadPoolExecutor
    if sys.argv[1:2] == ["fetch"]:
        with ThreadPoolExecutor(8) as pool:
            for c in sys.argv[2:] or coins():
                t0 = time.time()
                try: r = fetch(c, pool)
                except Exception as e: r = dict(coin=c, ok=False, why=f"{type(e).__name__}: {e}"[:200])   # noqa: BLE001
                print(time.strftime("%H:%M:%S"), r, f"{time.time() - t0:.0f}s", flush=True)
    else:
        r = run(); print(r["status"], "·", r["why"])


def plateau(sw: str = SW) -> dict:
    """Chronicle decision fade_x_plateau_rule: lab.prehist.plateau's 27 neighbours on the extended coins (original exit)."""
    import itertools
    from lab import prehist as PH, engine as EN, families as FA
    from learn import xcoins as XC
    ld = loader(PRE_X.replace(SW, sw)); cs = [c for c in coins(sw) if os.path.exists(f"{PRE_X.replace(SW, sw)}/{c}_5m.pkl")]
    cs = [c for c in cs if XC.cost_side(c) is not None and 2 * XC.cost_side(c) * 1e4 <= XC.MAX_RT_COST_BP]
    frames = {c: ld(c, "15m") for c in cs}; cost = lambda c: ("BTC", 0.0, XC.cost_side(c))
    plain = lambda df, coin, k=4.0, oi_drop=0.02, H=4: FA.machine(*FA._fade_core(df, k, oi_drop), np.zeros(len(df), bool), np.zeros(len(df), bool), max_bars=H)
    cells = []
    for k, o, H in itertools.product(PH.PLATEAU["k"], PH.PLATEAU["oi_drop"], PH.PLATEAU["H"]):
        t = EN.trades(plain, "15m", dict(k=k, oi_drop=o, H=H), frames, cost)
        en = pd.DatetimeIndex(t.entry); m = (en >= START) & (en < END); bp = t.pnl.values[m] * 1e4; y1 = en[m] < YEAR_SPLIT
        cells.append(dict(k=k, oi_drop=o, H=H, all=PH._stats(bp), year1=PH._stats(bp[y1]), year2=PH._stats(bp[~y1])))
    reg = next(c for c in cells if (c["k"], c["oi_drop"], c["H"]) == (4.0, 0.02, 4))
    both = [c for c in cells if (c["year1"]["mean_bp"] or -1) > 0 and (c["year2"]["mean_bp"] or -1) > 0]
    med = float(np.median([c["all"]["mean_bp"] or 0 for c in cells]))
    ok = len(both) >= PH.PLATEAU_SHARE * len(cells) and med >= PH.PLATEAU_MEDIAN * (reg["all"]["mean_bp"] or 0)
    res = dict(at=time.time(), cells=cells, registered=reg, both_positive=len(both), n=len(cells), median_bp=round(med, 2), status="고원" if ok else "봉우리",
               why=f"확장 {len(cs)}코인 주변 {len(cells)}개 중 두 해 모두 플러스 {len(both)}개, 거래당 중앙값 {med:+.1f}bp (등록 조합 {reg['all']['mean_bp']:+.1f}bp), 최저 {min(c['all']['mean_bp'] or 0 for c in cells):+.1f}bp")
    p = f"{sw}/state/lab/prehist_x_plateau.json"; tmp = p + ".tmp"; json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1, default=str); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "fade_x_plateau", dict(status=res["status"], why=res["why"]))
    except Exception: pass   # noqa: BLE001
    return res
