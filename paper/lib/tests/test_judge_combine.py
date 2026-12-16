"""Second judgement slice (observation only): missing scores vs zero, weight rescaling, regime low_confidence / ambiguous,
the signal combiner and its plan gates, plan states. Fixed fixtures only: no clock, no randomness, no state files."""
import copy, json, os, re, sys
import pandas as pd, pytest
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(SW, "lib"))
from learn import regime as RG, scoring as SC, plan as PL   # noqa: E402

T = pd.Timestamp("2026-10-21 02:00", tz="UTC")
CFG = json.load(open(os.path.join(SW, "config", "scoring.json")))
OKX = {k: dict(original=dict(oos=dict(n=40, win=0.6, avg_win_bp=50.0, avg_loss_bp=40.0))) for k in ("a", "b", "c", "cand")}   # own exit: loss <= win
W = CFG["weights"]


# ---------------- 1. missing vs zero, rescaled weights ----------------
def test_combine_rescales_over_available_weights():
    s = dict(historical=1.0, recent=0.5, live_shadow=None, execution=None, cost=1.0, regime_fit=None, data_quality=1.0, freshness=0.0,
             drawdown=0.2, correlation=None)
    cb = SC.combine(s, W, 0.6)
    # available weight 1+1+1+0.5+0.5 = 4 of 6; sum 3.0 rescaled x 1.5 = 4.5; minus drawdown 1.0 x 0.2
    assert cb["final"] == pytest.approx(4.3) and cb["coverage"] == pytest.approx(4 / 6, abs=1e-4) and cb["rescale"] == pytest.approx(1.5)
    assert cb["missing"] == ["live_shadow", "execution", "regime_fit", "correlation"]
    assert set(cb["available"]) == {"historical", "recent", "cost", "data_quality", "freshness"}


def test_zero_score_is_not_missing():
    base = dict(historical=1.0, recent=1.0, live_shadow=None, execution=None, cost=1.0, regime_fit=None, data_quality=1.0, freshness=1.0,
                drawdown=0.0, correlation=0.0)
    zero = dict(base, execution=0.0)
    a, b = SC.combine(base, W, 0.6), SC.combine(zero, W, 0.6)
    assert "execution" in a["missing"] and "execution" not in b["missing"]
    assert b["coverage"] > a["coverage"] and b["final"] < a["final"]          # a real 0 pulls the score down, a missing one does not
    assert a["final"] == pytest.approx(6.0) and b["final"] == pytest.approx(4.0 * 6 / 4.5, abs=1e-3)   # weight 4.5 used, sum 4.0


def test_low_coverage_gives_no_final_score():
    s = dict(historical=None, recent=None, live_shadow=None, execution=None, cost=None, regime_fit=None, data_quality=1.0, freshness=0.0,
             drawdown=0.0, correlation=None)
    cb = SC.combine(s, W, 0.6)
    assert cb["final"] is None and cb["coverage"] == pytest.approx(1 / 6, abs=1e-4)


def _bt(tier="A"):
    return dict(name="s", tf="15m", params={}, tier=tier, holdout={"lighter": {"net": 0.01}}, lighter=dict(oos=dict(net=0.05, mdd=-0.01)), oos_curve=[])


def _pat(n=60, mean=30.0, win=0.7, buckets=()):
    return dict(base_oos=dict(n=n, win=win, mean_bp=mean, pf=2.0, total=1.0), base_is=dict(win=win), buckets=list(buckets))


def _inputs(**kw):
    ks = ("a", "b")
    I = dict(bt={k: _bt() for k in ks}, patterns={k: _pat(buckets=[dict(dim="f_vol", bucket="high", n=20, shrunk=0.9)]) for k in ks},
             rolling={k: {30: dict(n=20, mean_bp=25), 14: dict(n=10, mean_bp=20)} for k in ks}, live={}, execution={},
             cost_bp=2.0, buckets={"vol": "high"}, fresh=True, zoo={"a": dict(pos={"BTC": 1.0}, mdd=0.0)}, entry_age_min={"a": 10.0},
             suspended=set(), shadow_members=set(), curves={}, market_regime="range", market_regime_status="ok", regime_usable=True)
    I.update(kw); return I


def test_score_json_shows_null_not_zero_and_insufficient_status():
    out = {x["strategy_id"]: x for x in SC.score_all(_inputs(cost_bp=None, buckets={}), CFG)}
    x = out["b"]                       # historical + recent + data + freshness = 3 of 6 weight = 50% < 60%
    assert x["final_score"] is None and x["status"] == "insufficient_data"
    assert any("최종 점수 계산 안 함" in r for r in x["reasons"])
    d = json.loads(json.dumps(x))
    assert d["scores"]["cost"] is None and d["scores"]["freshness"] == 0.0 and d["final_score"] is None
    assert "cost" in d["missing"] and "freshness" not in d["missing"]


