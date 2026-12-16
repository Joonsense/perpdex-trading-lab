"""Whole-account replay (lib/learn/account.py), the default-plan replay (exits.default_plan), the plan gate on the exit the
plan really uses (plan.loss_evidence) and the notional size mode (plan.make_plan). Fixed fixtures only."""
import json, os, sys
import numpy as np, pandas as pd, pytest
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(SW, "lib"))
from learn import account as A, exits as X, plan as PL   # noqa: E402

CFG = json.load(open(os.path.join(SW, "config", "scoring.json")))
# the account replay may rewrite config sizing (lib/learn/account.py): tests pin the sizing they were written for
CFG["sizing"] = dict(CFG["sizing"], risk_steps_pct=[0.25, 0.5, 0.75, 1.0], start_step=0, step_up=dict(window=20, min_win_lo=0.55, min_sum_r=0.0),
                     step_down=dict(consec_losses=2, drawdown_pct=3.0), max_open_risk_pct=2.0, max_trade_risk_pct=1.0, max_leverage=1.0,
                     max_trade_gain_pct_of_balance=10.0, max_trade_gain_pct_of_margin=10.0, max_plans_per_coin=1, mode="slice", open_fit=False)
CFG["sizing"].pop("notional_steps_pct", None)
T0 = pd.Timestamp("2026-01-01", tz="UTC")


def _path(bars, side=1, e=100.0, atr=0.01):
    """One trade: bars = [(o, h, l, c)], padded to H with the last close."""
    b = list(bars) + [(bars[-1][3],) * 4] * (X.H - len(bars))
    o, h, l, c = (np.array([[x[k] for x in b]]) for k in range(4))
    return dict(side=np.array([side]), e=np.array([e]), atr=np.array([atr]), o=o, h=h, l=l, c=c, f=np.zeros((1, X.H)), cf=np.zeros((1, X.H)),
                orig=np.array([X.H]), far={}, cost=0.0)


PLAN = dict(CFG["plan"], stop_atr=2.0, tp_r=[1.0, 2.0, 3.0], tp_ratio=[0.33, 0.33, 0.34], break_even_at_r=1.0, trail_atr=1.5, time_stop_bars=16)


def test_default_plan_stop_gap_and_break_even():
    r, k = X.default_plan(_path([(99.5, 99.8, 97.0, 97.5)]), PLAN)                 # stop 98 touched: fills at the stop
    assert r[0] == pytest.approx(-0.02) and k[0] == 1
    r, _ = X.default_plan(_path([(96.0, 96.5, 95.0, 96.0)]), PLAN)                 # gap through the stop: the worse open
    assert r[0] == pytest.approx(-0.04)
    r, _ = X.default_plan(_path([(100, 102.1, 99.5, 101), (101, 101.2, 99.9, 100.5)]), PLAN)   # TP1 (+2%) on 33%, then stop at entry
    assert r[0] == pytest.approx(0.33 * 0.02)
    r, k = X.default_plan(_path([(100, 100.5, 99.5, 100.2)] * 20), PLAN)           # nothing hit: time exit at the 16th bar's close
    assert r[0] == pytest.approx(0.002) and k[0] == 16


def test_ladder_matches_plan_sizing():
    rng = np.random.default_rng(3); rs = list(np.round(rng.choice([0.8, 1.0, -1.0, 0.5], size=120, p=[0.35, 0.3, 0.25, 0.1]), 2))
    plans = {f"p{i}": dict(state="fully_exited" if r > 0 else "stopped", filled=1.0, realized_r=r, risk_amount=2.5 + i % 7, symbol="BTC", remaining=0.0,
                           log=[dict(at=str(T0 + pd.Timedelta(minutes=i)), to="x")]) for i, r in enumerate(rs)}
    z = PL.sizing(plans, CFG, 1000.0)
    L = A.Ladder(CFG["sizing"]["risk_steps_pct"], CFG["sizing"].get("start_step", 0), A.policy_of(CFG), 1000.0)
    for i, r in enumerate(rs): L.close(r, r * (2.5 + i % 7), i)
    assert L.step == z["step"] and L.bal == pytest.approx(z["balance"]) and len(L.hist) >= len(z["history"])


def _trades(rows):
    t = pd.DataFrame(rows, columns=["strategy", "coin", "side", "entry_h", "exit_h", "ret", "risk", "tp1"])
    t["entry"] = T0 + pd.to_timedelta(t.entry_h, "h"); t["exit"] = T0 + pd.to_timedelta(t.exit_h, "h")
    t["exit_kind"] = "rule"; t["f_vol"] = "mid"; t["f_fund"] = "norm"; t["side_lbl"] = np.where(t.side > 0, "long", "short")
    return t.drop(columns=["entry_h", "exit_h"])


