"""Measured execution cost at the signal (lib/learn/execcost.py). Fixed books only."""
import json, os, sys
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(SW, "lib"))
from learn import execcost as EC  # noqa: E402

BOOK = dict(bids=[(99.9, 2.0), (99.5, 20.0)], asks=[(100.1, 2.0), (100.5, 20.0)])
SPECS = dict(lighter=dict(SOL=dict(key=2, taker=0.0)), hyperliquid=dict(SOL=dict(key="SOL", taker=0.00045)))
ROW = dict(at="2026-10-22 01:00:00+00:00", symbol="SOL", side=-1, strategies=["liquidation_cascade_fade"], px=100.02, cost=0.0003)


def lv(v, key):
    if v == "hyperliquid": raise TimeoutError("slow")
    return BOOK["bids"], BOOK["asks"]


def test_walk():
    got, vw, f = EC.walk(BOOK["asks"], 100.0); assert abs(got * vw - 100.0) < 1e-9 and f == 1.0 and abs(vw - 100.1) < 1e-9
    got, vw, f = EC.walk(BOOK["asks"], 1000.0); assert 100.1 < vw < 100.5 and abs(f - 1.0) < 1e-9
    assert EC.walk(BOOK["asks"], 1e6)[2] < 0.01


def test_measure_one_venue_down():
    m = EC.measure(ROW, "SOL", lv, SPECS)
    L = m["venues"]["lighter"]; assert L["spread_bp"] == 20.0 and L["basis_bp"] == round((100.0 / 100.02 - 1) * 1e4, 2)
    assert L["sizes"]["100"]["rt_bp"] == 20.0 and L["sizes"]["100"]["entry_bp"] == 10.0     # short: sells into the bid
    assert L["sizes"]["1000"]["rt_bp"] > 20.0
    assert "error" in m["venues"]["hyperliquid"] and m["assumed_rt_bp"] == 6.0


def test_record_never_raises(tmp_path):
    p = str(tmp_path / "x.jsonl")
    assert EC.record(ROW, "SOL", p, lv, SPECS) is not None and len(EC.load(p)) == 1
    assert EC.record(ROW, "SOL", p, lambda v, k: 1 / 0, None) is None or True       # specs from disk or a bad book: no exception


def test_summary_reprices_settled_rows(tmp_path):
    p = str(tmp_path / "x.jsonl"); EC.record(ROW, "SOL", p, lv, SPECS)
    led = {"a": dict(ROW, done=True, rule_out=dict(ret_bp=40.0, win=True))}
    s = EC.summary(EC.load(p), led, "liquidation_cascade_fade")
    assert s["venues"]["lighter@100"]["median_rt_bp"] == 20.0 and "hyperliquid@100" not in s["venues"]
    assert s["repriced"] == dict(n=1, mean_bp=40.0, mean_bp_lighter=26.0)              # 40 - 20 measured + 6 assumed


def test_judge_measures_only_new_verdict_rows_and_verdict_ignores_it():
    src = open(os.path.join(SW, "bin", "learn.py")).read()
    assert 'vk in (s_.get("strategy_id") or [])' in src and "EC.record" in src and "threading.Thread(target=EC.record" in src
    assert "execcost" not in open(os.path.join(SW, "lib", "learn", "verdict.py")).read()
    assert "LIVE = False" in open(os.path.join(SW, "lib", "learn", "execcost.py")).read()