# ---------------- 2. regime confidence and ties ----------------
FULL = dict(ret_7d=0.01, ret_24h=0.002, rv_pct=0.5, atr_pct=0.004, vol_ratio=1.0, oi_1h=0.0, funding_pct=0.5, funding_h=1.25e-5,
            cascade="unknown", basis_z=0.3, spread_bp=0.5, depth10_usd=5e6)
KIND = dict(range={}, hv=dict(rv_pct=0.9), basis=dict(basis_z=-2.5), up=dict(ret_7d=0.06, ret_24h=0.01), thin=dict(spread_bp=4.0))


def _recs(kinds):
    return [RG.classify(f"C{i}", dict(FULL, **KIND[k]) if k != "none" else {}, T) for i, k in enumerate(kinds)]


def test_market_tie_is_ambiguous_with_tie_info():
    m = RG.market(_recs(["basis", "basis", "range", "range", "hv", "none"]), T)
    assert m["regime"] == "ambiguous" and m["status"] == "ambiguous" and not m["usable"]
    assert m["tie"]["tied"] == ["basis_dislocation", "range"] and m["tie"]["votes"] == 2
    assert m["tie"]["coins"] == {"basis_dislocation": ["C0", "C1"], "range": ["C2", "C3"]}
    assert "동률" in m["basis"] and m["coins_unknown"] == ["C5"] and m["confidence"] == pytest.approx(0.33)


def test_market_low_confidence():
    m = RG.market(_recs(["range", "range", "hv", "up", "basis", "thin"]), T)
    assert m["regime"] == "range" and m["status"] == "low_confidence" and not m["usable"] and m["tie"] is None
    assert m["confidence"] == pytest.approx(0.33) and "< 0.5" in m["basis"]


def test_market_normal_confidence():
    m = RG.market(_recs(["range", "range", "range", "range", "hv", "basis"]), T)
    assert m["regime"] == "range" and m["status"] == "ok" and m["usable"] and m["confidence"] == pytest.approx(0.67)


def test_coin_low_confidence_and_no_label():
    x = dict(FULL); [x.pop(k) for k in ("oi_1h", "basis_z", "spread_bp")]           # 7 of 10 inputs
    r = RG.classify("BTC", x, T, 0.8)
    assert r["regime"] == "range" and r["status"] == "low_confidence" and r["confidence"] == 0.7 and not r["usable"]
    assert RG.classify("BTC", FULL, T, 0.8)["status"] == "ok"
    r = RG.classify("DOGE", dict(FULL, ret_7d=-0.04, ret_24h=0.03), T)              # 7d down, 24h up: no label
    assert r["regime"] == "unknown" and r["status"] == "unknown" and "방향 엇갈림" in r["basis"]
    low = [RG.classify(f"C{i}", x, T, 0.8) for i in range(6)]                       # low-confidence coins do not vote
    assert RG.market(low, T)["status"] == "unknown"


def test_low_confidence_regime_gives_no_regime_fit():
    ok = {x["strategy_id"]: x for x in SC.score_all(_inputs(), CFG)}
    lo = {x["strategy_id"]: x for x in SC.score_all(_inputs(regime_usable=False, market_regime_status="low_confidence"), CFG)}
    assert ok["a"]["scores"]["regime_fit"] == 1.0
    assert lo["a"]["scores"]["regime_fit"] is None and "regime_fit" in lo["a"]["missing"]
    assert any("국면 적합 점수 제외" in r for r in lo["a"]["reasons"])


# ---------------- 3. signal combiner and plan gates ----------------
def _coin(px=100.0, atr=0.01, dq="ok", status="ok"):
    return dict(regime="range", status=status, data_quality=dq, features=dict(close=px, atr_pct=atr))


def _scores(edge=30.0, cost=2.0, **st):
    return [dict(strategy_id=k, status=v, confidence=0.8, strategy_version="v1", tf="15m", expected_edge_bps=edge, estimated_cost_bps=cost) for k, v in st.items()]


def _sig(zoo, scores, coins=None, mkt="ok", ent=None):
    ent = ent if ent is not None else {(k, c): (str(T - pd.Timedelta("5min")), 1 if p > 0 else -1) for k, z in zoo.items() for c, p in z["pos"].items()}
    return PL.signals(T, zoo, scores, coins or {"BTC": _coin()}, ent, dict(capital_usd=1000, leverage=1.0), {"BTC": dict(min_quote=10)}, CFG,
                      dict(regime="range", status=mkt), OKX)


