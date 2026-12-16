"""Latency study (lib/lab/latency.py): lag curve on synthetic minute windows, live lag reading, interpolation. No network."""
import json, os, sys
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, ".."))
import numpy as np, pandas as pd  # noqa: E402
from lab import latency as LT  # noqa: E402


def test_curve_prices_a_bounce_that_starts_at_the_close():
    t = pd.date_range("2025-01-01", periods=20, freq="D", tz="UTC")
    b = pd.DataFrame(dict(coin="BTC", entry=t, side=1, cost_bp=0.0, event=range(20)))
    px = 100 * (1 + 0.001 * np.minimum(np.arange(80), 10))          # +10 bp a minute for 10 minutes, then flat
    w = {("BTC", int(e.timestamp() * 1000)): (px, px) for e in t}
    rows = {r["lag_min"]: r for r in LT.curve(b, w)["rows"]}
    assert rows[0]["event_change_bp"] == 0 and rows[0]["event_bp"] > 90
    assert rows[1]["event_change_bp"] < 0 and rows[5]["event_change_bp"] < rows[1]["event_change_bp"]
    assert rows[10]["event_bp"] == 0.0


def test_live_lags_and_interp(tmp_path):
    sw = str(tmp_path); os.makedirs(f"{sw}/state/learn")
    rows = {"a": dict(at="2026-10-22 02:32:30+00:00", strategies=["liquidation_cascade_fade"]),
            "b": dict(at="2026-10-22 03:01:30+00:00", strategies=["liquidation_cascade_fade"]),
            "c": dict(at="2026-10-22 03:05:00+00:00", strategies=["connors_rsi_2"])}
    json.dump(dict(rows=rows), open(f"{sw}/state/learn/ledger.json", "w"))
    with open(f"{sw}/state/learn/timing.jsonl", "w") as f:
        f.write(json.dumps(dict(strategy="liquidation_cascade_fade@x", lag_s=600)) + "\n" + json.dumps(dict(strategy="liquidation_cascade_fade", lag_s=0)) + "\n")
    lv = LT.live_lags(sw)
    assert lv["base"]["n"] == 2 and lv["base"]["median_min"] == 2.0 and lv["extended"] == dict(n=1, median_min=10.0, max_min=10.0)
    cv = [dict(lag_min=0, event_change_bp=0.0), dict(lag_min=1, event_change_bp=-8.0), dict(lag_min=3, event_change_bp=-14.0)]
    assert LT._at(cv, 2.0) == -11.0 and LT._at(cv, None) is None
