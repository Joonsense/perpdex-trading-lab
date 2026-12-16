"""Strategy board (lib/learn/board.py): tier rules, order, change tracking. Synthetic state files in a temp tree."""
import json, os, sys
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, "..", "..", "lib"))
from learn import board as BD  # noqa: E402


def _tree(tmp_path):
    for d in ("state/learn", "state/lab", "state/xcoins", "config", "docs/research"): os.makedirs(tmp_path / d, exist_ok=True)
    sc = [dict(strategy_id="a", name="A fade", tf="15m", status="candidate", final_score=4.0, facts=dict(live_n=1, live_mean_bp=40.0, decay=dict(status="insufficient", why="x"))),
          dict(strategy_id="b", name="B trend", tf="1h", status="rejected", reasons=["net_edge"], facts={}),
          dict(strategy_id="c", name="C macd", tf="15m", status="rejected", reasons=["loss"], facts={}),
          dict(strategy_id="d", name="D pair", tf="1h", status="insufficient_data", reasons=["historical 데이터 부족"], facts={}),
          dict(strategy_id="e", name="E squeeze", tf="1h", status="candidate", final_score=3.0, facts={})]
    json.dump(dict(scores=sc), open(tmp_path / "state/learn/judge.json", "w"))
    S = lambda n, win, mean, aw=100.0, al=80.0: dict(n=n, win=win, win_lo=None, mean_bp=mean, pf=1.5, avg_win_bp=aw, avg_loss_bp=al)
    json.dump(dict(strategies=dict(a=dict(status="validated", oos=S(73, 0.75, 44.0), is_=S(200, 0.6, 18.0)),
                                   b=dict(status="not_better", original=dict(oos=S(50, 0.52, 6.0), is_=S(100, 0.5, 3.0))),
                                   c=dict(status="not_better", original=dict(oos=S(300, 0.45, -4.0), is_=S(900, 0.48, 1.0))))), open(tmp_path / "state/learn/exits.json", "w"))
    json.dump(dict(strategies=dict(a=dict(status="pass", n=12, exit=dict(mean_bp=34.6)))), open(tmp_path / "state/learn/holdout_x.json", "w"))
    json.dump(dict(rows=[dict(strategy="a", window=7, n=3, win=0.67, mean_bp=20.0), dict(strategy="a", window=30, n=9, win=0.56, mean_bp=12.0)]), open(tmp_path / "state/learn/rolling.json", "w"))
    json.dump(dict(membership=dict(kept=["a"], rows=[dict(strategy="a", kept=True), dict(strategy="e", kept=False, why="앞 구간 누적 낮음")])), open(tmp_path / "state/learn/account.json", "w"))
    L = lambda st, nxt, is_m, oos=None: dict(tf="15m", hypothesis="h", last=dict(status=st, is_=S(60, 0.58, is_m), oos=None if oos is None else S(40, 0.6, oos)), reflection=dict(next=nxt, diagnosis="d"))
    json.dump(dict(families=dict(h1=L("hold", "recheck", 44.0, 43.0), h2=L("fail", "wait_sample", 28.0, 15.0), h3=L("fail", "refine", 14.0), h4=L("fail", "retire", -3.0))), open(tmp_path / "state/lab/state.json", "w"))
    json.dump(dict(status="rejected", is_=S(487, 0.56, -0.2), oos=S(146, 0.64, 49.7), holdout=dict(n=32, mean_bp=14.3)), open(tmp_path / "state/xcoins/verdict.json", "w"))
    json.dump(dict(watch={}), open(tmp_path / "config/forward_watch.json", "w"))
    json.dump({}, open(tmp_path / "config/scoring.json", "w"))
    return str(tmp_path)


