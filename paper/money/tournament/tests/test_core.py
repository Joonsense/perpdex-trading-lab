import os, sys, json
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import core as C
def row(k="X|a|b", sym="X", cur=200.0, a24=None, a7=None, a30=None, cost=0.2, cat="CEX-CEX"):
    return dict(key=k, symbol=sym, long_venue=k.split("|")[1], short_venue=k.split("|")[2], category=cat, cur=cur, avg24=a24, avg7=a7, avg30=a30, cost_rt_pct=cost)
def test_scores():
    r = row(cur=100, a24=50, a7=20, a30=10, cost=0.48)
    assert abs(C.score(r, "S1_all") - (100 - 0.48 * 8760 / 48)) < 1e-9
    assert C.score(row(a7=None), "S3_pers") is None and C.score(row(cat="CEX-CEX"), "S1_dex") is None
    assert C.score(r, "S3_pers") == min(20, 10) - 0.48 * 8760 / 168
def test_cap_slots_and_journal_chain(tmp_path):
    J = C.Journal(str(tmp_path / "j.jsonl")); b = C.new_book()
    rows = {f"S{i}|a|b": row(f"S{i}|a|b", f"S{i}", cur=300 - i) for i in range(6)}
    rates = {(v, f"S{i}"): (0.0 if v == "a" else 3e-4) for i in range(6) for v in "ab"}
    C.step(b, "S1_all", rows, rates, 0, 0, J)
    assert len(b["pos"]) == C.P["K"] and all(p["N"] <= 1500 + 1e-6 for p in b["pos"])
    L = [json.loads(l) for l in open(tmp_path / "j.jsonl")]
    assert all(L[i]["prev"] == L[i - 1]["h"] for i in range(1, len(L)))
def test_min_hold_then_decay_exit_and_switch(tmp_path):
    J = C.Journal(str(tmp_path / "j.jsonl")); b = C.new_book(); C.P["K"] = 1
    try:
        rates = {("a", "X"): 0.0, ("b", "X"): 2e-4, ("a", "Y"): 0.0, ("b", "Y"): 9e-4}
        C.step(b, "S1_all", {"X|a|b": row()}, rates, 0, 0, J); assert b["pos"][0]["key"] == "X|a|b"
        C.step(b, "S1_all", {"X|a|b": row(cur=-5)}, rates, 3600, 1, J); assert b["pos"]  # min hold 8h
        C.step(b, "S1_all", {"X|a|b": row(cur=150), "Y|a|b": row("Y|a|b", "Y", cur=900)}, rates, 9 * 3600, 1, J)
        assert b["pos"][0]["key"] == "Y|a|b" and b["n_switch"] == 1
        C.step(b, "S1_all", {"Y|a|b": row("Y|a|b", "Y", cur=-5)}, rates, 20 * 3600, 1, J); assert not b["pos"] and b["closed"][-1]["fund"] > 0
    finally: C.P["K"] = 4
def test_metrics_and_killswitch(tmp_path):
    J = C.Journal(str(tmp_path / "j.jsonl")); b = C.new_book(); b["hist"] = [[0, 10000.0]]; b["cash"] = 9400.0
    C.step(b, "S2_24h", {}, {}, 3600, 1, J); assert b["paused"]
    m = C.metrics(b, 0, 3600); assert m["maxdd_pct"] < -5
def test_unmeasured_pair_is_held_not_decayed(tmp_path):
    # 2026-11-01: most of 384 tournament exits were 'decayed: score None after 8h' -- the held pair had dropped out of the hour's rows
    J = C.Journal(str(tmp_path / "j.jsonl")); b = C.new_book(); C.P["K"] = 1
    try:
        rates = {("a", "X"): 0.0, ("b", "X"): 2e-4}
        C.step(b, "S3_pers", {"X|a|b": row(a7=50, a30=40)}, rates, 0, 0, J); assert b["pos"]
        for h in range(9, 9 + C.P["unmeasured_h"]): C.step(b, "S3_pers", {}, rates, h * 3600, 1, J)
        assert b["pos"] and b["pos"][0]["unmeasured"] == C.P["unmeasured_h"] and b["pos"][0]["fund"] > 0
        C.step(b, "S3_pers", {"X|a|b": row(cur=-30, a7=50, a30=40)}, rates, 20 * 3600, 1, J)   # measured again, this hour's spread
        assert b["pos"] and b["pos"][0]["unmeasured"] == 0                                    # flipped: S3 reads 7d/30d, holds
        for h in range(21, 21 + C.P["unmeasured_h"] + 1): C.step(b, "S3_pers", {}, rates, h * 3600, 1, J)
        assert not b["pos"] and "not measurable 7h" in [json.loads(l) for l in open(tmp_path / "j.jsonl")][-1]["why"]
    finally: C.P["K"] = 4
def test_venue_outage_holds_without_accrual_then_exits(tmp_path):
    J = C.Journal(str(tmp_path / "j.jsonl")); b = C.new_book(); C.P["K"] = 1
    try:
        rates = {("a", "X"): 0.0, ("b", "X"): 2e-4}
        C.step(b, "S3_pers", {"X|a|b": row(a7=50, a30=40)}, rates, 0, 0, J)
        f0 = b["pos"][0]["fund"]
        for h in range(1, C.P["missing_h"] + 1): C.step(b, "S3_pers", {}, {("a", "X"): 0.0}, h * 3600, 1, J)
        assert b["pos"] and b["pos"][0]["fund"] == f0 and b["pos"][0]["missing"] == C.P["missing_h"]
        C.step(b, "S3_pers", {"X|a|b": row(a7=50, a30=40)}, rates, 4 * 3600, 1, J); assert b["pos"][0]["missing"] == 0 and b["pos"][0]["fund"] > f0
        for h in range(5, 5 + C.P["missing_h"] + 1): C.step(b, "S3_pers", {}, {}, h * 3600, 1, J)
        assert not b["pos"] and "market missing from feed 4h" in [json.loads(l) for l in open(tmp_path / "j.jsonl")][-1]["why"]
    finally: C.P["K"] = 4
