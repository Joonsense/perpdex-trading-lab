"""Exit rules (paper): replay accounting on fixed price paths, the win-rate choice with profit guards and out-of-sample check,
rule lookup, plans built from a validated rule, the held-position view. Fixed fixtures only."""
import json, os, sys
import numpy as np, pandas as pd, pytest
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(SW, "lib"))
from learn import exits as X, plan as PL   # noqa: E402

H = X.H
CFG = json.load(open(os.path.join(SW, "config", "scoring.json")))
T = pd.Timestamp("2026-10-21 02:00", tz="UTC")


def P_of(rows, side=1, e=100.0, atr=0.01, orig=10, fund=0.0, cost=0.0):
    """rows: list of (open, high, low, close) for the first bars; the rest repeat the last close flat."""
    o = np.full(H, rows[-1][3]); h = o.copy(); l = o.copy(); c = o.copy()
    for i, (a, b, d, z) in enumerate(rows): o[i], h[i], l[i], c[i] = a, b, d, z
    f = np.full(H, fund)
    P = dict(side=np.array([side]), e=np.array([e]), atr=np.array([atr]), o=o[None], h=h[None], l=l[None], c=c[None], f=f[None],
             orig=np.array([orig]), far={}, cost=np.array([cost]))
    P["cf"] = np.cumsum(P["f"], axis=1); return P


def test_take_profit_stop_tie_gap_time_and_signal():
    r = X.evaluate(P_of([(100, 101.2, 99.9, 101)]), tp=1.0, sl=2.0, T=8, sig=False)[0]
    assert r == pytest.approx(0.01)                                                   # TP at exactly +1 ATR
    r = X.evaluate(P_of([(100, 101.5, 97.5, 100)]), tp=1.0, sl=2.0, T=8, sig=False)[0]
    assert r == pytest.approx(-0.02)                                                  # both touched in one bar: the stop
    r = X.evaluate(P_of([(100, 100.2, 99.8, 100), (96, 96.5, 95, 96)]), tp=1.0, sl=2.0, T=8, sig=False)[0]
    assert r == pytest.approx(-0.04)                                                  # gap through the stop: the worse open
    r = X.evaluate(P_of([(100, 100.5, 99.5, 100.3)] * 3 + [(100.3, 100.6, 100.1, 100.4)]), tp=None, sl=2.0, T=4, sig=False)[0]
    assert r == pytest.approx(0.004)                                                  # time exit at the close of bar T
    r = X.evaluate(P_of([(100, 100.5, 99.5, 100.2)] * 2 + [(100.2, 100.5, 100, 100.4)] * 8, orig=2), tp=None, sl=2.0, T=8, sig=True)[0]
    assert r == pytest.approx(0.002)                                                  # the strategy exited first
    r = X.evaluate(P_of([(100, 100.2, 98.8, 99)], side=-1), tp=1.0, sl=2.0, T=8, sig=False)[0]
    assert r == pytest.approx(0.01)                                                   # short mirror
    r = X.evaluate(P_of([(100, 101.2, 99.9, 101)], fund=0.0001, cost=0.0004), tp=1.0, sl=2.0, T=8, sig=False)[0]
    assert r == pytest.approx(0.01 - 0.0004 - 0.0001)                                 # cost both ways and funding paid by a long


def test_choice_needs_profit_not_only_win_rate():
    rng = np.random.default_rng(7)                                                    # fixed seed: a fixture, not a random test
    n = 400; is_m = np.arange(n) < 280
    pennies = np.where(rng.random(n) < 0.93, 0.0002, -0.006)                         # 93% wins, ~-2bp a trade
    solid = np.where(rng.random(n) < 0.70, 0.004, -0.004)                             # 70% wins, +16bp a trade
    base = np.where(rng.random(n) < 0.55, 0.004, -0.004)
    R = np.stack([pennies, solid] + [base] * (len(X.RULES) - 2))
    res = X.choose(R, base, is_m)
    assert res["status"] == "validated" and res["rule"] == X.RULES[1] and res["oos"]["win"] > res["original"]["oos"]["win"]


