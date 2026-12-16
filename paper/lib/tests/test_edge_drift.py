"""Edge drift study (lib/lab/edge_drift.py): slope sign, decay reading, state buckets, tail share, live pace. Synthetic frames."""
import json, os, sys
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, ".."))
import numpy as np, pandas as pd  # noqa: E402
from lab import edge_drift as E  # noqa: E402


def _ev(slope):
    t = pd.date_range("2021-10-01", "2026-09-30", freq="3D", tz="UTC"); yrs = np.arange(len(t)) * 3 / 365.25
    rng = np.random.default_rng(0)
    return pd.DataFrame(dict(entry=t, bp=30 + slope * yrs + rng.normal(0, 5, len(t)),
                             q=t.tz_convert(None).to_period("Q").astype(str), r30=rng.normal(0, 10, len(t)), dd365=-rng.uniform(0, 60, len(t))))


def test_drift_reads_decay_only_when_falling():
    up, down = E.drift(_ev(+5)), E.drift(_ev(-20))
    assert up["slope_bp_per_year"] > 0 and not up["decay"] and up["status"] == "감쇠 증거 없음"
    assert down["slope_bp_per_year"] < 0 and down["p_slope_neg"] >= 0.9 and down["decay"]


def test_state_all_positive():
    assert E.state(_ev(0))["all_positive"]
    e = _ev(0); e.loc[e.r30 < -5, "bp"] = -50
    assert not E.state(e)["all_positive"]


def test_tail_share_and_pace(tmp_path):
    days = pd.date_range("2024-01-01", periods=40, freq="D", tz="UTC")
    a = pd.DataFrame(dict(day=days.repeat(2), entry=days.repeat(2), decided=days.repeat(2), era="bull",
                          bp_original=np.r_[[-100.0, -100.0] * 2, [10.0, 10.0] * 38]))
    t = E.tail(a, k=2)
    assert t["worst_share"] == 1.0 and t["total_without_worst"] == 760
    sw = str(tmp_path); os.makedirs(f"{sw}/state/lab")
    now = pd.Timestamp("2026-10-30", tz="UTC")
    rows = {str(i): dict(at=str(now - pd.Timedelta(days=8) + pd.Timedelta(hours=i))) for i in range(16)}
    json.dump(dict(rows=rows), open(f"{sw}/state/lab/forward_program.json", "w"))
    p = E.pace(a, sw, now=now)
    assert p["live_n"] == 16 and p["days"] == 8 and p["replay_median"] == 16 and not p["flag"]
    rows = {"0": dict(at=str(now - pd.Timedelta(days=8)))}
    json.dump(dict(rows=rows), open(f"{sw}/state/lab/forward_program.json", "w"))
    assert E.pace(a, sw, now=now)["flag"]                                         # 1 signal in 8 days where the replay always has 16
