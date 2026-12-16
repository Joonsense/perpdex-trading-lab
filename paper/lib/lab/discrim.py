"""Which fades win? Discriminating features of the 1h-dump long (2026-11-02, owner "더 분별할 수 있는 거?"). RESEARCH ONLY, run
by hand: writes state/lab/discrim.json and a chronicle line; changes no rule, verdict, freeze or order.

Trades: the fade trigger long side with no OI condition (lab.oi_units: the OI drop only filters shorts), k 4, 4 bars, lab
engine, Lighter cost, on three periods: P1 2023-10..2024-09, P2 2024-10..2025-09 (the untouched archive), P3 2025-10..2026-09
(the backtest year). Features at the decision bar, from data up to its close only:
  z           the trigger's 1h move in sigma (more negative = deeper dump)
  taker_sell  1 - taker buy volume / volume over the hour (forced market selling)
  vol_x       the hour's volume / the mean hourly volume of the 30 days before
  recovery    (close - 1h low) / (1h high - 1h low): the bounce already in at the decision
  trend_24h   return over the 24 h before the dump hour;  trend_7d  over the 7 days before it
  breadth     how many of the 6 coins are at z < -3 on the same bar (market-wide vs one coin)
  btc_1h      BTC's 1h return on the same bar
  fund        Hyperliquid hourly funding (in the clean frame) at the decision bar
  oi_ct_1h    OI change over the hour in contracts (P1, P2 only: archive metrics)
  top_ls_1h   change of the top traders' long/short ratio over the hour (P1, P2 only)
Reading, fixed before the first run (this docstring is committed before it): tercile edges from P1 only. A feature
DISCRIMINATES when the mean bp of its best tercile minus its worst tercile has the same sign in every period it exists in
and is >= DIFF_MIN_BP in each, with >= MIN_N trades per tercile per period. Exploratory either way: a discriminating
feature is a candidate to register, not a rule.

Bear-year check (deep(), rule committed before its first run): the "crash day" cell found above (coin z below and BTC 1h
below their P1 lower edges, -5.41 and -2.83 %, edges taken from state/lab/discrim.json, unchanged) on 2021-10..2022-09 and
2022-10..2023-09 (state/lab/deep/clean: LUNA, 3AC, FTX; base coins listed then, SUI not). HOLDS when in each year the
"both" cell's mean is > 0 and >= DIFF_MIN_BP above the "neither" cell's mean, with >= 10 "both" trades."""
from __future__ import annotations
import glob, json, os, time
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
DIFF_MIN_BP, MIN_N = 15.0, 25
PERIODS = {"P1": ("2023-10-01", "2024-10-01"), "P2": ("2024-10-01", "2025-10-01"), "P3": ("2025-10-01", "2026-10-01")}
FEATURES = ("z", "taker_sell", "vol_x", "recovery", "trend_24h", "trend_7d", "breadth", "btc_1h", "fund", "oi_ct_1h", "top_ls_1h")


def _metrics(pre: str, coin: str) -> pd.DataFrame:
    m = pd.concat([pd.read_csv(f) for f in sorted(glob.glob(f"{pre}/raw/{coin}USDT-metrics-*.csv"))])
    m["time"] = pd.to_datetime(m.create_time, utc=True)
    m = m.set_index("time")[["sum_open_interest", "sum_toptrader_long_short_ratio"]].apply(pd.to_numeric, errors="coerce")
    return m[~m.index.duplicated()].sort_index()


