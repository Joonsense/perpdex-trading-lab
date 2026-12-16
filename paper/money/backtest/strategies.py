"""14 public crypto intraday strategies. Each fn(df, coin, **params) -> target position per bar (decided at bar close).
All signals use only data available at the bar close (no look-ahead). Grids are intentionally small."""
import numpy as np, pandas as pd
from lib import rsi, atr, session_vwap

def _machine(le, se, lx, sx, max_bars=None, force_flat=None):
    """Generic stateful entry/exit loop. le/se: entry bools; lx/sx: exit bools; force_flat: bars where we must be flat."""
    n = len(le); pos = np.zeros(n); p = 0; age = 0
    ff = np.zeros(n, bool) if force_flat is None else np.asarray(force_flat)
    for i in range(n):
        if p != 0:
            age += 1
            if (p > 0 and lx[i]) or (p < 0 and sx[i]) or (max_bars and age >= max_bars) or ff[i]:
                p = 0
        if p == 0 and not ff[i]:
            if le[i]: p, age = 1, 0
            elif se[i]: p, age = -1, 0
        pos[i] = p
    return pos

def _session(df, anchor):
    """Returns (session_id, minutes_since_open, is_last_bar_of_session, in_session) for anchor utc0 (24h) or ny (09:30-16:00 NY)."""
    idx = df.index
    if anchor == "utc0":
        sid = idx.floor("D"); mins = (idx - sid).total_seconds() / 60
        step = (idx[1] - idx[0]).total_seconds() / 60
        last = mins >= 1440 - step
        return pd.Index(sid), np.asarray(mins), np.asarray(last), np.ones(len(idx), bool)
    loc = idx.tz_convert("America/New_York")
    mins = np.asarray(loc.hour * 60 + loc.minute - 570, float)
    step = (idx[1] - idx[0]).total_seconds() / 60
    ins = (mins >= 0) & (mins < 390) & (loc.weekday < 5)
    last = ins & (mins >= 390 - step)
    return pd.Index(loc.date), mins, last, ins

# 1. Opening Range Breakout (Zarattini & Aziz 2023)
def orb(df, coin, or_min=30, anchor="utc0"):
    sid, mins, last, ins = _session(df, anchor)
    g = pd.Series(sid, index=df.index)
    in_or = ins & (mins < or_min)
    hi = df.high.where(in_or).groupby(g.values).transform("max"); lo = df.low.where(in_or).groupby(g.values).transform("min")
    after = ins & (mins >= or_min)
    c = df.close.values
    le = after & (c > hi.values); se = after & (c < lo.values)
    # one entry per session: block re-entry after first trade
    first = pd.Series(le | se, index=df.index).groupby(g.values).cumsum().values
    le &= first == 1; se &= first == 1
    lx = c < lo.values; sx = c > hi.values
    return _machine(le, se, lx, sx, force_flat=last | ~ins)

# 2. VWAP trend (Zarattini & Aziz, "VWAP: The Holy Grail for Day Trading Systems")
def vwap_trend(df, coin, band=0.0):
    sid, mins, last, ins = _session(df, "utc0")
    v = session_vwap(df).values; c = df.close.values
    warm = mins >= 30
    le = warm & (c > v * (1 + band)); se = warm & (c < v * (1 - band))
    return _machine(le, se, se | (c < v), le | (c > v), force_flat=last)

# 3. VWAP mean reversion (fade large deviations from session VWAP)
def vwap_revert(df, coin, k=2.0):
    sid, mins, last, ins = _session(df, "utc0")
    v = session_vwap(df); dev = df.close / v - 1
    bpd = int(86400 / (df.index[1] - df.index[0]).total_seconds())
    sd = dev.rolling(bpd * 3, min_periods=200).std()
    z = (dev / sd).values; warm = mins >= 60
    le = warm & (z < -k); se = warm & (z > k)
    return _machine(le, se, z >= 0, z <= 0, force_flat=last)

# 4. Bollinger(20) + RSI(14) reversion
def bb_rsi(df, coin, nstd=2.0, max_bars=24):
    c = df.close; m = c.rolling(20).mean(); s = c.rolling(20).std(); r = rsi(c, 14)
    le = ((c < m - nstd * s) & (r < 30)).values; se = ((c > m + nstd * s) & (r > 70)).values
    return _machine(le, se, (c >= m).values, (c <= m).values, max_bars=max_bars)