def test_choice_rejects_oos_failure_and_small_samples():
    n = 200; is_m = np.arange(n) < 140
    good_is_bad_oos = np.where(is_m, 0.004, -0.002); base = np.full(n, 0.001)
    R = np.stack([good_is_bad_oos] + [base] * (len(X.RULES) - 1))
    res = X.choose(R, base, is_m)
    assert res["status"] == "not_better" and "뒤 구간" in res["why"]
    small = X.choose(R[:, :20], base[:20], is_m[:20])
    assert small["status"] == "insufficient" and small["rule"] is None


def test_rule_lookup_order():
    ex = {"a": dict(status="validated", rule=dict(tp=1.0, sl=4.0, T=4, sig=True), by_vol={"high": dict(status="validated", rule=dict(tp=0.5, sl=4.0, T=64, sig=False))}),
          "b": dict(status="not_better", rule=None, by_vol={})}
    assert X.rule_for(ex, "a", "high")[0]["tp"] == 0.5 and X.rule_for(ex, "a", "mid")[0]["tp"] == 1.0
    assert X.rule_for(ex, "b", "high")[0] is None and X.rule_for(None, "a", None)[0] is None


def _sig(rule):
    ex = None if rule is None else dict(rule=rule, strategy="a", source="a · 전체", oos=None, original_oos=None)
    return dict(signal_id="s1", symbol="BTC", venue="lighter", side="long", entry_zone=dict(min=99.75, max=100.25), invalidation_price=96.0,
                max_notional_usd=5000, signal_expires_at=str(T + pd.Timedelta("1h")), _px=100.0, _atr=0.01, exit_rule=ex)


def test_plan_from_validated_rule():
    p = PL.make_plan(_sig(dict(tp=1.0, sl=4.0, T=4, sig=True)), 1000, CFG, T)
    assert p["take_profit_1"] == pytest.approx(101.0) and p["take_profit_2"] is None and p["partial_exit_ratio"] == [1.0]
    assert p["initial_stop"] == 96.0 and p["time_stop"]["bars"] == 4 and p["exit_on_signal"] and p["break_even_trigger"] is None
    assert p["position_size"] == pytest.approx(10 / 4.0) and "청산 규칙" in p["log"][0]["reason"]
    PL.step_tick(p, T + pd.Timedelta("1min"), 100.0); PL.step_tick(p, T + pd.Timedelta("2min"), 101.1)
    assert p["state"] == "fully_exited" and p["realized_r"] == pytest.approx(0.25)     # +1 ATR = 1/4 R, all out at once
    p = PL.make_plan(_sig(dict(tp=1.0, sl=4.0, T=4, sig=True)), 1000, CFG, T); PL.step_tick(p, T + pd.Timedelta("1min"), 100.0)
    PL.review_open(p, None, T + pd.Timedelta("5min"), 100.4)
    assert p["state"] == "fully_exited" and "전략 청산 신호" in p["log"][-1]["reason"]
    p = PL.make_plan(_sig(None), 1000, CFG, T); assert p["take_profit_3"] is not None and p.get("exit_rule") is None   # default plan


def test_signal_takes_rule_of_candidate_member_and_flags_missing():
    ex = {"rej": dict(status="validated", rule=dict(tp=0.5, sl=4.0, T=64, sig=False), by_vol={}),
          "cand": dict(status="validated", rule=dict(tp=1.0, sl=3.0, T=4, sig=True), by_vol={})}
    sc = [dict(strategy_id=k, status=s, confidence=0.8, strategy_version="v", tf="15m", expected_edge_bps=30.0, estimated_cost_bps=2.0) for k, s in (("rej", "rejected"), ("cand", "candidate"))]
    coin = dict(regime="range", status="ok", data_quality="ok", features=dict(close=100.0, atr_pct=0.01), vol_bucket="mid")
    (g,) = PL.signals(T, {"rej": dict(pos={"BTC": 1.0}), "cand": dict(pos={"BTC": 1.0})}, sc, {"BTC": coin}, {("cand", "BTC"): (str(T), 1)},
                      dict(capital_usd=1000, leverage=1.0), {"BTC": dict(min_quote=10)}, CFG, dict(regime="range", status="ok"), ex)
    assert g["exit_rule"]["strategy"] == "cand" and g["invalidation_price"] == pytest.approx(97.0)
    (g,) = PL.signals(T, {"cand": dict(pos={"BTC": 1.0})}, sc[1:], {"BTC": coin}, {("cand", "BTC"): (str(T), 1)},
                      dict(capital_usd=1000, leverage=1.0), {"BTC": dict(min_quote=10)}, CFG, dict(regime="range", status="ok"), {})
    assert g["exit_rule"] is None and any("청산 규칙 미검증" in f for f in g["risk_flags"])


