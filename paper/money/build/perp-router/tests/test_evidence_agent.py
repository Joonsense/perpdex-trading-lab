import json, os
from evidence_agent import agent
def mk(fa=0.0, chg=0.0): return dict(funding_apr=fa, chg24h=chg, mark=100.0)
def test_crowded_funding_short():
    H = agent.hypotheses("ETH", mk(fa=0.9), dict(last={}), None); act, side, s = agent.decide("ETH", H)
    assert act == "open" and side == -1
def test_calm_skips():
    assert agent.decide("BTC", agent.hypotheses("BTC", mk(0.1, 0.01), dict(last={}), None))[0] == "skip"
def test_hash_chain(tmp_path, monkeypatch):
    j = tmp_path / "decisions.jsonl"; monkeypatch.setattr(agent, "J", str(j))
    a = agent.record(dict(kind="t", n=1)); b = agent.record(dict(kind="t", n=2))
    assert b["prev"] == a["hash"] and len(j.read_text().splitlines()) == 2