def test_replay_gates_and_size_modes():
    T = _trades([("s", "BTC", 1, 0, 2, 0.01, 0.01, np.nan), ("s", "BTC", 1, 1, 3, 0.01, 0.01, np.nan),      # 2nd: same coin still open
                 ("s", "ETH", -1, 1, 3, -0.005, 0.01, np.nan)])
    pol = dict(A.policy_of(CFG), size=("slice", None), max_open_risk_pct=2.0)
    r = A.simulate(T, CFG, pol, None, None, 1000.0, n_scored=19)
    assert r["n"] == 2 and r["skipped"] == {"같은 코인 플랜 진행 중": 1}
    assert r["caps"]["slice"] == 2 and r["final"] == pytest.approx(1000 + 1000 / 19 * 0.01 - 1000 / 19 * 0.005, abs=0.01)   # 0.25% / 1% stop = $250, cut to $52.6
    r = A.simulate(T, CFG, dict(pol, size=("risk", None)), None, None, 1000.0)
    assert r["caps"]["slice"] == 0 and r["final"] == pytest.approx(1000 + 250 * 0.01 - 250 * 0.005)
    r = A.simulate(T, CFG, dict(pol, size=("notional", (5.0, 10.0))), None, None, 1000.0)
    assert r["final"] == pytest.approx(1000 + 50 * 0.01 - 50 * 0.005)                                       # 5% of the balance
    r = A.simulate(T, CFG, dict(pol, size=("risk", None), max_open_risk_pct=0.3), None, None, 1000.0)
    assert r["n"] == 1 and r["skipped"].get("열린 위험 한도") == 1                                          # 0.25 + 0.25 > 0.3


def test_policy_roundtrip():
    for p in A.grid()[:20] + A.grid()[-20:]:
        assert A.policy_of(A.apply_policy(CFG, p)) == p


def test_loss_evidence_uses_the_default_plan():
    S = {"a": dict(status="candidate")}
    ex = {"a": dict(original=dict(oos=dict(n=40, avg_win_bp=50.0, avg_loss_bp=40.0)),                         # own exit fine ...
                    default_plan=dict(is_=dict(n=80, sum_bp=-300.0), oos=dict(n=30, sum_bp=200.0, avg_win_bp=60.0, avg_loss_bp=50.0)))}
    le = PL.loss_evidence(["a"], S, ex, None)
    assert not le["ok"] and "기본" in le["source"] and le["cum"]["is_sum_bp"] == -300.0     # ... but the plan it really runs lost in sample
    ex["a"]["default_plan"]["is_"]["sum_bp"] = 100.0
    assert PL.loss_evidence(["a"], S, ex, None)["ok"]
    ex["a"]["default_plan"]["oos"]["avg_loss_bp"] = 70.0
    assert not PL.loss_evidence(["a"], S, ex, None)["ok"]
    del ex["a"]["default_plan"]
    assert PL.loss_evidence(["a"], S, ex, None)["ok"] and "원래" in PL.loss_evidence(["a"], S, ex, None)["source"]   # old exits.json


def test_make_plan_notional_mode():
    cfg = json.loads(json.dumps(CFG)); cfg["sizing"]["mode"] = "notional"; cfg["sizing"]["notional_steps_pct"] = [5.0, 10.0]
    rule = dict(tp=3.0, sl=3.0, T=4, sig=True, be=None)
    sig = dict(signal_id="s1", symbol="BTC", venue="lighter", side="long", entry_zone=dict(min=99.75, max=100.25), invalidation_price=97.0,
               max_notional_usd=50.0, signal_expires_at=str(T0 + pd.Timedelta("1h")), _px=100.0, _atr=0.01,
               exit_rule=dict(rule=rule, strategy="a", source="a · 전체", oos=None, original_oos=None), decision="plan", gates={k: True for k in PL.GATES})
    SZ = PL.sizing({}, cfg, 1000.0)
    assert SZ["notional_pct"] == 5.0 and PL.nominal_risk_pct(sig, cfg, SZ) == pytest.approx(0.15)
    p = PL.make_plan(sig, 1000.0, cfg, T0, PL.nominal_risk_pct(sig, cfg, SZ), SZ["notional_pct"])
    assert p["position_size"] * 100 == pytest.approx(50.0) and p["risk_pct"] == pytest.approx(0.15)      # $50 = 5%, the slice is not used
    p = PL.make_plan(sig, 1000.0, cfg, T0, None, 50.0)                                                     # 50%: risk 1.5% > 1% cap
    assert p["risk_pct"] == pytest.approx(1.0) and any("1회 위험" in c for c in p["size_caps"])
    assert PL.sizing({}, CFG, 1000.0)["notional_pct"] is None                                              # slice mode: unchanged