def test_all_gates_pass_gives_plan_with_full_structure():
    (g,) = _sig({"a": dict(pos={"BTC": 1.0})}, _scores(a="candidate"))
    assert g["decision"] == "plan" and g["final"] and all(g["gates"].values()) and g["plan_result"] == "pending"
    for k in ("entry_zone", "invalidation_price", "signal_expires_at", "expected_net_edge_bps", "confidence", "reason_codes", "risk_flags"):
        assert g[k] is not None, k
    assert g["expected_net_edge_bps"] == 28.0 and "market_regime:ok" in g["reason_codes"]
    p = PL.plan_for(g, 1000, CFG, T)
    for k in ("initial_stop", "take_profit_1", "take_profit_2", "take_profit_3", "partial_exit_ratio", "break_even_trigger",
              "trailing_stop_rule", "time_stop", "emergency_exit"):
        assert p[k] is not None, k
    assert p["state"] == "pending" and p["mode"] == "observe" and p["initial_stop"] == pytest.approx(98.0)


@pytest.mark.parametrize("st", ["rejected", "paused", "insufficient_data", "shadow_only", "active"])
def test_non_candidate_strategies_never_plan(st):
    (g,) = _sig({"a": dict(pos={"BTC": 1.0})}, _scores(**{"a": st}))
    assert g["decision"] == "reject" and g["plan_result"] == "rejected" and not g["gates"]["strategy"] and PL.plan_for(g, 1000, CFG, T) is None


def test_negative_net_edge_never_plans():
    (g,) = _sig({"a": dict(pos={"BTC": 1.0})}, _scores(edge=1.5, cost=2.0, a="selected"))
    assert g["expected_net_edge_bps"] == -0.5 and g["decision"] == "reject" and not g["final"] and PL.plan_for(g, 1000, CFG, T) is None


def test_expired_signal_no_plan():
    (g,) = _sig({"a": dict(pos={"BTC": 1.0})}, _scores(a="selected"), ent={("a", "BTC"): (str(T - pd.Timedelta("5h")), 1)})
    assert g["decision"] == "expired" and g["plan_result"] == "no_plan" and PL.plan_for(g, 1000, CFG, T) is None


@pytest.mark.parametrize("mkt,coin", [("low_confidence", "ok"), ("ambiguous", "ok"), ("ok", "low_confidence"), ("unknown", "ok")])
def test_weak_regime_only_waits(mkt, coin):
    (g,) = _sig({"a": dict(pos={"BTC": 1.0})}, _scores(a="selected"), coins={"BTC": _coin(status=coin)}, mkt=mkt)
    assert g["decision"] == "wait" and not g["final"] and g["plan_result"] == "no_plan" and not g["gates"]["regime"]
    assert PL.plan_for(g, 1000, CFG, T) is None and any("자동 승격 안 함" in r for r in g["reject_reasons"])


def test_insufficient_market_data_monitors():
    (g,) = _sig({"a": dict(pos={"BTC": 1.0})}, _scores(a="selected"), coins={"BTC": _coin(dq="insufficient", status="unknown")})
    assert g["decision"] == "monitor" and g["plan_result"] == "no_plan"


def test_same_side_merged_opposite_side_scored_not_netted():
    zoo = {"a": dict(pos={"BTC": 1.0}), "b": dict(pos={"BTC": 1.0}), "c": dict(pos={"BTC": -1.0})}
    sig = _sig(zoo, _scores(a="candidate", b="selected", c="candidate"))
    assert len(sig) == 2                                                           # one long (a+b), one short (c): both kept
    lg = next(s for s in sig if s["side"] == "long"); sh = next(s for s in sig if s["side"] == "short")
    assert sorted(lg["strategy_id"]) == ["a", "b"] and sh["strategy_id"] == ["c"]
    assert lg["conflict_score"] == pytest.approx(0.6 / 2.2, abs=1e-3) and sh["conflict_score"] == pytest.approx(1.6 / 2.2, abs=1e-3)
    assert lg["decision"] == sh["decision"] == "conflict" and lg["plan_result"] == "conflict" and lg["conflict_with"] == ["c"]
    zoo["c"]["pos"]["BTC"] = -1.0
    sig = _sig(zoo, _scores(a="candidate", b="selected", c="rejected"))                # a weak opposite signal: within the limit, flagged
    lg = next(s for s in sig if s["side"] == "long")
    assert lg["conflict_score"] == pytest.approx(0.1 / 1.7, abs=1e-3) and lg["decision"] == "plan" and any(f.startswith("conflict") for f in lg["risk_flags"])
    assert lg["confidence"] < next(s for s in _sig({"a": zoo["a"], "b": zoo["b"]}, _scores(a="candidate", b="selected")))["confidence"]