@pytest.mark.parametrize("px,held_h,action", [(101.2, 0.5, "take_profit"), (95.9, 0.5, "stop"), (100.3, 2.0, "time_exit"), (100.3, 0.5, "hold")])
def test_position_view_actions(px, held_h, action):
    ex = {"a": dict(status="validated", rule=dict(tp=1.0, sl=4.0, T=4, sig=True), by_vol={})}
    coin = dict(features=dict(close=px, atr_pct=0.01), live=dict(price=px, price_source="lighter"))
    ent = {("a", "BTC"): (str(T - pd.Timedelta(hours=held_h)), 1, 100.0)}
    (r,) = PL.position_view({"a": dict(pos={"BTC": 1.0})}, ent, {"BTC": coin}, ex, [dict(strategy_id="a", status="candidate")], T)
    assert r["action"] == action and r["take_profit"] == pytest.approx(101.0) and r["stop"] == pytest.approx(96.0)


def test_position_view_without_rule_or_entry():
    coin = dict(features=dict(close=100.0, atr_pct=0.01))
    rows = PL.position_view({"a": dict(pos={"BTC": -1.0, "ETH": 1.0})}, {("a", "BTC"): (str(T), -1, 101.0)}, {"BTC": coin, "ETH": coin}, {}, [], T)
    by = {r["symbol"]: r for r in rows}
    assert by["BTC"]["action"] == "hold_original" and by["BTC"]["pnl_bp"] == pytest.approx(99.0, abs=0.1)
    assert by["ETH"]["action"] == "unknown" and "진입가 모름" in by["ETH"]["why"]


def test_fit_end_to_end_on_fixed_frame():
    n = 3000; idx = pd.date_range("2026-01-01", periods=n, freq="15min", tz="UTC")
    c = 100 * (1 + 0.004 * np.sin(np.arange(n) / 6))
    df = pd.DataFrame(dict(open=np.r_[c[0], c[:-1]], high=c * 1.002, low=c * 0.998, close=c, hlfund_rate=0.0), index=idx)
    ent = idx[20:2900:24]
    j = pd.DataFrame(dict(strategy="s", coin="BTC", entry=ent, exit=ent + pd.Timedelta("2h"), side=1, f_vol="mid"))
    out = X.fit(j, lambda coin, tf: df, lambda coin: 0.0001, idx[2000])
    r = out["s"]
    assert r["n_paths"] == len(ent) and r["status"] in ("validated", "not_better", "insufficient") and "original" in r
    assert r["n_is"] + r["n_oos"] == r["n_paths"]


def test_exits_module_paper_only():
    s = open(os.path.join(SW, "lib/learn/exits.py")).read()
    assert "LIVE = False" in s and "create_order" not in s and "sendTx" not in s


def test_average_loss_never_bigger_than_average_win():
    n = 400; i = np.arange(n); is_m = i < 280
    big_loss = np.where(i % 10 < 9, 0.0030, -0.0060)      # 90% wins, +21bp a trade, but a loss is twice a win: never chosen
    even = np.where(i % 10 < 7, 0.0040, -0.0035)          # 70% wins, loss < win
    base = np.where(i % 2 == 0, 0.003, -0.002)
    R = np.stack([big_loss, even] + [base] * (len(X.RULES) - 2))
    res = X.choose(R, base, is_m)
    assert res["rule"] == X.RULES[1] and res["status"] == "validated" and res["oos"]["avg_loss_bp"] <= res["oos"]["avg_win_bp"]
    ck = {c["name"]: c["ok"] for c in res["verdict"]["checks"]}
    assert set(ck) == {"표본", "승률 하한", "평균 손실 <= 평균 이익", "거래당 이익", "PF", "누적 이익"} and all(ck.values())
    only_big = X.choose(np.stack([big_loss] * len(X.RULES)), base, is_m)
    assert only_big["status"] == "not_better" and only_big["rule"] is None and "평균 손실" in only_big["why"]
    assert X.loss_ok(dict(n=5, avg_win_bp=10.0, avg_loss_bp=None)) and not X.loss_ok(dict(n=5, avg_win_bp=None, avg_loss_bp=10.0))


