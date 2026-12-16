"""What the fade's OI condition measures (2026-11-02, owner "매우 뛰어난 작업"). RESEARCH ONLY, run by hand: writes
state/lab/oi_units.json and a chronicle line; changes no rule, verdict, freeze or order. Exploratory: not registered before
the result, so it informs a decision, it is not one.

Why: the fade's OI drop is in USD (Binance sum_open_interest_value). A 1h dump of 3 % lowers USD OI 3 % with no position
closed, a 1h pump raises it. Of the engines' 24 liq_fade signals 2026-10-02..11-01 all met the USD drop (< -2 %), 8 met it
in contracts (sum_open_interest), and all 24 were longs. The study runs the registered fade (k 4, OI drop 2 %, 4 bars, lab
engine, Lighter cost) with OI in USD, in contracts, and with no OI condition, by side, on the untouched 2023-10..2025-09
archive (contracts from data/pre/raw metrics) and, for the variants that need no OI, on the backtest year."""
from __future__ import annotations
import glob, json, os, shutil, tempfile, time
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))


def run(sw: str = SW) -> dict:
    from lab import prehist as PH, engine as EN, families as FA, chronicle as CH
    from zoo import evaluate as E
    BL = E.BL; pre = f"{sw}/money/backtest/data/pre"; saved = (BL.CLEAN, BL.START, BL.END)
    z = lambda df: np.zeros(len(df), bool)
    both = lambda df, coin, k=4.0, oi_drop=0.02, H=4: FA.machine(*FA._fade_core(df, k, oi_drop), z(df), z(df), max_bars=H)
    longs = lambda df, coin, k=4.0, oi_drop=0.02, H=4: FA.machine(FA._fade_core(df, k, oi_drop)[0], z(df), z(df), z(df), max_bars=H)
    shorts = lambda df, coin, k=4.0, oi_drop=0.02, H=4: FA.machine(z(df), FA._fade_core(df, k, oi_drop)[1], z(df), z(df), max_bars=H)
    cost = lambda c: (c, E.slip_mult("lighter", c), 0.0)
    tmp = tempfile.mkdtemp(prefix="oi_units_")
    try:
        for coin in BL.COINS:                                       # the same clean frames with OI in contracts
            k = pd.read_pickle(f"{pre}/clean/{coin}_5m.pkl")
            m = pd.concat([pd.read_csv(f) for f in sorted(glob.glob(f"{pre}/raw/{coin}USDT-metrics-*.csv"))])
            m["time"] = pd.to_datetime(m.create_time, utc=True)
            m = m.set_index("time")[["sum_open_interest"]].astype(float); m = m[~m.index.duplicated()].sort_index()
            k["oi"] = m.sum_open_interest.reindex(k.index).ffill(limit=6); k.to_pickle(f"{tmp}/{coin}_5m.pkl")
            shutil.copy(f"{pre}/clean/{coin}_hlfund.pkl", f"{tmp}/{coin}_hlfund.pkl")
        out = {}
        def cell(period, clean, start, end, name, fn, od):
            BL.CLEAN, BL.START, BL.END = clean, start, end; BL._cache.clear()
            t = EN.trades(fn, "15m", dict(k=4.0, oi_drop=od, H=4), {c: BL.load(c, "15m") for c in BL.COINS}, cost)
            en = pd.DatetimeIndex(t.entry); keep = (en >= start) & (en < end); en = en[keep]; bp = t.pnl.values[keep] * 1e4
            q = pd.Series(bp, index=en.tz_convert(None)).groupby(en.tz_convert(None).to_period("Q")).mean().round(1)
            out.setdefault(period, {})[name] = dict(all=PH._stats(bp), events=PH._events(en, bp), quarters={str(k): float(v) for k, v in q.items()})
        P = ("pre_2y", f"{pre}/clean", PH.START, PH.END); C = ("pre_2y", tmp, PH.START, PH.END); Y = ("backtest_year", saved[0], saved[1], saved[2])
        for per, nm, fn, od in ((P, "usd_both", both, 0.02), (P, "usd_long", longs, 0.02), (P, "usd_short", shorts, 0.02),
                                (C, "contracts_long", longs, 0.02), (C, "contracts_short", shorts, 0.02),
                                (P, "no_oi_long", longs, -1e9), (P, "no_oi_short", shorts, -1e9),
                                (Y, "usd_both", both, 0.02), (Y, "usd_long", longs, 0.02), (Y, "no_oi_long", longs, -1e9)):
            cell(per[0], per[1], per[2], per[3], nm, fn, od)
    finally:
        BL.CLEAN, BL.START, BL.END = saved; BL._cache.clear(); shutil.rmtree(tmp, ignore_errors=True)
    s = lambda p, n: out[p][n]["all"]
    out["reading"] = (f"롱 수익은 OI 조건과 무관: 2년 등록 {s('pre_2y', 'usd_both')['mean_bp']:+.1f}bp ({s('pre_2y', 'usd_both')['n']}건) · "
                      f"롱만 OI 없이 {s('pre_2y', 'no_oi_long')['mean_bp']:+.1f}bp ({s('pre_2y', 'no_oi_long')['n']}건) · "
                      f"숏은 어느 OI 정의로도 손실 (달러 {s('pre_2y', 'usd_short')['mean_bp']:+.1f}, 계약 {s('pre_2y', 'contracts_short')['mean_bp']:+.1f}, "
                      f"OI 없이 {s('pre_2y', 'no_oi_short')['mean_bp']:+.1f}bp) · 백테스트 연도 등록 {s('backtest_year', 'usd_both')['mean_bp']:+.1f}bp "
                      f"({s('backtest_year', 'usd_both')['n']}건) vs 롱만 OI 없이 {s('backtest_year', 'no_oi_long')['mean_bp']:+.1f}bp ({s('backtest_year', 'no_oi_long')['n']}건)")
    res = dict(at=time.time(), exploratory=True, **out)
    os.makedirs(f"{sw}/state/lab", exist_ok=True); p = f"{sw}/state/lab/oi_units.json"; t_ = p + ".tmp"
    json.dump(res, open(t_, "w"), ensure_ascii=False, indent=1, default=str); os.replace(t_, p)
    try: CH.append(sw, "study", "fade_oi_units", dict(reading=out["reading"], exploratory=True))
    except Exception: pass   # noqa: BLE001
    return res