def test_fallback_exit_keeps_money_and_needs_oos():
    n = 100; is_m = np.arange(n) < 70; i = np.arange(n)
    good = np.where(i % 2 == 0, 0.004, -0.003)                       # 50% wins, keeps the money, loss <= win
    bad = np.where(i % 2 == 0, 0.002, -0.004)
    R = np.stack([bad] * len(X.RULES)); Hd = np.full((len(X.RULES), n), 10)
    R[X.RULES.index(X.FALLBACK[2])] = good
    f = X.fallback(R, Hd, bad, np.full(n, 10), is_m)
    assert f["status"] == "validated" and f["kind"] == "rule" and f["rule"] == X.FALLBACK[2]
    ex = {"s": dict(status="not_better", fallback=f)}
    assert X.rule_for(ex, "s", "mid")[0] == X.FALLBACK[2] and "대체 청산" in X.rule_for(ex, "s", None)[1]
    R[X.RULES.index(X.FALLBACK[2])] = np.where(is_m, good, bad)        # out of sample it loses: not validated, default plan stays
    f = X.fallback(R, Hd, bad, np.full(n, 10), is_m)
    assert f["status"] == "none" and X.rule_for({"s": dict(status="not_better", fallback=f)}, "s", None)[0] is None


def test_membership_drops_a_strategy_that_lowers_win_rate():
    rows, h = [], 0
    for k in range(40):                                               # a: 75% wins, never overlaps b's coin
        rows.append(("a", "BTC", 1, h, h + 1, 0.01 if k % 4 else -0.008, 0.01, np.nan)); h += 2
    for k in range(40):                                               # b: earns, but 40% wins
        rows.append(("b", "ETH", 1, 2 * k, 2 * k + 1, 0.02 if k % 5 < 2 else -0.009, 0.01, np.nan))
    T = _trades(rows); split = T0 + pd.Timedelta(hours=60)
    m = A.membership(T, CFG, split, ["b", "a"], None, None)
    assert m["kept"] == ["a"] and [r["strategy"] for r in m["rows"]] == ["a", "b"]
    assert any("승률 하한" in c["name"] and not c["ok"] for c in m["rows"][1]["checks"])


def test_account_gate_blocks_non_members():
    g = {k: True for k in PL.GATES}
    assert PL.decide(g) == "plan" and "account" in PL.HARD
    assert PL.decide(dict(g, account=False)) == "reject"


def test_signals_reject_strategy_outside_the_account():
    sys.path.insert(0, HERE)
    import test_sizing as TS
    coin = dict(regime="range", status="ok", data_quality="ok", features=dict(close=100.0, atr_pct=0.01))
    sc = [dict(strategy_id="a", status="candidate", confidence=0.8, strategy_version="v", tf="15m", expected_edge_bps=30.0, estimated_cost_bps=2.0)]
    args = (TS.T, {"a": dict(pos={"BTC": 1.0})}, sc, {"BTC": coin}, {("a", "BTC"): (str(TS.T), 1)}, dict(capital_usd=1000, leverage=1.0),
            {"BTC": dict(min_quote=10)}, TS.CFG, dict(regime="range", status="ok"), TS.OKX, None, None, None)
    assert PL.signals(*args)[0]["decision"] == "plan"                                  # no account replay yet: not blocked
    assert PL.signals(*args, ["a"])[0]["decision"] == "plan"
    s = PL.signals(*args, ["b"])[0]
    assert s["decision"] == "reject" and not s["gates"]["account"] and any("계좌 편입 안 됨" in r for r in s["reject_reasons"])


def test_membership_retries_and_holdout_sample():
    rows = []
    for k in range(40):                                               # b alone loses in sample; a keeps; b still refused after a
        rows.append(("a", "BTC", 1, 2 * k, 2 * k + 1, 0.01 if k % 4 else -0.008, 0.01, np.nan))
        rows.append(("b", "ETH", 1, 2 * k, 2 * k + 1, -0.004 if k < 28 else 0.03, 0.01, np.nan))
    T = _trades(rows); split = T0 + pd.Timedelta(hours=56)
    H = _trades([("a", "BTC", 1, 200 + 2 * k, 201 + 2 * k, 0.01 if k % 3 else -0.005, 0.01, np.nan) for k in range(12)])
    m = A.membership(T, CFG, split, ["b", "a"], hold=H)
    assert m["kept"] == ["a"] and m["samples"] == ["앞 구간", "뒤 구간", "holdout", "1년 연속"] and m["rows"][0]["year"]["n"] == 40
    rb = [r for r in m["rows"] if r["strategy"] == "b"][0]
    assert rb["with_"] == ["a"] and rb["hold"] is not None                                    # retried with a kept
    H2 = _trades([("a", "BTC", 1, 200 + 2 * k, 201 + 2 * k, -0.01, 0.01, np.nan) for k in range(12)])
    assert A.membership(T, CFG, split, ["a"], hold=H2)["kept"] == []                           # loses in the holdout: not kept
    H3 = H2.iloc[:5]
    assert A.membership(T, CFG, split, ["a"], hold=H3)["kept"] == ["a"]                         # < HOLD_MIN holdout trades: recorded only


