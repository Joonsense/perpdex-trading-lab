"""Cluster-confirmed fade study (lib/lab/cluster_study.py): the count uses only signals known at the decision bar."""
import os, sys
import pandas as pd
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, "..", "..", "lib"))
from lab import cluster_study as CS  # noqa: E402


def test_count_is_causal_and_reading_rule(tmp_path, monkeypatch):
    T = lambda s: pd.Timestamp(s, tz="UTC")
    rows = [("BTC", "2026-01-01 00:00", 0.004), ("ETH", "2026-01-01 00:30", 0.006), ("SOL", "2026-01-01 02:00", -0.002),   # SOL alone, BTC alone at its bar
            ("XRP", "2026-01-01 03:00", 0.001), ("DOGE", "2026-01-01 03:00", 0.002)]
    j = pd.DataFrame([dict(strategy=CS.STRAT, coin=c, decided=T(d), entry=T(d), pnl=p) for c, d, p in rows])
    os.makedirs(tmp_path / "state/learn"); j.to_pickle(tmp_path / "state/learn/journal_bt.pkl")
    t = CS.trades(str(tmp_path)).set_index("coin")
    assert t.coins_1h.to_dict() == {"BTC": 1, "ETH": 2, "SOL": 1, "XRP": 2, "DOGE": 2}       # BTC does not see ETH's later signal
    r = CS.study(CS.trades(str(tmp_path)), T("2026-06-01"))
    assert r["variants"]["k2"]["is_"]["n"] == 3 and r["status"] == "not_better"                # 20-trade minimum not met
    assert CS.LIVE is False
