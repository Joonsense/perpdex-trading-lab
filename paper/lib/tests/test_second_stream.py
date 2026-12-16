"""Second return stream (lib/lab/second_stream.py): the drift control and the simple combined curve."""
import os, sys
import numpy as np, pandas as pd
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path[:0] = [os.path.join(HERE, "..", "..", "lib"), os.path.join(HERE, "..", "..", "money", "backtest")]
from lab import second_stream as SS  # noqa: E402


def test_drift_control_removes_a_steady_trend():
    idx = pd.date_range("2024-01-01", "2024-02-29 23:00", freq="1h", tz="UTC")
    px = {"BTC": pd.Series(100 * np.exp(np.arange(len(idx)) * 1e-4), index=idx)}       # +1 bp an hour, every hour
    t = pd.DataFrame(dict(strategy="s", coin="BTC", entry=[idx[100]], exit=[idx[110]], side=[1], bp=[50.0]))
    r = SS.drift(t, px)
    from zoo import evaluate as E
    cost = 2 * E.BL.SLIPPAGE["BTC"] * E.slip_mult("lighter", "BTC") * 1e4
    assert abs(r.control_bp[0] - (10.005 - cost)) < 0.01 and abs(r.excess_bp[0] - (50 - r.control_bp[0])) < 1e-9
    assert SS.LIVE is False


def test_curve_years_and_drawdown():
    d = pd.Series([1.0, -2.0, 1.5], index=pd.DatetimeIndex(["2023-11-01", "2024-11-01", "2025-11-01"]))
    c = SS.curve(d)
    assert c["apr_by_year"] == {"y1": 1.0, "y2": -2.0, "y3": 1.5} and c["apr_2y"] == -0.5 and abs(c["mdd_pct"] - 100 * 2 / 101) < 0.01