def test_tiers_and_order(tmp_path):
    sw = _tree(tmp_path); b = BD.build(sw)
    t = {r["id"]: r["tier"] for r in b["rows"]}
    assert t == {"a": "운용", "lab:h1": "후보", "lab:h2": "관찰", "b": "약함", "e": "약함", "lab:h3": "약함", "c": "탈락", "lab:h4": "탈락", "d": "자료 부족", "liquidation_cascade_fade@x": "탈락"}
    assert "계좌 통합 재생에서 거부" in next(r for r in b["rows"] if r["id"] == "e")["tier_why"]
    ids = [r["id"] for r in b["rows"]]
    assert ids[:3] == ["a", "lab:h1", "lab:h2"] and ids.index("b") < ids.index("c")          # tier first, then OOS win-rate lower bound
    a = next(r for r in b["rows"] if r["id"] == "a")
    assert a["oos"]["win_lo"] == round(BD.wilson_lo(0.75 * 73, 73), 4) and a["live"]["r7"]["n"] == 3 and a["holdout"]["status"] == "pass" and a["account_kept"]
    assert "괜찮은 전략 2개" in b["head"] and b["counts"]["탈락"] == 3 and b["moved"] == []


def test_change_tracking_and_chronicle(tmp_path):
    sw = _tree(tmp_path); b1 = BD.run(sw)
    lines = [json.loads(x) for x in open(f"{sw}/docs/research/chronicle.jsonl")]
    assert sum(l["kind"] == "board" for l in lines) == len(b1["rows"]) + 1 and BD.run(sw)["moved"] == []
    assert sum(json.loads(x)["kind"] == "board" for x in open(f"{sw}/docs/research/chronicle.jsonl")) == len(b1["rows"]) + 1   # unchanged: no new lines
    acc = json.load(open(f"{sw}/state/learn/account.json")); acc["membership"]["kept"] = []; json.dump(acc, open(f"{sw}/state/learn/account.json", "w"))
    b2 = BD.run(sw)
    a = next(r for r in b2["rows"] if r["id"] == "a")
    assert a["tier"] == "후보" and a["moved"] == "운용 → 후보" and b2["moved"][0]["id"] == "a"
    assert "운용" not in b2["head"] or "후보" in b2["head"]


def test_board_is_paper_only():
    assert BD.LIVE is False and "order" not in open(BD.__file__).read().lower().replace("order inside", "").replace("observation only", "")


def test_pace_fit_and_history(tmp_path, monkeypatch):
    import pandas as pd
    sw = _tree(tmp_path); monkeypatch.setattr(BD, "PACE_SINCE", "")          # rows here are synthetic, dated before the ledger fix
    j = pd.DataFrame(dict(strategy=["a"] * 365 + ["b"] * 36, entry=list(pd.date_range("2025-10-01", periods=365, freq="D", tz="UTC")) + list(pd.date_range("2025-10-01", periods=36, freq="10D", tz="UTC"))))
    j.to_pickle(f"{sw}/state/learn/journal_bt.pkl")                                                     # a: 1 / day, b: 0.1 / day
    t0 = pd.Timestamp.now("UTC") - pd.Timedelta(days=10)
    json.dump(dict(rows={f"r{i}": dict(at=str(t0 + pd.Timedelta(hours=i)), strategies=["b"]) for i in range(2)}), open(f"{sw}/state/learn/ledger.json", "w"))
    jd = json.load(open(f"{sw}/state/learn/judge.json"))
    jd["buckets_live"] = {c: dict(vol="high", trend7="down", fund="norm") for c in ("BTC", "ETH", "SOL")} | {"XRP": dict(vol="low", trend7="down", fund="norm")}
    json.dump(jd, open(f"{sw}/state/learn/judge.json", "w"))
    json.dump(dict(strategies=dict(a=dict(wins=dict(n=73, mean_bp=38.5, dims={"변동성": [dict(bucket="high", n=69, win=0.72, mean_bp=36.6)], "7일 추세": [dict(bucket="down", n=15, win=0.87, mean_bp=96.3)]})))),
              open(f"{sw}/state/learn/dossier.json", "w"))
    b = BD.build(sw); a = next(r for r in b["rows"] if r["id"] == "a"); bb = next(r for r in b["rows"] if r["id"] == "b")
    assert a["pace"]["status"] == "gap" and a["pace"]["n"] == 0 and a["pace"]["expected"] >= 9                 # a fires once a day in the backtest, 0 live in 10 days
    assert bb["pace"]["status"] == "pending"                                                                   # 0.1 / day: 1 expected, not judged yet
    assert b["market_now"] == dict(vol="high", trend7="down", fund="norm")
    assert a["fit"]["status"] == "유리" and a["fit"]["delta_bp"] == round((36.6 + 96.3) / 2 - 38.5, 1) and len(a["fit"]["hits"]) == 2
    assert any("너무 적음" in n for n in b["notes"]) and any("유리" in n for n in b["notes"])
    assert a["days_in_tier"] == 1 and a["rank_7d_ago"] is None
    lines = [json.loads(x) for x in open(f"{sw}/state/learn/board_history.jsonl")]
    assert len(lines) == len(b["rows"]) and len(BD.build(sw)["rows"]) == len(b["rows"]) and sum(1 for _ in open(f"{sw}/state/learn/board_history.jsonl")) == len(b["rows"])   # once a day


