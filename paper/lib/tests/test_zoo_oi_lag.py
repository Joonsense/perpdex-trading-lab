"""zoo 15m OI as of 5 minutes before the bar close (lib/zoo/live.py OI_LAG), the replay's convention; other callers unchanged."""
import os, sys
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, ".."))
import numpy as np, pandas as pd  # noqa: E402
from zoo import live as L  # noqa: E402


def _k():
    t = pd.date_range("2026-10-30 00:00", periods=4, freq="15min", tz="UTC")
    return pd.DataFrame(dict(open=1.0, high=1.0, low=1.0, close=1.0, volume=1.0), index=t)


def test_oi_lag_reads_the_point_five_minutes_before_the_close():
    oi = pd.Series(np.arange(13.0), index=pd.date_range("2026-10-30 00:00", periods=13, freq="5min", tz="UTC"))
    fund = pd.Series(dtype=float, index=pd.DatetimeIndex([], tz="UTC"))
    pinned = L.frame(_k(), "15m", fund, oi, L.OI_LAG["15m"]).oi.tolist()
    assert pinned == [2.0, 5.0, 8.0, 11.0]                          # 00:10, 00:25, 00:40, 00:55 for bars closing 00:15..01:00
    assert L.frame(_k(), "15m", fund, oi).oi.tolist() == [3.0, 6.0, 9.0, 12.0]   # default: the close point
    late = oi.drop(oi.index[-2:])                                    # last close point (01:00) and 00:55 not published yet
    assert L.frame(_k(), "15m", fund, late, L.OI_LAG["15m"]).oi.tolist()[-1] == 10.0
