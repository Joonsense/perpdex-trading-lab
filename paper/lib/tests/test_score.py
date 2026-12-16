"""Profit history (lib/learn/score.py): 5-minute rows, today / 7-day change, thinned curve. Temp tree, fixed rows."""
import json, os, sys
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(HERE, "..", "..", "lib"))
from learn import score as SC  # noqa: E402

SC_ROW = dict(pnl=5.0, now=5005.0, start=5000.0, books=14, running=14, trades=10, win_trades=4, wins=3)


def test_record_every_five_minutes_and_summary(tmp_path):
    sw = str(tmp_path); t0 = 1_792_627_200.0                                        # 2026-10-21 15:00 UTC = 10-22 00:00 KST
    assert SC.record(sw, now=t0 - 3600, sc=dict(SC_ROW, pnl=-10.0))["pnl"] == -10.0
    assert SC.record(sw, now=t0 - 3500, sc=SC_ROW) is None                            # < 5 min since the last row
    SC.record(sw, now=t0 + 600, sc=dict(SC_ROW, pnl=-4.0)); SC.record(sw, now=t0 + 7200, sc=dict(SC_ROW, pnl=6.5))
    s = SC.summary(sw, now=t0 + 7300)
    assert s["n"] == 3 and s["today"] == 16.5 and s["week"] == 16.5 and s["curve"][-1][1] == 6.5   # today = since the last row before 00:00 KST
    assert SC.record(sw, sc=dict(error="x")) is None


def test_bad_lines_and_error_never_raise(tmp_path):
    sw = str(tmp_path); os.makedirs(f"{sw}/state/learn")
    open(SC.path(sw), "w").write("{bad\n" + json.dumps(dict(at=1.0, pnl=1.0)) + "\n")
    assert len(SC.load(sw)) == 1 and SC.summary(sw, now=1e10)["n"] == 0


def test_periods_windows_change_drawdown_and_late_books(tmp_path):
    sw = str(tmp_path); t0 = 1_792_627_200.0; os.makedirs(f"{sw}/state/learn")
    rows = [dict(at=t0, pnl=0.0), dict(at=t0 + 86400 * 2, pnl=10.0, b={"a": 1.0}), dict(at=t0 + 86400 * 3, pnl=4.0, b={"a": 3.0, "n": 0.0}),
            dict(at=t0 + 86400 * 3.5, pnl=7.0, b={"a": 2.0, "n": -1.0})]
    with open(SC.path(sw), "w") as f:
        for r in rows: f.write(json.dumps(r) + "\n")
    p = SC.periods(sw, now=t0 + 86400 * 3.5)
    d1, d7, al = p["windows"]["24h"], p["windows"]["7d"], p["windows"]["all"]
    assert d1["full"] and d1["pnl"] == -3.0 and d1["dd"] == -6.0                # base = the last row at or before 24h ago (day 2, pnl 10) → 7
    assert not d7["full"] and d7["pnl"] == 7.0 and d7["days"] == 3.5            # history shorter than 7 days: since the first row, never extrapolated
    assert al["full"] and al["dd"] == -6.0
    assert al["books"]["a"]["chg"] == 1.0 and al["books"]["a"]["dd"] == -1.0    # a book starts at its own first row
    assert al["books"]["n"]["chg"] == -1.0 and al["books"]["n"]["spark"] == [0.0, -1.0]
    assert SC.periods(str(tmp_path / "none"))["n"] == 0


def test_episodes_largest_first_with_book_causes_and_recovery():
    t = lambda i: 1_792_627_200.0 + i * 3600
    seq = [dict(at=t(0), pnl=0.0, b={"a": 0.0, "c": 0.0}), dict(at=t(1), pnl=10.0, b={"a": 6.0, "c": 4.0}), dict(at=t(2), pnl=2.0, b={"a": 0.0, "c": 2.0}),
           dict(at=t(3), pnl=11.0, b={"a": 7.0, "c": 4.0}), dict(at=t(4), pnl=8.5, b={"a": 7.0, "c": 1.5}), dict(at=t(5), pnl=9.0)]
    e = SC.episodes(seq)
    assert [x["usd"] for x in e] == [-8.0, -2.5]
    assert e[0]["end_at"] == round(t(3)) and e[0]["books"][0] == dict(key="a", usd=-6.0)      # recovered when pnl got back above the peak
    assert e[1]["end_at"] is None and e[1]["books"] == [dict(key="c", usd=-2.5)]             # still open; a did not fall, so not a cause
    assert SC.episodes([dict(at=1.0, pnl=0.0), dict(at=2.0, pnl=-0.5)]) == []                # under min_usd


def test_correlation_hourly_clusters_effective_n_and_quiet_books():
    import math
    rows = []
    for i in range(40):                                                          # 40 hours, one row per hour
        x = math.sin(i * 0.7) * 3 + i * 0.1; y = math.cos(i * 1.3) * 2
        rows.append(dict(at=1_792_627_200.0 + i * 3600, pnl=0.0, b={"a": x, "a2": 2 * x + 1, "b": y, "flat": 5.0}))
    c = SC.correlation(rows)
    assert c["n"] == 3 and c["quiet"] == ["flat"] and c["hours"] == 39
    assert c["pairs"][0] == dict(a="a", b="a2", r=1.0) and c["clusters"] == [["a", "a2"]]
    assert 1.5 < c["eff_n"] < 2.5                                                # two copies of one book + one unrelated ≈ 2 independent
    assert SC.correlation(rows[:2]) == dict(n=0)