def test_min_order_and_risk_gates():
    (g,) = PL.signals(T, {"a": dict(pos={"BTC": 1.0})}, _scores(a="selected"), {"BTC": _coin()}, {("a", "BTC"): (str(T), 1)},
                      dict(capital_usd=1000, leverage=1.0), {"BTC": dict(min_quote=5000)}, CFG, dict(regime="range", status="ok"), OKX)
    assert not g["gates"]["min_order"] and g["decision"] == "reject"
    (g,) = PL.signals(T, {"a": dict(pos={"BTC": 1.0})}, _scores(a="selected"), {"BTC": _coin()}, {("a", "BTC"): (str(T), 1)},
                      dict(capital_usd=0, leverage=1.0), {"BTC": dict(min_quote=0)}, CFG, dict(regime="range", status="ok"), OKX)
    assert not g["gates"]["risk"] and g["decision"] == "reject"


# ---------------- 4. plan states ----------------
def _plan(cfg=CFG, side="long"):
    sig = dict(signal_id="s1", symbol="BTC", venue="lighter", side=side, entry_zone=dict(min=99.75, max=100.25),
               invalidation_price=98.0 if side == "long" else 102.0, max_notional_usd=5000, signal_expires_at=str(T + pd.Timedelta("1h")), _px=100.0, _atr=0.01)
    return PL.make_plan(sig, 1000, cfg, T)


def bar(i, hi, lo, cl): return dict(at=str(T + pd.Timedelta(minutes=15 * i)), high=hi, low=lo, close=cl)


def test_partial_exit_when_break_even_is_later():
    cfg = copy.deepcopy(CFG); cfg["plan"]["break_even_at_r"] = 2.0
    p = _plan(cfg)
    for b in (bar(1, 100.3, 99.9, 100.1), bar(2, 102.2, 100.0, 102.0), bar(3, 104.1, 101.9, 104.0)):
        PL.step_plan(p, b)
    assert [l["to"] for l in p["log"]] == ["pending", "open", "partial_exit", "trailing"] and p["stop"] >= 100.0
    PL.step_plan(p, bar(4, 104.0, 99.0, 99.5))
    assert p["state"] == "fully_exited" and p["remaining"] == 0.0


def test_pending_invalidated_conflict_rejected():
    p = _plan(); PL.step_plan(p, bar(1, 99.0, 97.0, 97.5))
    assert p["state"] == "invalidated" and p["filled"] == 0.0
    p = _plan(); PL.review_pending(p, None, T)
    assert p["state"] == "invalidated" and "신호 사라짐" in p["log"][-1]["reason"]
    p = _plan(); PL.review_pending(p, dict(decision="conflict", conflict_score=0.5, reject_reasons=[]), T)
    assert p["state"] == "conflict"
    p = _plan(); PL.review_pending(p, dict(decision="reject", conflict_score=0.0, reject_reasons=["비용 후 기대 엣지 없음"]), T)
    assert p["state"] == "rejected" and "엣지" in p["log"][-1]["reason"]
    p = _plan(); PL.step_plan(p, bar(1, 100.3, 99.9, 100.1)); PL.review_pending(p, None, T)
    assert p["state"] == "open"                                                    # an entered plan is not cancelled by review
    for st in ("invalidated", "conflict", "rejected"): assert st in PL.DONE and st in PL.STATES


def test_required_states_supported():
    need = {"pending", "open", "breakeven", "trailing", "partial_exit", "time_exit", "stopped", "fully_exited", "invalidated", "conflict", "rejected"}
    assert need <= set(PL.STATES) and "no_plan" in PL.PLAN_RESULTS and "no_plan" not in PL.STATES


def test_zero_plans_is_normal_summary():
    sig = _sig({"a": dict(pos={"BTC": 1.0})}, _scores(a="rejected"))
    z = PL.summary(sig, {}, [])
    assert z["active"] == 0 and z["stored"] == 0 and z["note"].startswith("플랜 0건: 정상") and z["results"] == {"rejected": 1}
    assert z["gate_fail_live"]["strategy"] == 1


def test_plan_module_writes_no_files():
    s = open(os.path.join(SW, "lib/learn/plan.py")).read()
    assert not re.search(r"open\([^)]*[\"']w", s) and "jdump" not in s and "plans.json" not in s
