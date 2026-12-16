"""Signals on 15m bars, the same rules as money/backtest/signals.py (its --oi-source binance mode).

  liq_fade    1h return z < -4 (or > 4) AND 1h OI drop > 2%  -> fade (long after a down cascade, short after an up one)
  oi_squeeze  funding z < -1 (or > 1) AND 4h OI build > 3% AND 4h price against the crowd -> squeeze direction

Every column at bar t uses only data known at the close of bar t: candles <= t, the OI snapshot and funding points
stamped at or before the bar close (asof). Nothing is shifted backwards, so signals on a truncated frame equal the
signals on the full frame at the same bar (tests/test_micro_scalp.py checks this).
"""
from __future__ import annotations
import numpy as np, pandas as pd

BAR = pd.Timedelta("15min")
LIQ = dict(k=4.0, oi_drop=0.02)   # money/backtest/signals.py LIQ (H=4 bars lives in core.STRATS)
SQZ = dict(k=1.0, oi_th=0.03)     # money/backtest/signals.py SQZ (H=8h = 32 bars)
ATR_N = 14


def funding_z(points: pd.Series) -> pd.Series:
    """points: hourly funding rate indexed by settlement time. Same as signals.funding_z: 24-point mean, z over 720 points."""
    a = points.sort_index().rolling(24).mean()
    return (a - a.rolling(720, min_periods=200).mean()) / a.rolling(720, min_periods=200).std()


def asof_close(series: pd.Series, bar_index: pd.DatetimeIndex) -> pd.Series:
    """Value of `series` known at each bar's close: last point with timestamp <= bar open + 15m."""
    s = series.sort_index()
    s = s[~s.index.duplicated(keep="last")]
    closes = bar_index + BAR
    pos = s.index.searchsorted(closes, side="right") - 1
    vals = np.where(pos >= 0, s.values[np.clip(pos, 0, None)], np.nan) if len(s) else np.full(len(bar_index), np.nan)
    return pd.Series(vals, index=bar_index, dtype=float)


def build_frame(candles: pd.DataFrame, oi: pd.Series, fz: pd.Series) -> pd.DataFrame:
    """candles: 15m open/high/low/close indexed by bar open (closed bars only). oi: USD OI snapshots. fz: funding z points."""
    df = candles[[c for c in ("open", "high", "low", "close", "volume") if c in candles]].astype(float).copy()
    df["oi"] = asof_close(oi, df.index)
    df["fz"] = asof_close(fz, df.index)
    return df


def compute(df: pd.DataFrame) -> pd.DataFrame:
    """Adds atr, liq (-1/0/1), sqz (-1/0/1). Rolling windows and positive shifts only."""
    c, h, l = df.close, df.high, df.low
    tr = pd.concat([h - l, (h - c.shift(1)).abs(), (l - c.shift(1)).abs()], axis=1).max(axis=1)
    out = df.copy()
    out["atr"] = tr.rolling(ATR_N).mean()
    r1 = c / c.shift(4) - 1
    sd = c.pct_change().rolling(96 * 30, min_periods=500).std() * 2   # sqrt(4) bars
    z = r1 / sd
    out["z1h"] = z
    doi = df.oi / df.oi.shift(4) - 1
    out["doi1h"] = doi
    long_ = (z < -LIQ["k"]) & (doi < -LIQ["oi_drop"])
    short = (z > LIQ["k"]) & (doi < -LIQ["oi_drop"])
    out["liq"] = np.where(long_, 1, np.where(short, -1, 0))
    doi4 = df.oi / df.oi.shift(16) - 1
    out["doi4h"] = doi4; out["ret4h"] = c / c.shift(16) - 1
    up, dn = c > c.shift(16), c < c.shift(16)
    sl = (df.fz < -SQZ["k"]) & (doi4 > SQZ["oi_th"]) & up
    ss = (df.fz > SQZ["k"]) & (doi4 > SQZ["oi_th"]) & dn
    out["sqz"] = np.where(sl, 1, np.where(ss, -1, 0))
    out = add_cascade(out)
    return out


OI_WAIT_S = 240   # Binance publishes the close's OI snapshot up to ~3 min late (2026-11-01 09:00: BTC +149 s, DOGE +164 s)


