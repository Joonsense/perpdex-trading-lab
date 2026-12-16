"""Pre-backtest years study (lib/lab/prehist.py): statistics, event grouping, and the backtest lib is always restored."""
import os, sys
import numpy as np, pandas as pd, pytest
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, "..", "..", "lib"))
from lab import prehist as PH  # noqa: E402


def test_events_group_within_an_hour():
    t = pd.DatetimeIndex(pd.to_datetime(["2024-01-01 00:00", "2024-01-01 00:30", "2024-01-01 03:00"], utc=True))
    e = PH._events(t, np.array([10.0, -30.0, 5.0]))
    assert e["n_events"] == 2 and e["event"]["mean_bp"] == -7.5 and e["trades_per_event"] == 1.5


def test_replay_restores_the_backtest_lib(tmp_path):
    from zoo import evaluate as E
    before = (E.BL.CLEAN, E.BL.START, E.BL.END)
    with pytest.raises(Exception):
        PH.replay(str(tmp_path), str(tmp_path / "nothing"), PH.START, PH.END)
    assert (E.BL.CLEAN, E.BL.START, E.BL.END) == before and PH.LIVE is False


def test_forward_pass_needs_every_registered_number():
    c = dict(mean_bp_min=13.1, win_min=0.72, pf_min=1.2)
    assert PH._pass(dict(n=99, mean_bp=73.4, win=0.6566, pf=2.34), c) is False          # win short of 72 %
    assert PH._pass(dict(n=99, mean_bp=73.4, win=0.75, pf=2.34), c) is True
