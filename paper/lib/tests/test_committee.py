"""Strategy-bot committee (lib/learn/committee.py): voices from in-sample only, opinions, no look-ahead. Fixed fixtures."""
import os, sys
import numpy as np, pandas as pd
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, "..", "..", "lib"))
from learn import committee as CM  # noqa: E402

T0 = pd.Timestamp("2026-01-01", tz="UTC"); SPLIT = T0 + pd.Timedelta(days=100)


def J(rows):
    t = pd.DataFrame(rows, columns=["strategy", "coin", "side", "e_h", "x_h", "pnl"])
    t["entry"] = T0 + pd.to_timedelta(t.e_h, "h"); t["exit"] = T0 + pd.to_timedelta(t.x_h, "h"); return t.drop(columns=["e_h", "x_h"])


def test_voice_uses_in_sample_only_and_zero_for_losers():
    rows = [("good", "BTC", 1, i * 2, i * 2 + 1, 0.01 if i % 4 else -0.005) for i in range(40)]
    rows += [("bad", "BTC", 1, i * 2, i * 2 + 1, -0.002) for i in range(40)]
    rows += [("good", "BTC", 1, 3000 + i, 3001 + i, -0.05) for i in range(40)]          # after the split: must not count
    V = CM.voices(J(rows), SPLIT)
    assert V["good"]["w"] > 0 and V["bad"]["w"] == 0 and "발언권 0" in V["bad"]["why"] and V["good"]["n"] == 40


def test_scores_count_only_members_open_before_entry():
    rows = [("a", "BTC", 1, 0, 10, 0.01), ("b", "BTC", -1, 1, 10, 0.01), ("c", "BTC", 1, 5, 6, 0.01), ("t", "BTC", 1, 5, 7, 0.01)]
    V = {"a": dict(w=1.0), "b": dict(w=0.5), "c": dict(w=1.0)}
    s = CM.scores(J(rows), V).set_index("strategy")
    assert s.loc["t", "cm_for"] == 1 and s.loc["t", "cm_against"] == 1                      # c entered at the same time: not counted
    assert abs(s.loc["t", "cm_score"] - (1.0 - 0.5) / 1.5) < 1e-9 and s.loc["t", "cm_bucket"] == "split"


def test_live_opinions():
    pos = {"a": {"BTC": 1.0}, "b": {"BTC": -0.5}, "c": {"ETH": 1.0}, "self": {"BTC": 1.0}}
    V = {"a": dict(w=0.2, why="x"), "b": dict(w=0.1, why="y")}
    o = CM.opinions(pos, "BTC", 1, V, {"self"})
    assert (o["n_for"], o["n_against"]) == (1, 1) and abs(o["score"] - 0.333) < 1e-3 and o["members"][0]["member"] == "a"
    assert CM.opinions(pos, "SOL", 1, V)["bucket"] == "none"


def test_study_rejects_a_rule_that_only_fits_in_sample():
    rng = np.random.default_rng(0); rows = []
    for i in range(400):                                                                        # member m holds BTC long half the time
        h = i * 3
        if i % 2 == 0: rows.append(("m", "BTC", 1, h - 1, h + 2, 0.001))
        ins = h < 24 * 100
        win = (i % 2 == 0) if ins else (i % 2 == 1)                                              # agreement helps in sample, hurts after
        rows.append(("t", "BTC", 1, h, h + 1, 0.01 if win else -0.009))
    j = J(rows); V = CM.voices(j, SPLIT); V["m"]["w"] = 0.5
    st = CM.study(CM.scores(j, V), SPLIT)["t"]
    assert st["status"] in ("not_validated", "none") and st.get("status") != "proposal"
