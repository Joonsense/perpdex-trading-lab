"""Proposed program design on live signals (lib/lab/forward_program.py): original exit from HL bars, rows kept, both designs."""
import json, os, sys
import pandas as pd
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path[:0] = [os.path.join(HERE, "..", "..", "lib")]
from lab import forward_program as FP  # noqa: E402


def test_original_exit_and_designs(tmp_path):
    os.makedirs(tmp_path / "state/learn"); os.makedirs(tmp_path / "state/lab")
    row = lambda at, coin, strat, side=1: dict(at=at, symbol=coin, side=side, strategies=[strat], decision="wait", px=100.0, atr=0.01, cost=0.0005,
                                               rule_out=dict(ret_bp=10.0, bars=2), buckets=dict(fund="neg"))
    led = dict(rows={"a": row("2026-10-22 02:32:00+00:00", "BTC", "liquidation_cascade_fade"),
                     "b": row("2026-10-22 02:40:00+00:00", "ZEC", "liquidation_cascade_fade@x"),
                     "c": row("2026-10-22 02:40:00+00:00", "ETH", "macd_12_26_9")})
    json.dump(led, open(tmp_path / "state/learn/ledger.json", "w"))
    idx = pd.date_range("2026-10-22 02:45", periods=6, freq="15min", tz="UTC")
    bars = pd.DataFrame(dict(open=100.0, high=103.0, low=99.0, close=[100, 101, 101, 102, 90, 90]), index=idx)
    r = FP.run(str(tmp_path), now=pd.Timestamp("2026-10-22 06:00", tz="UTC"), fetch=lambda c, t: bars)
    assert r["n"] == 2 and r["rows"]["a"]["original"]["ret_bp"] == 190.0      # 4th bar close 102 vs 100, minus 10 bp round trip
    assert r["rows"]["b"]["universe"] == "x" and "c" not in r["rows"]
    assert r["designs"]["now"]["taken"] == 1 and r["designs"]["proposal"]["taken"] == 2 and r["status"] == "insufficient"
    assert FP.LIVE is False


def test_band_percentiles_scale_with_events():
    import numpy as np
    ev = np.array([1.0, -1.0] * 50)
    b1, b30 = FP.band(ev, 1), FP.band(ev, 30)
    assert b1["p5"] == -1.0 and b1["p95"] == 1.0 and b30["p5"] < -2 and b30["p95"] > 2 and abs(b30["p50"]) <= 2


def test_capped_exit_stops_at_four_percent():
    import pandas as pd
    r = dict(at="2026-10-22 02:32:00+00:00", side=1, px=100.0, cost=0.0005)
    idx = pd.date_range("2026-10-22 02:45", periods=4, freq="15min", tz="UTC")
    bars = pd.DataFrame(dict(open=[100, 99, 95, 97], high=101.0, low=[99, 95.5, 94, 96], close=[99, 96, 95, 101]), index=idx)
    c = FP.capped_exit(r, bars, pd.Timestamp("2026-10-22 06:00", tz="UTC"))
    assert c["stopped"] and c["bars"] == 2 and c["ret_bp"] == -410.0          # bar 2 low 95.5 <= stop 96, opened at 99: filled at 96, minus 10 bp
    bars2 = bars.assign(low=[99, 97, 94, 96])
    g = FP.capped_exit(r, bars2, pd.Timestamp("2026-10-22 06:00", tz="UTC"))
    assert g["bars"] == 3 and g["ret_bp"] == -510.0                            # bar 3 opens at 95, below the stop: the gap fills at the open
    o = FP.original_exit(r, bars, pd.Timestamp("2026-10-22 06:00", tz="UTC"))
    assert o["ret_bp"] == 90.0                                                 # held to the 4th close: +1 % minus 10 bp
