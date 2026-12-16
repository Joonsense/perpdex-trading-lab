"""Maker exit replay (lib/lab/exit_study.py): fill only on a trade-through, else the K-th bar's close."""
import os, sys
import numpy as np, pandas as pd
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path[:0] = [os.path.join(HERE, "..", "..", "lib")]
from lab import exit_study as XS  # noqa: E402


def test_deltas_fill_tie_and_unfilled():
    idx = pd.date_range("2026-01-01 01:00", periods=8, freq="5min", tz="UTC")
    b = pd.DataFrame(dict(high=[100.0] * 8, low=[100.0] * 8, close=[100.0] * 8), index=idx)
    entry = pd.Timestamp("2026-01-01 00:05", tz="UTC")                       # 4 x 15m later = 01:05: the 5m bar 01:00 closes it
    t = pd.DataFrame(dict(coin=["X", "X", "X"], entry=[entry] * 3, side=[1, 1, -1], bars_original=[4] * 3, cost_bp=[4.0] * 3))
    b.loc[idx[2], "high"] = 100.5                                              # long: traded through within K=3 -> filled, saves 2 bp
    d, f = XS.deltas(t.iloc[:1], {"X": b}, 3)
    assert f[0] and d[0] == 2.0
    c2 = [100.0, 100.0, 99.0, 99.0, 98.0, 98.0, 98.0, 98.0]                                 # never above 100 (ties do not fill): taker at the 3rd bar's close
    b2 = pd.DataFrame(dict(high=c2, low=c2, close=c2), index=idx)
    d, f = XS.deltas(t.iloc[:1], {"X": b2}, 3)
    assert not f[0] and abs(d[0] - (99.0 / 100.0 - 1) * 1e4) < 1e-9
    d, f = XS.deltas(t.iloc[2:], {"X": b2}, 3)                                # short exit (buy) fills when the low trades under
    assert f[0] and d[0] == 2.0
    assert XS.LIVE is False