def oi_pending(oi: pd.Series, row, close_ts) -> bool:
    """The OI snapshot for this bar's close is not out yet and the price / funding part of a rule already holds, so the bar
    would be judged on the OI of 15 minutes before: the engines read at close +90 s / +75 s and never look at a bar twice.
    Measured: BTC 2026-10-30 00:15 (z -6.4) read OI 1h +1.05% before the 00:30 snapshot, -0.95% after it. That bar is no
    signal either way (needs < -2%); no missed engine trade is known, the wait closes the path."""
    if oi is not None and len(oi) and oi.index.max() >= close_ts: return False
    w = watch_row(row); q = w["oi_squeeze"]; d4 = _f(row.get("doi4h"))   # squeeze: also OI 4h already half way (crowded + price
    return bool(w["liq_fade"]["need"]["move"]                             # turn alone hold on 39% of bars; with it 4.6%, last week)
                or (q["need"]["crowded"] and q["need"]["price_turn"] and d4 is not None and d4 > SQZ["oi_th"] / 2))


def wait_oi(frames: dict, oi: dict, latest, rebuild, fetch, sleep, now_fn, log=print, max_s: float = OI_WAIT_S, every_s: float = 15,
            need=None) -> dict:
    """Refetch OI for the coins oi_pending() names at bar `latest` until it is published or close + max_s; rebuild(c) -> the
    coin's new frame. Returns {coin: seconds after the close it came in, or None if it did not}. need(oi, row, close) picks the
    coins to wait for: by default oi_pending (a rule could fire)."""
    close = latest + BAR; need = need or oi_pending
    todo = {c for c, f in frames.items() if latest in f.index and need(oi.get(c), f.loc[latest], close)}
    out = {}
    if todo: log(f"OI at close not published yet, waiting (rule otherwise met): {sorted(todo)}")
    while todo and (now_fn() - close).total_seconds() < max_s:
        sleep(every_s)
        for c in sorted(todo):
            try: oi[c] = fetch(c)
            except Exception as e: log(f"OI {c} refetch failed: {type(e).__name__}: {e}"); continue   # noqa: BLE001
            if len(oi[c]) and oi[c].index.max() >= close:   # published (need() names only coins waiting on this bar's OI)
                frames[c] = rebuild(c); out[c] = round((now_fn() - close).total_seconds(), 1); todo.discard(c)
                log(f"OI {c} in at close +{out[c]}s")
    for c in todo: out[c] = None; log(f"OI {c} not published by close +{max_s}s: judged on the earlier snapshot")
    return out


def _f(x):
    return None if x is None or pd.isna(x) else float(x)


def watch_row(row) -> dict:
    """What the engine is tracking for one coin at one bar, signal or not: every input of both rules, which conditions
    hold, and how far each rule is from firing (progress 1.0 = all conditions met; the weakest condition sets it)."""
    z, d1, d4, fz, r4 = (_f(row.get(k)) for k in ("z1h", "doi1h", "doi4h", "fz", "ret4h"))
    atr = _f(row.get("atr")); c = _f(row.get("close"))
    liq_side = (1 if z < 0 else -1) if z is not None else 0
    liq_need = dict(move=z is not None and abs(z) >= LIQ["k"], oi_drop=d1 is not None and d1 < -LIQ["oi_drop"])
    liq_prog = min(abs(z) / LIQ["k"] if z is not None else 0.0, max(-(d1 or 0.0), 0.0) / LIQ["oi_drop"], 1.0)
    sqz_side = (1 if fz < 0 else -1) if fz is not None else 0     # squeeze goes against the crowded side
    sqz_need = dict(crowded=fz is not None and abs(fz) > SQZ["k"], oi_build=d4 is not None and d4 > SQZ["oi_th"],
                    price_turn=r4 is not None and sqz_side != 0 and r4 * sqz_side > 0)
    sqz_prog = min(abs(fz) / SQZ["k"] if fz is not None else 0.0, max(d4 or 0.0, 0.0) / SQZ["oi_th"], 1.0 if sqz_need["price_turn"] else 0.0, 1.0)
    return dict(close=c, atr_pct=round(atr / c * 100, 3) if atr and c else None,
                z1h=round(z, 2) if z is not None else None, oi1h_pct=round(d1 * 100, 2) if d1 is not None else None,
                oi4h_pct=round(d4 * 100, 2) if d4 is not None else None, fund_z=round(fz, 2) if fz is not None else None,
                ret4h_pct=round(r4 * 100, 2) if r4 is not None else None,
                liq_fade=dict(side=liq_side, met=sum(liq_need.values()), of=2, need=liq_need, progress=round(liq_prog, 2), signal=int(row.get("liq", 0) or 0)),
                oi_squeeze=dict(side=sqz_side, met=sum(sqz_need.values()), of=3, need=sqz_need, progress=round(sqz_prog, 2), signal=int(row.get("sqz", 0) or 0)))