def features(frames: dict, metrics: dict | None) -> dict:
    """{coin: DataFrame of features indexed by 15m bar}, decision-bar data only."""
    zs = {}
    for c, df in frames.items():
        r = df.close.pct_change(4); sd = df.close.pct_change().rolling(96 * 30, min_periods=500).std() * 2; zs[c] = r / sd
    Z = pd.DataFrame(zs); breadth = (Z < -3).sum(axis=1)
    btc = frames["BTC"].close.pct_change(4) if "BTC" in frames else None
    out = {}
    for c, df in frames.items():
        v4 = df.volume.rolling(4).sum(); tb4 = df.taker_buy_volume.rolling(4).sum()
        hi4, lo4 = df.high.rolling(4).max(), df.low.rolling(4).min()
        f = pd.DataFrame(dict(z=zs[c], taker_sell=1 - tb4 / v4, vol_x=v4 / v4.shift(4).rolling(96 * 30, min_periods=500).mean(),
                              recovery=(df.close - lo4) / (hi4 - lo4).replace(0, np.nan), trend_24h=df.close.shift(4) / df.close.shift(100) - 1,
                              trend_7d=df.close.shift(4) / df.close.shift(4 + 96 * 7) - 1, breadth=breadth.reindex(df.index),
                              btc_1h=btc.reindex(df.index) if btc is not None else np.nan, fund=df.hlfund_rate), index=df.index)
        if metrics and c in metrics:
            m = metrics[c].reindex(df.index + pd.Timedelta("15min"), method="ffill", tolerance=pd.Timedelta("10min"))   # at the bar close
            m.index = df.index
            f["oi_ct_1h"] = m.sum_open_interest / m.sum_open_interest.shift(4) - 1
            f["top_ls_1h"] = m.sum_toptrader_long_short_ratio - m.sum_toptrader_long_short_ratio.shift(4)
        else:
            f["oi_ct_1h"] = np.nan; f["top_ls_1h"] = np.nan
        out[c] = f
    return out


def trades(sw: str, clean: str, start: str, end: str, with_metrics: bool, coins=None) -> pd.DataFrame:
    from zoo import evaluate as E
    from lab import engine as EN, families as FA
    BL = E.BL; saved = (BL.CLEAN, BL.START, BL.END); pre = f"{sw}/money/backtest/data/pre"
    z = lambda df: np.zeros(len(df), bool)
    longs = lambda df, coin, k=4.0, oi_drop=-1e9, H=4: FA.machine(FA._fade_core(df, k, oi_drop)[0], z(df), z(df), z(df), max_bars=H)
    try:
        st, en = pd.Timestamp(start, tz="UTC"), pd.Timestamp(end, tz="UTC")
        BL.CLEAN, BL.START, BL.END = clean, st, en; BL._cache.clear()
        frames = {c: BL.load(c, "15m") for c in (coins or BL.COINS)}
        t = EN.trades(longs, "15m", dict(k=4.0, oi_drop=-1e9, H=4), frames, lambda c: (c, E.slip_mult("lighter", c), 0.0))
        F = features(frames, {c: _metrics(pre, c) for c in frames} if with_metrics else None)
    finally:
        BL.CLEAN, BL.START, BL.END = saved; BL._cache.clear()
    d = pd.DatetimeIndex(t.decided); keep = (pd.DatetimeIndex(t.entry) >= st) & (pd.DatetimeIndex(t.entry) < en); t = t[keep]; d = d[keep]
    rows = [F[c].loc[x].to_dict() if x in F[c].index else {} for c, x in zip(t.coin, d)]
    return pd.concat([t.reset_index(drop=True).assign(bp=t.pnl.values * 1e4), pd.DataFrame(rows)], axis=1)


def run(sw: str = SW) -> dict:
    pre = f"{sw}/money/backtest/data/pre"
    from zoo import evaluate as E
    T = {"P1": trades(sw, f"{pre}/clean", *PERIODS["P1"], True), "P2": trades(sw, f"{pre}/clean", *PERIODS["P2"], True),
         "P3": trades(sw, E.BL.CLEAN, *PERIODS["P3"], False)}
    res = dict(at=time.time(), exploratory=True, n={p: int(len(t)) for p, t in T.items()},
               mean_bp={p: round(float(t.bp.mean()), 2) for p, t in T.items()}, features={})
    for f in FEATURES:
        x1 = T["P1"][f].dropna()
        if len(x1) < 3 * MIN_N or x1.nunique() < 3: res["features"][f] = dict(status="n/a"); continue
        q = np.quantile(x1, [1 / 3, 2 / 3]); cell = {}
        for p, t in T.items():
            x = t[f]
            if x.notna().sum() < 3 * MIN_N: continue
            b = np.digitize(x, q); ok = x.notna().values
            cell[p] = [dict(n=int(((b == i) & ok).sum()), mean_bp=round(float(t.bp[(b == i) & ok].mean()), 1) if ((b == i) & ok).any() else None,
                            win=round(float((t.bp[(b == i) & ok] > 0).mean()), 3) if ((b == i) & ok).any() else None) for i in range(3)]
        d1 = [c["mean_bp"] for c in cell["P1"]]; hi_, lo_ = int(np.argmax(d1)), int(np.argmin(d1))
        diffs = {p: (c[hi_]["mean_bp"] or 0) - (c[lo_]["mean_bp"] or 0) for p, c in cell.items()}
        enough = all(min(x["n"] for x in c) >= MIN_N for c in cell.values())
        disc = enough and all(v >= DIFF_MIN_BP for v in diffs.values())
        res["features"][f] = dict(edges=[round(float(v), 5) for v in q], best=["low", "mid", "high"][hi_], worst=["low", "mid", "high"][lo_],
                                  terciles=cell, diff_bp={p: round(v, 1) for p, v in diffs.items()}, status="분별" if disc else "아님")
    res["discriminating"] = [f for f, v in res["features"].items() if v.get("status") == "분별"]
    os.makedirs(f"{sw}/state/lab", exist_ok=True); p = f"{sw}/state/lab/discrim.json"; t_ = p + ".tmp"
    json.dump(res, open(t_, "w"), ensure_ascii=False, indent=1, default=str); os.replace(t_, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "fade_discriminators", dict(discriminating=res["discriminating"], n=res["n"], mean_bp=res["mean_bp"],
                                                            diffs={f: v.get("diff_bp") for f, v in res["features"].items()}, exploratory=True))
    except Exception: pass   # noqa: BLE001
    return res