def test_loss_size_gate_rejects_plans():
    sc = [dict(strategy_id="cand", status="candidate", confidence=0.8, strategy_version="v", tf="15m", expected_edge_bps=30.0, estimated_cost_bps=2.0)]
    coin = dict(regime="range", status="ok", data_quality="ok", features=dict(close=100.0, atr_pct=0.01), vol_bucket="mid")
    run = lambda ex: PL.signals(T, {"cand": dict(pos={"BTC": 1.0})}, sc, {"BTC": coin}, {("cand", "BTC"): (str(T), 1)},
                                dict(capital_usd=1000, leverage=1.0), {"BTC": dict(min_quote=10)}, CFG, dict(regime="range", status="ok"), ex)[0]
    bad = run({"cand": dict(status="not_better", original=dict(oos=dict(n=40, win=0.8, avg_win_bp=20.0, avg_loss_bp=60.0)))})
    assert not bad["gates"]["loss_size"] and bad["decision"] == "reject" and any("평균 손실 60.0bp > 평균 이익 20.0bp" in r for r in bad["reject_reasons"])
    none = run({})
    assert not none["gates"]["loss_size"] and none["decision"] == "reject" and any("청산 성적 없음" in r for r in none["reject_reasons"])
    good = run({"cand": dict(status="validated", rule=dict(tp=3.0, sl=3.0, T=4, sig=True), by_vol={},
                             oos=dict(n=40, win=0.75, avg_win_bp=80.0, avg_loss_bp=70.0), original=dict(oos=dict(n=40, win=0.8, avg_win_bp=20.0, avg_loss_bp=60.0)))})
    assert good["gates"]["loss_size"] and good["decision"] == "plan" and good["loss_check"]["source"].endswith("새 청산 뒤 구간")


def test_entry_filter_raises_win_rate_and_validates_out_of_sample():
    from learn import entry as N
    n = 600; i = np.arange(n); is_m = i < 420
    sess = np.where(i % 4 == 0, "asia", "us")                                       # asia: 40% wins, the rest 80%
    win = np.where(sess == "asia", i % 10 < 4, i % 5 != 1)
    ret = np.where(win, 0.0040, -0.0030)
    rows = pd.DataFrame({d: "x" for d in N.DIMS}, index=range(n)); rows["f_session"] = sess
    rows["entry"] = pd.date_range("2025-10-01", periods=n, freq="14h", tz="UTC")              # spread over ~11 months
    res = N.choose(ret, rows, is_m)
    assert res["status"] == "validated" and [r["label"] for r in res["rules"]] == ["세션 asia"]
    assert res["after"]["oos"]["win"] > res["before"]["oos"]["win"] and len(res["verdict"]["checks"]) == 10
    assert res["monthly"]["stable"] and res["monthly"]["counted"] >= 4
    assert N.blocked({"s": res}, "s", dict(session="asia"), "long")[0] and not N.blocked({"s": res}, "s", dict(session="us"), "long")[0]
    assert N.blocked({"s": res}, "s", None, "long")[0] and not N.blocked({}, "s", None, "long")[0]
    flat = N.choose(np.where(i % 7 != 1, 0.004, -0.003), rows, is_m)              # wins unrelated to session: no filter
    assert flat["status"] == "not_better" and not flat["rules"]