# 5. Connors RSI(2) with 200-bar trend filter
def rsi2(df, coin, th=10):
    c = df.close; r = rsi(c, 2); s200 = c.rolling(200).mean(); s5 = c.rolling(5).mean()
    le = ((c > s200) & (r < th)).values; se = ((c < s200) & (r > 100 - th)).values
    return _machine(le, se, (c > s5).values | (c < s200).values, (c < s5).values | (c > s200).values)

# 6. Donchian / Turtle breakout
def donchian(df, coin, n=20):
    hi = df.high.rolling(n).max().shift(1); lo = df.low.rolling(n).min().shift(1)
    xh = df.high.rolling(n // 2).max().shift(1); xl = df.low.rolling(n // 2).min().shift(1); c = df.close
    return _machine((c > hi).values, (c < lo).values, (c < xl).values, (c > xh).values)

# 7. Time-series momentum (sign of past L-bar return)
def tsmom(df, coin, L=24):
    r = df.close.pct_change(L)
    return np.sign(r).fillna(0).values

# 8. Session breakout: Asia range (00:00-H UTC) broken during EU/US, flat at 21:00 UTC
def session_breakout(df, coin, range_end=8, buf=0.0):
    idx = df.index; h = idx.hour + idx.minute / 60; d = idx.floor("D")
    in_r = h < range_end
    hi = df.high.where(in_r).groupby(d).transform("max").values; lo = df.low.where(in_r).groupby(d).transform("min").values
    c = df.close.values; act = (h >= range_end) & (h < 21)
    le = act & (c > hi * (1 + buf)); se = act & (c < lo * (1 - buf))
    first = pd.Series(le | se, index=idx).groupby(d).cumsum().values
    le &= first == 1; se &= first == 1
    return _machine(le, se, c < lo, c > hi, force_flat=~act)

# 9. Intraday momentum: first-window return predicts last 30 min (Shen, Urquhart & Wang 2022 / Gao et al. 2018)
def intraday_mom(df, coin, w=30, anchor="utc0"):
    sid, mins, last, ins = _session(df, anchor)
    L = 1440 if anchor == "utc0" else 390
    g = pd.Series(sid, index=df.index).values
    # session open: utc0 = the day's first bar; ny = the first bar at/after 09:30 New York (in-session only, DST via tz_convert in
    # _session). The NY session id is the local calendar date, so the date's first bar (00:00 NY) is NOT the open (audit F10).
    o = (df.open if anchor == "utc0" else df.open.where(ins)).groupby(g).transform("first")
    step = (df.index[1] - df.index[0]).total_seconds() / 60
    at_w = ins & (mins == w - step)
    r1 = pd.Series(np.where(at_w, df.close / o - 1, np.nan), index=df.index).groupby(g).transform("max")  # available after w
    window = ins & (mins >= L - 30 - step) & (mins < L - step)   # decide at close of bar before last 30 min, hold 30 min
    pos = np.where(window, np.sign(r1.fillna(0).values), 0.0)
    return pos

def _fund_z(df, win=24 * 30):
    f = df.hlfund_rate.ffill()
    bars_per_h = 3600 / (df.index[1] - df.index[0]).total_seconds()
    a = f.rolling(int(24 * bars_per_h)).mean()
    return ((a - a.rolling(int(win * bars_per_h), min_periods=200).mean()) / a.rolling(int(win * bars_per_h), min_periods=200).std()).values

# 10. Funding-rate contrarian (or momentum, direction chosen in-sample)
def funding_contra(df, coin, k=2.0, H=24, mode="contrarian"):
    z = _fund_z(df); s = -1 if mode == "contrarian" else 1
    le = (s * z) > k; se = (s * z) < -k
    no = np.zeros(len(z), bool)
    return _machine(le, se, no, no, max_bars=H)

# 11. OI + funding squeeze: crowded side (funding extreme) + OI build-up + price turning against crowd
def oi_squeeze(df, coin, k=1.0, oi_th=0.02, H=24):
    z = _fund_z(df); oi = df.oi.pct_change(4).values; pr = df.close.pct_change(4).values
    le = (z < -k) & (oi > oi_th) & (pr > 0)    # shorts crowded & adding, price up -> short squeeze
    se = (z > k) & (oi > oi_th) & (pr < 0)     # longs crowded & adding, price down -> long squeeze
    no = np.zeros(len(z), bool)
    return _machine(le, se, no, no, max_bars=H)

# 12. Liquidation-cascade fade (proxy: extreme 1h move + OI drop = forced closing)
def liq_fade(df, coin, k=3.0, oi_drop=0.01, H=8):
    bpd = int(86400 / (df.index[1] - df.index[0]).total_seconds())
    r1 = df.close.pct_change(4); sd = df.close.pct_change().rolling(bpd * 30, min_periods=500).std() * 2  # sqrt(4)
    z = (r1 / sd).values; doi = df.oi.pct_change(4).values
    le = (z < -k) & (doi < -oi_drop); se = (z > k) & (doi < -oi_drop)
    no = np.zeros(len(z), bool)
    return _machine(le, se, no, no, max_bars=H)

# 13. Delta-neutral funding carry (short perp + long spot when trailing funding is high)
def funding_carry(df, coin, th_apr=0.10, lookback=72):
    f = df.hlfund_rate.ffill(); a = f.rolling(lookback).mean() * 24 * 365
    le = np.zeros(len(f), bool); se = (a > th_apr).values; sx = (a < th_apr / 2).values
    pos = _machine(le, se, le, sx)
    # hedge leg costs (spot taker fee + same slippage) added per unit turnover; price PnL neutralised in engine
    return pos, ("neutral", 0.0010)   # spot taker 0.07% + ~3bp spot slippage

# 14. Hour-of-day seasonality (QuantPedia: long BTC 21:00-23:00 UTC)
def hour_season(df, coin, start=21, length=2):
    h = df.index.hour
    # decide at close of bar before 'start' => hold bars start..start+length-1
    hold = ((h + 1) % 24 >= start) & ((h + 1) % 24 < start + length)
    return np.where(hold, 1.0, 0.0)

STRATS = {
    "ORB (opening range breakout)": (orb, "5m", [dict(or_min=m, anchor=a) for m in (15, 30, 60) for a in ("utc0", "ny")]),
    "VWAP trend (Holy Grail)": (vwap_trend, None, [dict(band=b, _tf=t) for b in (0.0, 0.002, 0.005) for t in ("5m", "15m")]),
    "VWAP mean reversion": (vwap_revert, "15m", [dict(k=k) for k in (1.5, 2.0, 2.5, 3.0)]),
    "Bollinger+RSI reversion": (bb_rsi, None, [dict(nstd=s, _tf=t) for s in (2.0, 2.5) for t in ("15m", "1h")]),
    "Connors RSI(2)": (rsi2, None, [dict(th=th, _tf=t) for th in (5, 10) for t in ("15m", "1h")]),
    "Donchian/Turtle breakout": (donchian, None, [dict(n=n, _tf=t) for n in (20, 55) for t in ("1h", "4h")]),
    "Time-series momentum": (tsmom, None, [dict(L=L, _tf=t) for L in (6, 24, 72) for t in ("1h", "4h")]),
    "Session breakout (Asia range)": (session_breakout, "5m", [dict(range_end=r, buf=b) for r in (6, 8) for b in (0.0, 0.002)]),
    "Intraday momentum (first→last 30m)": (intraday_mom, "5m", [dict(w=w, anchor=a) for w in (30, 60) for a in ("utc0", "ny")]),
    "Funding-rate contrarian/momentum": (funding_contra, "1h", [dict(k=k, H=H, mode=m) for k in (1.5, 2.0) for H in (8, 24) for m in ("contrarian", "momentum")]),
    "OI+funding squeeze": (oi_squeeze, "1h", [dict(k=k, oi_th=o, H=H) for k in (1.0, 1.5) for o in (0.01, 0.03) for H in (8, 24)]),
    "Liquidation-cascade fade": (liq_fade, "15m", [dict(k=k, oi_drop=o, H=H) for k in (3.0, 4.0) for o in (0.01, 0.02) for H in (4, 16)]),
    "Funding carry (delta-neutral)": (funding_carry, "1h", [dict(th_apr=t) for t in (0.05, 0.10, 0.20)]),
    "Hour-of-day seasonality": (hour_season, "1h", [dict(start=s) for s in (20, 21, 22)]),
}
