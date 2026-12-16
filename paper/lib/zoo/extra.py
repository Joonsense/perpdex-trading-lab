"""Strategies from trading communities and textbooks, added 2026-10-20 with their textbook parameters (no fitting).
Same contract as money/backtest/strategies.py: fn(df, coin, **params) -> target position per bar, decided at the bar close
from bars <= that bar only.

  vol_breakout   Larry Williams volatility breakout (popular in Korean crypto communities as "변동성 돌파"): long when the
                 price crosses day open + k x yesterday's range, flat at the day's last bar. Day = 00:00 UTC (= 09:00 KST).
  ma_cross       moving-average crossover (golden/dead cross), always in the market.
  supertrend     ATR trailing band (Olivier Seban), always in the market.
  macd           MACD line vs signal line (Gerald Appel), always in the market.
  pairs_eth_btc  market-neutral pair: z-score of log(ETH/BTC); short the spread above +k, long below -k, exit at 0.
                 Handled by evaluate_pair (two coins), not by the basket runner.
"""
from __future__ import annotations
import numpy as np, pandas as pd


def vol_breakout(df, coin, k=0.5):
    d = df.index.floor("D")
    o = df.open.groupby(d).transform("first")
    dh = df.high.groupby(d).max(); dl = df.low.groupby(d).min()
    prev_rng = (dh - dl).shift(1).reindex(d).values
    trig = o.values + k * prev_rng
    hit = df.close.values > trig
    step = (df.index[1] - df.index[0]) if len(df) > 1 else pd.Timedelta("1h")
    last = (df.index + step).floor("D") != d          # last bar of the day
    on = pd.Series(hit, index=df.index).groupby(d).cummax().values   # stays long after the first cross until day end
    pos = np.where(on & ~np.asarray(last), 1.0, 0.0)
    return np.where(np.isnan(prev_rng), 0.0, pos)


def ma_cross(df, coin, fast=20, slow=60):
    f, s = df.close.rolling(fast).mean(), df.close.rolling(slow).mean()
    return np.where(f > s, 1.0, np.where(f < s, -1.0, 0.0)) * s.notna().values


def supertrend(df, coin, n=10, mult=3.0):
    h, l, c = df.high.values, df.low.values, df.close.values
    tr = np.maximum(h - l, np.maximum(np.abs(h - np.r_[c[0], c[:-1]]), np.abs(l - np.r_[c[0], c[:-1]])))
    atr = pd.Series(tr).ewm(alpha=1 / n, adjust=False).mean().values
    mid = (h + l) / 2; up, dn = mid + mult * atr, mid - mult * atr
    fu, fd = up.copy(), dn.copy(); trend = np.ones(len(c))
    for i in range(1, len(c)):
        fu[i] = up[i] if (up[i] < fu[i - 1] or c[i - 1] > fu[i - 1]) else fu[i - 1]
        fd[i] = dn[i] if (dn[i] > fd[i - 1] or c[i - 1] < fd[i - 1]) else fd[i - 1]
        trend[i] = 1 if c[i] > fu[i - 1] else (-1 if c[i] < fd[i - 1] else trend[i - 1])
    trend[:n] = 0
    return trend


def macd(df, coin, fast=12, slow=26, sig=9):
    m = df.close.ewm(span=fast, adjust=False).mean() - df.close.ewm(span=slow, adjust=False).mean()
    s = m.ewm(span=sig, adjust=False).mean()
    pos = np.where(m > s, 1.0, -1.0); pos[:slow + sig] = 0.0
    return pos


def pair_positions(eth: pd.Series, btc: pd.Series, window=72, k=2.0):
    """Target on the spread (long ETH / short BTC = +1). Decided at each close from closes <= that bar."""
    sp = np.log(eth / btc); z = ((sp - sp.rolling(window).mean()) / sp.rolling(window).std()).values
    pos = np.zeros(len(z)); p = 0.0
    for i, zi in enumerate(z):
        if np.isnan(zi): pos[i] = 0.0; continue
        if p == 0 and zi > k: p = -1.0
        elif p == 0 and zi < -k: p = 1.0
        elif p > 0 and zi >= 0: p = 0.0
        elif p < 0 and zi <= 0: p = 0.0
        pos[i] = p
    return pd.Series(pos, index=eth.index)


EXTRA = {
    "Volatility breakout (Larry Williams)": (vol_breakout, "1h", dict(k=0.5), "community (KR 변동성 돌파), Williams 'Long-Term Secrets to Short-Term Trading'"),
    "MA crossover 20/60": (ma_cross, "1h", dict(fast=20, slow=60), "textbook trend following"),
    "Supertrend 10x3": (supertrend, "1h", dict(n=10, mult=3.0), "community (TradingView default)"),
    "MACD 12/26/9": (macd, "1h", dict(fast=12, slow=26, sig=9), "Appel, textbook"),
}
PAIR = ("Pairs ETH/BTC z-score", "1h", dict(window=72, k=2.0), "stat-arb textbook (Gatev, Goetzmann, Rouwenhorst 2006)")