def test_entry_filter_gate_rejects_signal():
    sc = [dict(strategy_id="cand", status="candidate", confidence=0.8, strategy_version="v", tf="15m", expected_edge_bps=30.0, estimated_cost_bps=2.0)]
    coin = dict(regime="range", status="ok", data_quality="ok", features=dict(close=100.0, atr_pct=0.01), vol_bucket="mid")
    ex = {"cand": dict(status="not_better", original=dict(oos=dict(n=40, win=0.6, avg_win_bp=50.0, avg_loss_bp=40.0)))}
    ef = {"cand": dict(status="validated", rules=[dict(dim="f_session", bucket="asia", label="세션 asia")])}
    run = lambda bk: PL.signals(T, {"cand": dict(pos={"BTC": 1.0})}, sc, {"BTC": coin}, {("cand", "BTC"): (str(T), 1)},
                                dict(capital_usd=1000, leverage=1.0), {"BTC": dict(min_quote=10)}, CFG, dict(regime="range", status="ok"), ex, None, ef, bk)[0]
    g = run({"BTC": dict(session="asia")})
    assert not g["gates"]["entry_filter"] and g["decision"] == "reject" and any("세션 asia 구간은 건너뜀" in r for r in g["reject_reasons"])
    assert run({"BTC": dict(session="us")})["decision"] == "plan"
    assert run({})["decision"] == "reject"                                           # validated filter, no bucket data: closed


def test_holdout_failure_turns_rule_and_filter_off():
    from learn import entry as N
    ex = {"a": dict(status="validated", rule=dict(tp=3.0, sl=3.0, T=4, sig=True), by_vol={}, holdout_status="fail")}
    assert X.rule_for(ex, "a", "mid")[0] is None and "holdout" in X.rule_for(ex, "a", "mid")[1]
    ef = {"a": dict(status="validated", rules=[dict(dim="f_session", bucket="asia", label="세션 asia")], holdout_status="fail")}
    assert N.blocked(ef, "a", dict(session="asia"), "long") == (False, None)


def test_holdout_check_verdicts():
    from learn import holdx as HX
    n = 30; idx = pd.date_range("2026-10-02", periods=400, freq="15min", tz="UTC")
    rows = []
    for i in range(n):
        e = idx[10 + i * 10]
        rows.append(dict(strategy="a", coin="BTC", tf="15m", entry=e, exit=e + pd.Timedelta("1h"), decided=e - pd.Timedelta("15min"), side=1,
                         f_vol="mid", f_session="asia" if i % 3 == 0 else "us", side_lbl="long", x_ofi15="na", x_ofi1h="na", x_fgap="na"))
    j = pd.DataFrame(rows)
    up = np.linspace(100, 140, len(idx))                                             # steady rise: long trades win
    df = pd.DataFrame(dict(open=up, high=up * 1.002, low=up * 0.999, close=up), index=idx)
    ex = {"a": dict(status="validated", rule=dict(tp=None, sl=4.0, T=8, sig=False), by_vol={})}
    r = HX.check(j, {"BTC": df}, lambda c: 0.0, ex, {})["a"]
    assert r["status"] in ("pass", "better_but_losing") and r["n"] >= n - 2 and r["exit"]["mean_bp"] > r["original"]["mean_bp"] and r["has_exit"]
    few = HX.check(j.iloc[:5], {"BTC": df}, lambda c: 0.0, ex, {})["a"]
    assert few["status"] == "insufficient"
    down = pd.DataFrame(dict(open=up[::-1], high=up[::-1] * 1.001, low=up[::-1] * 0.995, close=up[::-1]), index=idx)
    bad = HX.check(j, {"BTC": down}, lambda c: 0.0, ex, {})["a"]                     # the longer hold loses more than the original
    assert bad["status"] == "fail"


def test_profit_lock_turns_a_loser_into_a_small_win():
    rows = [(100, 100.6, 99.9, 100.5), (100.5, 100.6, 99.0, 99.2)] + [(99.2, 99.3, 99.1, 99.2)] * 4
    lose = X.evaluate(P_of(rows, cost=0.0004), tp=1.0, sl=2.0, T=8, sig=False)[0]
    lock = X.evaluate(P_of(rows, cost=0.0004), tp=1.0, sl=2.0, T=8, sig=False, be=0.5)[0]
    assert lose < 0 and lock == pytest.approx(0.0001)                                 # stop moved to entry + cost + 1bp
    same_bar = X.evaluate(P_of([(100, 100.6, 99.0, 99.2)] + [(99.2, 99.3, 99.1, 99.2)] * 9, cost=0.0004), tp=1.0, sl=2.0, T=8, sig=False, be=0.5)[0]
    assert same_bar < 0                                                               # trigger and drop in one bar: the lock starts next bar
    assert len(X.RULES) == 7 * 5 * 5 * 2 * 3 and all("be" in r for r in X.RULES)


