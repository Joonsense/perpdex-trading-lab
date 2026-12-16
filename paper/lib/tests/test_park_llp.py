"""LLP parking study (lib/lab/park_llp.py): history kept across fetches, windows, the 21:00 UTC day alignment."""
import json, os, sys
import pandas as pd
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path[:0] = [os.path.join(HERE, "..", "..", "lib")]
from lab import park_llp as PL  # noqa: E402


def test_history_merges_kept_and_fetched(tmp_path):
    os.makedirs(tmp_path / "state/lab")
    json.dump(dict(share_prices={"1737061200": 0.001}), open(tmp_path / "state/lab/llp_history.json", "w"))
    f = lambda: dict(name="LLP", apy_shown=1.0, sharpe_shown=1.0, collateral="1", share_prices={"1737147600": 0.0011})
    s = PL.history(str(tmp_path), f)
    assert len(s) == 2 and s.iloc[-1] == 0.0011 and PL.LIVE is False
    s2 = PL.history(str(tmp_path), lambda: (_ for _ in ()).throw(OSError()))      # offline: the kept file
    assert len(s2) == 2


def test_window_drawdown():
    r = pd.Series([0.01, -0.02, 0.0, 0.01], index=pd.date_range("2026-01-01", periods=4, tz="UTC"))
    w = PL.window(r, 365)
    assert w["days"] == 4 and abs(w["mdd_pct"] - 2.0) < 1e-9 and w["worst_day_pct"] == -2.0 and w["neg_days"] == 0.25


def test_snapshot_shift_puts_late_cascade_on_llp_day():
    exit_ = pd.Timestamp("2025-10-10 22:00", tz="UTC")                      # after the 21:00 snapshot: LLP's 10-11 window
    assert (exit_ + PL.SNAP_SHIFT).normalize() == pd.Timestamp("2025-10-11", tz="UTC")
