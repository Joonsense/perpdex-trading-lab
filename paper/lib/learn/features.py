"""Market snapshot at a decision bar: the same function reads backtest data (money/backtest lib.load) and live frames
(lib/zoo/live.frame), so a pattern learned in the backtest is checked against exactly the same buckets live.

Buckets use fixed, human-readable thresholds (no fitted cut points, nothing learned from the future):
  vol      24h realized volatility as a percentile of the trailing 30 days: low < 33% <= mid < 67% <= high
  trend7   7-day return: down < -3% <= flat <= +3% < up
  day1     24h return:   drop < -2% <= calm <= +2% < pump
  fund     HL hourly funding: neg < 0 <= norm <= 0.0025%/h < hot      (0.00125%/h = the 0.01%/8h baseline)
  oi4      4h open-interest change: out < -1% <= flat <= +1% < in   (na when the venue has no OI)
  session  UTC hour: asia 0-8, europe 8-13, us 13-21, late 21-24
  week     weekday / weekend
  cascade  state of the last hour's forced move (liquidation-cascade proxy, bar data only; Codex review 2026-10-21):
           direction = sign of the 1h return; on the decision bar:
             continuation  close in the worst 25% of the bar's range AND OI still falling > 0.5% in that bar
             exhaustion    close recovered >= 50% of the bar's range AND quote volume >= 3x its 30-day median
             absorption    the bar made < 25% of the hour's move AND OI flat (|change| < 0.3%) in that bar
             unknown       otherwise (also when OI or volume is missing)
           Thresholds are fixed before looking at results; the learner keeps a cascade filter only if it holds out of sample.
"""
from __future__ import annotations
import numpy as np, pandas as pd

LIVE = False
FEATURES = ("vol", "trend7", "day1", "fund", "oi4", "session", "week", "cascade")


def _bars_per_day(df):
    dt = (df.index[1] - df.index[0]).total_seconds() if len(df) > 1 else 300
    return max(int(round(86400 / dt)), 1)


def frame_features(df: pd.DataFrame) -> pd.DataFrame:
    """One row of buckets per bar (as known at that bar's close)."""
    d = _bars_per_day(df); c = df.close
    r = c.pct_change()
    v = r.rolling(d, min_periods=max(d // 2, 2)).std()
    vp = v.rolling(30 * d, min_periods=5 * d).rank(pct=True)
    t7 = c / c.shift(7 * d) - 1; t1 = c / c.shift(d) - 1
    f = df["hlfund_rate"] if "hlfund_rate" in df else pd.Series(np.nan, index=df.index)
    oi = df["oi"] if "oi" in df else pd.Series(np.nan, index=df.index)
    o4 = oi / oi.shift(max(d // 6, 1)) - 1
    h = df.index.hour
    out = pd.DataFrame(index=df.index)
    out["vol"] = np.select([vp < 1 / 3, vp < 2 / 3, vp >= 2 / 3], ["low", "mid", "high"], "na")
    out["trend7"] = np.select([t7 < -0.03, t7 <= 0.03, t7 > 0.03], ["down", "flat", "up"], "na")
    out["day1"] = np.select([t1 < -0.02, t1 <= 0.02, t1 > 0.02], ["drop", "calm", "pump"], "na")
    out["fund"] = np.select([f < 0, f <= 2.5e-5, f > 2.5e-5], ["neg", "norm", "hot"], "na")
    out["oi4"] = np.select([o4 < -0.01, o4 <= 0.01, o4 > 0.01], ["out", "flat", "in"], "na")
    out["session"] = np.select([h < 8, h < 13, h < 21], ["asia", "europe", "us"], "late")
    out["week"] = np.where(df.index.dayofweek >= 5, "weekend", "weekday")
    out["cascade"] = cascade_state(df)
    return out


def cascade_parts(df: pd.DataFrame) -> pd.DataFrame:
    """Per-bar inputs of the cascade state (all known at the bar's close)."""
    d = _bars_per_day(df); h = max(d // 24, 1); c = df.close
    r1h = c / c.shift(h) - 1; rl = c.pct_change()
    rng = (df.high - df.low).replace(0, np.nan)
    pos = (c - df.low) / rng
    rec = np.where(r1h < 0, pos, 1 - pos)                      # recovery off the extreme in the cascade direction
    oi = df["oi"] if "oi" in df else pd.Series(np.nan, index=df.index)
    qv = df["quote_volume"] if "quote_volume" in df and df["quote_volume"].notna().any() else df.get("volume", pd.Series(np.nan, index=df.index)) * c
    vr = qv / qv.rolling(30 * d, min_periods=5 * d).median()
    return pd.DataFrame(dict(r1h=r1h, recovery=rec, doi_last=oi.pct_change(), doi_1h=oi / oi.shift(h) - 1, vol_ratio=vr,
                             last_share=(rl.abs() / r1h.abs()).replace([np.inf], np.nan)), index=df.index)


def cascade_state(df: pd.DataFrame) -> np.ndarray:
    p = cascade_parts(df)
    cont = (p.recovery < 0.25) & (p.doi_last < -0.005)
    exh = (p.recovery >= 0.5) & (p.vol_ratio >= 3)
    absb = (p.last_share < 0.25) & (p.doi_last.abs() < 0.003)
    return np.select([cont, exh, absb], ["continuation", "exhaustion", "absorption"], "unknown")


def now_buckets(df: pd.DataFrame) -> dict:
    return frame_features(df).iloc[-1].to_dict()
