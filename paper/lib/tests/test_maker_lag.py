"""Maker-after-lag study (lib/lab/maker_lag.py): entry path rules and the registered reading. No network."""
import os, sys
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, ".."))
import numpy as np, pandas as pd  # noqa: E402
from lab import maker_lag as M  # noqa: E402


def test_entry_paths():
    o = np.array([100, 101, 102, 103, 104, 105, 106.0]); h = o + 0.5; l = o - 0.5
    assert M.entry(o, h, l, 1, 1, None) == (101, False)                    # taker at minute 1
    assert M.entry(o, h, l, 1, 0, 3) == (100, True)                        # at the touch: rests and fills at the close
    assert M.entry(o, h, l, 1, 1, 3) == (104, False)                       # bounce started, never comes back: taker 3 min later
    assert M.entry(o[::-1].copy(), h[::-1].copy(), l[::-1].copy(), 1, 1, 3)[1] is False   # already through the limit: taker at once
    l2 = l.copy(); l2[2] = 99.0
    assert M.entry(o, h, l2, 1, 1, 3) == (100, True)                       # came back to the close: filled (the adverse case)


def test_table_and_reading():
    t = pd.date_range("2025-01-01", periods=30, freq="D", tz="UTC")
    b = pd.DataFrame(dict(coin="BTC", entry=t, side=1, cost_bp=2.0, event=range(30)))
    px = 100 * (1 + 0.001 * np.minimum(np.arange(80), 10)); w = {("BTC", int(e.timestamp() * 1000)): (px, px + 0.01, px - 0.01, px) for e in t}
    rows = M.compare(M.table(b, w)); r = next(x for x in rows if x["lag_min"] == 1 and x["wait_min"] == 15)
    assert r["fill"] == 0.0 and r["diff_bp"] < 0 and M.reading(rows) == "taker_better"   # steady bounce: waiting only costs