def test_monthly_stability_rejects_one_good_stretch():
    months = np.array(["2026-01"] * 20 + ["2026-02"] * 20 + ["2026-03"] * 20 + ["2026-04"] * 20 + ["2026-05"] * 20)
    base = np.full(100, 0.001)
    one = np.where(months == "2026-01", 0.01, -0.001)                                   # great in one month, worse in four
    mo = X.monthly(one, base, months)
    assert mo["counted"] == 5 and mo["share_good"] == 0.2 and not mo["stable"]
    assert X.monthly(np.full(100, 0.002), base, months)["stable"]
    assert not X.monthly(np.full(100, 0.002), base, months[:100] if False else np.array(["2026-01"] * 100))["stable"]   # one month only


def test_keep_only_mode_and_chance_check():
    from learn import entry as N
    n = 900; i = np.arange(n); is_m = i < 630
    oi = np.where(i % 3 == 0, "out", np.where(i % 3 == 1, "flat", "in"))             # only "out" is strong (85 %), the rest lose (40 %)
    win = np.where(oi == "out", i % 20 < 17, i % 20 < 8)
    ret = np.where(win, 0.0040, -0.0030)
    rows = pd.DataFrame({d: "x" for d in N.DIMS}, index=range(n)); rows["f_oi4"] = oi
    rows["entry"] = pd.date_range("2025-10-01", periods=n, freq="9h", tz="UTC")
    res = N.choose(ret, rows, is_m)
    assert res["mode"] == "keep" and [r["label"] for r in res["rules"]] == ["4시간 OI out"] and res["status"] == "validated"
    assert N.blocked({"s": res}, "s", dict(oi4="out"), "long") == (False, None)
    b, why = N.blocked({"s": res}, "s", dict(oi4="in"), "long"); assert b and "담는 구간" in why
    assert N.chance_p(np.array([0.01] * 9 + [-0.01]), 0.5) == pytest.approx(11 / 1024)


def test_other_coins_check_blocks_a_filter_that_does_not_generalise():
    from learn import entry as N
    n = 900; i = np.arange(n); is_m = i < 630
    oi = np.where(i % 3 == 0, "out", np.where(i % 3 == 1, "flat", "in"))
    ret = np.where(np.where(oi == "out", i % 20 < 17, i % 20 < 8), 0.0040, -0.0030)
    rows = pd.DataFrame({d: "x" for d in N.DIMS}, index=range(n)); rows["f_oi4"] = oi
    rows["entry"] = pd.date_range("2025-10-01", periods=n, freq="9h", tz="UTC")
    o_rows = rows.iloc[:300].copy(); o_ret = np.where(np.arange(300) % 2 == 0, 0.003, -0.004)   # other coins: the bucket does nothing
    res = N.choose(ret, rows, is_m, (o_ret, o_rows))
    ck = {c["name"]: c["ok"] for c in res["verdict"]["checks"]}
    assert res["status"] == "not_better" and ck["다른 코인 15개"] is False and res["other"]["after"]["n"] == 100


def test_keep_only_that_cuts_cumulative_profit_is_refused():
    from learn import entry as N
    n = 900; i = np.arange(n); is_m = i < 630
    oi = np.where(i % 3 == 0, "out", np.where(i % 3 == 1, "flat", "in"))             # "out" wins 85 %, the rest still make money (55 %)
    ret = np.where(np.where(oi == "out", i % 20 < 17, i % 20 < 11), 0.0040, -0.0030)
    rows = pd.DataFrame({d: "x" for d in N.DIMS}, index=range(n)); rows["f_oi4"] = oi
    rows["entry"] = pd.date_range("2025-10-01", periods=n, freq="9h", tz="UTC")
    res = N.choose(ret, rows, is_m)
    assert res["status"] == "not_better" and not res["rules"]                        # higher win rate, less money in total: no