def test_tier_drop_alert_is_bad_news_only():
    from learn import readiness as R
    s = dict(verdict=dict(status="insufficient"), pace=dict(status="ok"), shadow=dict(summary={}, gate=dict(status="insufficient"), go_live_gate={}),
             board=dict(moved=[dict(id="a", from_="운용", to="약함", why="w"), dict(id="b", from_="약함", to="후보", why="up")]))
    m, _ = R.alerts(s, {})
    assert len(m) == 1 and "순위판" in m[0] and "운용 → 약함" in m[0]


def test_futile_forward_watch_drops_to_out(tmp_path, monkeypatch):
    sw = _tree(tmp_path)
    from learn import forward as FW
    monkeypatch.setattr(FW, "verdicts", lambda sw_: {"h1": dict(status="futile", why="조기 탈락 (12/30건): 연패", n=12, criteria=dict(n_min=30), sample={})})
    t = {r["id"]: (r["tier"], r["tier_why"]) for r in BD.build(sw)["rows"]}
    assert t["lab:h1"][0] == "탈락" and "조기 탈락" in t["lab:h1"][1]                                 # a backtest 'hold' does not outrank live evidence


def test_meaningful_backtests_list(tmp_path):
    sw = _tree(tmp_path); b = BD.build(sw)
    ids = [m["id"] for m in b["meaningful"]]
    assert "a" in ids and "lab:h1" in ids and "c" not in ids and "lab:h4" not in ids      # a: OOS +44, h1: +43; c, h4 negative
    assert all(BD.is_meaningful(next(r for r in b["rows"] if r["id"] == i)) for i in ids) and "뒤 구간" in b["meaningful_rule"]


def test_regime_note_does_not_flap_the_chronicle():
    w = "뒤 구간 +4.8bp 지만 관문 미달: holdout -3.4% < -2%"
    for st in ("ambiguous", "low_confidence"):
        assert BD.stable_why(f"{w}; 시장 국면 {st}: 국면 적합 점수 제외") == w
    assert BD.stable_why(f"{w}; 시장 국면 ambiguous:") == w and BD.stable_why(f"{w}; 시장 국면 low_confidence: 자동 승격 안 함") == w
    assert BD.stable_why("시장 국면 ambiguous: 국면 적합 점수 제외") == "" and BD.stable_why(w) == w and BD.stable_why(None) is None


def test_pace_counts_from_ledger_fix(tmp_path, monkeypatch):
    import pandas as pd
    now = pd.Timestamp("2026-11-08", tz="UTC")
    led = dict(rows={"old": dict(at="2026-10-22 00:00:00+00:00", strategies=["a"]), "new": dict(at="2026-11-01 00:00:00+00:00", strategies=["a"])})
    p = BD.pace(str(tmp_path), "a", {"a": 1.0}, led, now.timestamp())
    assert p["n"] == 1 and abs(p["days"] - (now - pd.Timestamp(BD.PACE_SINCE)).total_seconds() / 86400) < 0.01