DEEP_YEARS = {"y1": ("2021-10-01", "2022-10-01"), "y2": ("2022-10-01", "2023-10-01")}


def deep(sw: str = SW) -> dict:
    """The crash-day cell on the two bear years (module doc). Writes state/lab/discrim_deep.json and a chronicle line."""
    r = json.load(open(f"{sw}/state/lab/discrim.json")); ez, eb = r["features"]["z"]["edges"][0], r["features"]["btc_1h"]["edges"][0]
    coins = [c for c in ("BTC", "ETH", "SOL", "XRP", "DOGE", "SUI") if os.path.exists(f"{sw}/state/lab/deep/clean/{c}_5m.pkl")]
    out = dict(at=time.time(), edges=dict(z=ez, btc_1h=eb), coins=coins, years={})
    for y, (a, b) in DEEP_YEARS.items():
        t = trades(sw, f"{sw}/state/lab/deep/clean", a, b, False, coins)
        both = (t.z < ez) & (t.btc_1h < eb); nei = ~(t.z < ez) & ~(t.btc_1h < eb)
        m = lambda x: round(float(t.bp[x].mean()), 1) if x.any() else None
        d = pd.DatetimeIndex(t.decided); day = t.bp.groupby(d.strftime("%Y-%m-%d")).sum().sort_values(ascending=False)
        out["years"][y] = dict(n=int(len(t)), mean_bp=round(float(t.bp.mean()), 1), both=dict(n=int(both.sum()), mean_bp=m(both)),
                               z_only=dict(n=int(((t.z < ez) & ~(t.btc_1h < eb)).sum()), mean_bp=m((t.z < ez) & ~(t.btc_1h < eb))),
                               btc_only=dict(n=int((~(t.z < ez) & (t.btc_1h < eb)).sum()), mean_bp=m(~(t.z < ez) & (t.btc_1h < eb))),
                               neither=dict(n=int(nei.sum()), mean_bp=m(nei)), top5_share=round(float(day.iloc[:5].sum() / t.bp.sum()), 2) if t.bp.sum() else None,
                               top_days=[(k, round(float(v))) for k, v in day.iloc[:5].items()])
        Y = out["years"][y]
        Y["holds"] = bool(Y["both"]["n"] >= 10 and (Y["both"]["mean_bp"] or -1) > 0 and (Y["both"]["mean_bp"] or 0) - (Y["neither"]["mean_bp"] or 0) >= DIFF_MIN_BP)
    out["status"] = "하락장에서도 유지" if all(v["holds"] for v in out["years"].values()) else "하락장에서 미달"
    p = f"{sw}/state/lab/discrim_deep.json"; t_ = p + ".tmp"; json.dump(out, open(t_, "w"), ensure_ascii=False, indent=1, default=str); os.replace(t_, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "fade_crash_day_bear_years", {k: out[k] for k in ("status", "edges", "years")})
    except Exception: pass   # noqa: BLE001
    return out
