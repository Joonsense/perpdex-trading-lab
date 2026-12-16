"""Lighter - HL gap study (lib/lab/basis_study.py): excursions, reversion toward the trailing median, net of costs."""
import os, sys
import numpy as np, pandas as pd
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, "..", "..", "lib"))
from lab import basis_study as B  # noqa: E402


def test_reversion_and_cost():
    t = pd.date_range("2026-10-01", periods=600, freq="1min", tz="UTC"); g = np.full(600, 2.0)
    for k in (100, 250, 400): g[k] = 22.0                                      # one-minute spikes that come straight back
    d = pd.DataFrame(dict(at=t, coin="BTC", gap=g))
    r = B.study(d, lambda v, c: 0.0002)["BTC"]
    x = r["by_th"]["20.0"]
    assert x["n"] == 3 and x["rev_1m_bp"] == 20.0 and x["half_back_15m"] == 1.0 and r["round_trip_bp"] == 8.0 and x["net_15m_bp"] == 12.0
    assert r["median_bp"] == 2.0
    assert B.verdict({"BTC": r})[0] == "데이터 부족"                              # 10 hours < MIN_HOURS


def test_one_minute_spikes_are_not_tradable():
    t = pd.date_range("2026-10-01", periods=600, freq="1min", tz="UTC"); g = np.full(600, 2.0)
    for k in (100, 250, 400): g[k] = 22.0                                      # stale-quote spikes: gone the next minute
    for k in (150, 300, 450): g[k:k + 6] = [22.0, 20.0, 14.0, 6.0, 3.0, 2.0]   # real gaps: still there a minute later, then close
    r = B.study(pd.DataFrame(dict(at=t, coin="BTC", gap=g)), lambda v, c: 0.0002)["BTC"]["by_th"]["20.0"]
    assert r["n"] == 6 and r["persist_1m"] == 0.5 and r["tradable"]["n"] == 3
    assert r["tradable"]["rev_15m_bp"] == 18.0 and r["tradable"]["net_15m_bp"] == 10.0   # entered at 20 bp a minute later, back to 2