def test_open_fit_takes_the_plan_smaller_instead_of_skipping():
    assert PL.fit_share(0.5, 1.0, 2.0, False) == 1.0
    assert PL.fit_share(0.5, 1.8, 2.0, False) is None
    assert PL.fit_share(0.5, 1.8, 2.0, True) == pytest.approx(0.4)          # 0.2 of room = 40% of the plan's risk
    assert PL.fit_share(0.5, 1.95, 2.0, True) is None                         # 10% < FIT_MIN
    T = _trades([("s", "BTC", 1, 0, 3, 0.01, 0.01, np.nan), ("s", "ETH", 1, 1, 3, 0.01, 0.01, np.nan)])
    pol = dict(A.policy_of(CFG), size=("risk", None), max_open_risk_pct=0.4)
    r = A.simulate(T, CFG, pol, None, None, 1000.0)
    assert r["n"] == 1 and r["skipped"].get("열린 위험 한도") == 1
    r = A.simulate(T, CFG, dict(pol, open_fit=True), None, None, 1000.0)
    assert r["n"] == 2 and r["caps"]["fit"] == 1 and r["final"] == pytest.approx(1000 + 250 * 0.01 + 150 * 0.01, abs=0.01)   # 2nd at 0.15/0.25


def test_event_cap_shares_one_budget_across_a_cascade():
    """Five fade entries within an hour (a market-wide cascade): with max_x 2 the event takes two trades' notional in all,
    later entries are cut to fit or skipped; an entry after the window opens a new event."""
    rows = [("liquidation_cascade_fade", c, 1, h, h + 3, 0.01, 0.01, np.nan) for c, h in (("BTC", 0), ("ETH", 0.2), ("SOL", 0.4), ("XRP", 0.6), ("DOGE", 0.8))]
    rows.append(("liquidation_cascade_fade@x", "AAVE", 1, 0.9, 4, 0.01, 0.01, np.nan))           # the extra coins share the family's event
    rows.append(("liquidation_cascade_fade", "SUI", 1, 5.0, 8, 0.01, 0.01, np.nan))                # 4 h later: a new event
    T = _trades(rows)
    pol = dict(A.policy_of(CFG), size=("notional", (5.0,)), max_open_risk_pct=100.0, open_fit=False)
    r0 = A.simulate(T, CFG, pol, None, None, 1000.0)
    assert r0["n"] == 7 and r0["caps"]["event"] == 0
    r2 = A.simulate(T, CFG, dict(pol, event_cap=dict(window_h=1.0, max_x=2.0)), None, None, 1000.0)
    assert r2["n"] == 3 and r2["skipped"]["사건 한도"] == 4 and r2["caps"]["event"] == 0              # BTC, ETH take the budget, SUI opens a new event
    r15 = A.simulate(T, CFG, dict(pol, event_cap=dict(window_h=1.0, max_x=1.5)), None, None, 1000.0)
    assert r15["n"] == 3 and r15["caps"]["event"] == 1                                              # ETH is cut to half a notional
    assert A.policy_of(A.apply_policy(CFG, dict(pol, event_cap=dict(window_h=1.0, max_x=1.5))))["event_cap"] == dict(window_h=1.0, max_x=1.5)
    assert A.policy_of(A.apply_policy(CFG, pol))["event_cap"] is None


def test_event_cap_study_reads_the_pre_registered_rule():
    rows = [("liquidation_cascade_fade", c, 1, h, h + 3, r, 0.01, np.nan) for h in range(0, 3000, 30) for c, r in (("BTC", 0.012), ("ETH", 0.008))]
    rows += [("liquidation_cascade_fade@x", c, 1, h + 0.2, h + 3, r, 0.01, np.nan) for h in range(0, 3000, 30) for c, r in (("AAVE", 0.01), ("LINK", -0.03))]
    T = _trades(rows); split = T0 + pd.Timedelta(hours=2000)
    cfg = json.loads(json.dumps(CFG)); cfg["sizing"].update(mode="notional", notional_steps_pct=[5.0, 10.0], open_fit=True)
    out = A.event_cap_study(T, cfg, split, ["liquidation_cascade_fade", "liquidation_cascade_fade@x"], None, None, 19, 1000.0)
    assert [r["max_x"] for r in out["rows"]] == [None, 1.0, 2.0, 3.0] and out["status"] in ("worth_proposing", "not_better") and out["frozen_note"]
    assert all("kept" in r and "year" in r for r in out["rows"])