def add_cascade(out: pd.DataFrame) -> pd.DataFrame:
    """Liquidation-cascade state at each bar (lib/learn/features.py: continuation / exhaustion / absorption / unknown) and
    the inputs it was decided from. Bar data only, nothing after the bar's close."""
    from learn.features import cascade_parts, cascade_state
    p = cascade_parts(out)
    out["cascade"] = cascade_state(out)
    for k in ("recovery", "doi_last", "vol_ratio", "last_share"): out[f"c_{k}"] = p[k].values
    return out


def liq_event(row, coin: str, ts) -> dict | None:
    """The liquidation event behind a liq_fade signal: id, cascade state, the features that decided it, 1h OI change and
    the forced flow it implies (USD OI x drop)."""
    if not row.get("liq"): return None
    f = lambda k: (None if pd.isna(row.get(k)) else round(float(row[k]), 6))
    oi, d = row.get("oi"), row.get("doi1h")
    return dict(event_id=f"{coin}|{ts}", cascade_state=str(row.get("cascade", "unknown")), z1h=f("z1h"), oi_change=f("doi1h"),
                forced_flow_usd=None if pd.isna(oi) or pd.isna(d) else round(float(-d * oi), 0),
                recovery=f("c_recovery"), doi_last=f("c_doi_last"), vol_ratio=f("c_vol_ratio"), last_share=f("c_last_share"))


def bar_signals(row) -> list[tuple[str, int]]:
    s = []
    if row["liq"]: s.append(("liq_fade", int(row["liq"])))
    if row["sqz"]: s.append(("oi_squeeze", int(row["sqz"])))
    if row.get("crash"): s.append(("crash_fade", 1))
    if row.get("crash_b2"): s.append(("crash_fade_b2", 1))
    if row.get("crash4h"): s.append(("crash4h_fade", 1))
    return s


CRASH = dict(k=5.4, btc=0.028)   # lab.families.fade_crash_day: coin z1h < -5.4 while BTC fell more than 2.8 % over the same hour
NO_OI = ("crash_fade", "crash_fade_b2", "crash4h_fade")   # market-dump longs: no OI condition, enter at once (never wait for OI)
CRASH4H = dict(k=5.4, btc=0.05, n=16)   # lab.crash_horizons (pre-registered 1907b85): 4h z < -5.4 while BTC fell > 5 % in 4h, hold 4h
CRASH_B2 = dict(k=5.4, btc=0.020)   # variant (owner 2026-11-02 "최대한 이익"): BTC -2.0 %, its own observed book lighter_crash_b2


def add_crash(frames: dict) -> dict:
    """Adds btc_1h and crash (1 = market crash day long) to every computed frame, from BTC's closes in the same set."""
    b = frames.get("BTC")
    if b is None: return frames
    r = b.close.pct_change(4)
    for c, f in frames.items():
        f["btc_1h"] = r.reindex(f.index)
        f["crash"] = ((f["z1h"] < -CRASH["k"]) & (f["btc_1h"] < -CRASH["btc"])).astype(int)
        f["crash_b2"] = ((f["z1h"] < -CRASH_B2["k"]) & (f["btc_1h"] < -CRASH_B2["btc"])).astype(int)
        crash4h(f, b.close)
    return frames


def crash4h(f: pd.DataFrame, btc_close: pd.Series) -> pd.DataFrame:
    """z4h (16-bar return over the 30-day 15m sd x 4), btc_4h, crash4h (1 = 4-hour market dump long), as lab.crash_horizons."""
    n = CRASH4H["n"]; c = f.close
    f["z4h"] = (c / c.shift(n) - 1) / (c.pct_change().rolling(96 * 30, min_periods=500).std() * np.sqrt(n))
    f["btc_4h"] = btc_close.pct_change(n).reindex(f.index)
    f["crash4h"] = ((f["z4h"] < -CRASH4H["k"]) & (f["btc_4h"] < -CRASH4H["btc"])).astype(int)
    return f
