"""Judgement slice (observation only): regime records, strategy scores and statuses, merged signals with entry zone /
invalidation / expiry, position plans and their state transitions. Fixed fixtures only: no clock, no randomness."""
import copy, os, re, sys
import numpy as np, pandas as pd, pytest
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(SW, "lib"))
from learn import regime as RG, scoring as SC, plan as PL   # noqa: E402
import json   # noqa: E402

T = pd.Timestamp("2026-10-21 02:00", tz="UTC")
CFG = json.load(open(os.path.join(SW, "config", "scoring.json")))
OKX = {k: dict(original=dict(oos=dict(n=40, win=0.6, avg_win_bp=50.0, avg_loss_bp=40.0))) for k in ("a", "b", "c", "cand")}   # own exit: loss <= win


# ---------------- observation only ----------------
def test_observation_only_and_paper():
    for f in ("lib/learn/regime.py", "lib/learn/scoring.py", "lib/learn/plan.py"):
        s = open(os.path.join(SW, f)).read(); assert re.search(r"^LIVE = False\b", s, re.M), f
        for w in ("hyperliquid.xyz/exchange", "sendTx", "create_order", "sign_", "private_key", "API_SECRET"): assert w not in s
    readers = ["bin/shadow.py", "lib/micro_scalp/core.py", "lib/hedge_volume/core.py", "bin/zoo.py", "lib/zoo/live.py", "bin/micro_scalp.py", "bin/quant.py", "bin/hedge_volume.py"]
    for f in readers:   # nothing that trades or sets targets reads the judgement
        s = open(os.path.join(SW, f)).read()
        for w in ("judge.json", "plans.json", "scoring.json", "learn.scoring", "learn.plan", "learn.regime"): assert w not in s, (w, f)


# ---------------- regime ----------------
BASE = dict(ret_7d=0.01, ret_24h=0.002, rv_pct=0.5, atr_pct=0.004, vol_ratio=1.0, oi_1h=0.0, funding_pct=0.5, funding_h=1.25e-5,
            cascade="unknown", basis_z=0.3, spread_bp=0.5, depth10_usd=5e6)


@pytest.mark.parametrize("change,primary", [
    ({}, "range"),
    (dict(ret_7d=0.06, ret_24h=0.01), "trend_up"),
    (dict(ret_7d=-0.06, ret_24h=-0.01), "trend_down"),
    (dict(rv_pct=0.9), "high_volatility"),
    (dict(cascade="continuation", oi_1h=-0.02), "liquidation_stress"),
    (dict(spread_bp=4.0), "liquidity_thin"),
    (dict(basis_z=-2.5), "basis_dislocation"),
    (dict(funding_pct=0.99, funding_h=6e-5), "funding_extreme"),
    (dict(funding_pct=0.99, funding_h=1.25e-5), "range"),          # sitting on the HL baseline is not extreme
])
def test_regime_primary(change, primary):
    r = RG.classify("BTC", dict(BASE, **change), T)
    assert r["regime"] == primary and r["regime_version"] == "regime.v1" and r["data_quality"] in ("ok", "partial")
    assert r["expires_at"] == str(T + pd.Timedelta(minutes=30)) and r["regime_id"]


def test_regime_insufficient_is_unknown():
    r = RG.classify("BTC", dict(ret_7d=0.06, ret_24h=0.01, rv_pct=0.5), T)
    assert r["regime"] == "unknown" and r["data_quality"] == "insufficient" and "funding_pct" in r["missing"]


def test_market_majority_and_insufficient():
    recs = [RG.classify(c, dict(BASE, **ch), T) for c, ch in (("A", {}), ("B", {}), ("C", dict(rv_pct=0.9)), ("D", {}))]
    m = RG.market(recs, T); assert m["regime"] == "range" and m["votes"] == {"range": 3, "high_volatility": 1}
    assert RG.market([RG.classify("A", {}, T)] * 4, T)["regime"] == "unknown"


def test_coin_features_deterministic_frame():
    n = 3500; idx = pd.date_range("2026-09-01", periods=n, freq="15min", tz="UTC")
    c = 100 * (1 + 0.0002 * np.arange(n)) * (1 + 0.003 * np.sin(np.arange(n) / 7))
    df = pd.DataFrame(dict(open=c, high=c * 1.001, low=c * 0.999, close=c, volume=100 + 10 * np.cos(np.arange(n) / 9),
                           oi=1e9 + 1e6 * np.sin(np.arange(n) / 50), hlfund_rate=1.25e-5), index=idx)
    x = RG.coin_features(df, dict(spread_bp=0.4, depth10=3e6), [[0.0] * 30 + [5.0]], df.close)
    assert x["ret_7d"] > 0.05 and x["funding_pct"] == pytest.approx(0.5) and x["basis_z"] > 2 and x["corr_btc"] == pytest.approx(1.0)
    assert RG.classify("X", x, T)["regime"] == "basis_dislocation"


# ---------------- scoring ----------------
def _bt(tier="A", mdd=-0.01, hold=0.01):
    return dict(name="s", tf="15m", params={}, tier=tier, holdout={"lighter": {"net": hold}}, lighter=dict(oos=dict(net=0.05, mdd=mdd)), oos_curve=[])


def _pat(n=60, mean=30.0, win=0.7):
    return dict(base_oos=dict(n=n, win=win, mean_bp=mean, pf=2.0, total=1.0), base_is=dict(win=win), buckets=[])


def _inputs(**kw):
    I = dict(bt={"good": _bt(), "fresh": _bt(), "thin": _bt(), "bad": _bt(tier="C"), "held": _bt()},
             patterns={"good": _pat(), "fresh": _pat(), "thin": _pat(n=8), "bad": _pat(mean=-5), "held": _pat()},
             rolling={k: {30: dict(n=20, mean_bp=25), 14: dict(n=10, mean_bp=20)} for k in ("good", "fresh", "thin", "bad", "held")},
             live={}, execution={}, cost_bp=2.0, buckets={}, fresh=True,
             zoo={"fresh": dict(pos={"BTC": 1.0}, mdd=0.0), "held": dict(pos={"ETH": -1.0}, mdd=0.0)},
             entry_age_min={"fresh": 10.0}, suspended=set(), shadow_members=set(), curves={}, market_regime="range")
    I.update(kw); return I


def test_scores_statuses_and_reasons():
    out = {x["strategy_id"]: x for x in SC.score_all(_inputs(), CFG)}
    assert out["fresh"]["status"] == "selected"
    assert out["good"]["status"] == "candidate" and "지금 열린 신호 없음" in out["good"]["reasons"]
    assert out["held"]["status"] == "candidate" and out["held"]["scores"]["freshness"] == 0.3    # open but old: not selected
    assert out["thin"]["status"] == "insufficient_data" and out["thin"]["scores"]["historical"] is None
    assert out["bad"]["status"] == "rejected" and any("등급 C" in r for r in out["bad"]["reasons"])
    x = out["good"]
    assert set(x["scores"]) == set(SC.COMPONENTS + SC.PENALTIES) and x["weights"] == CFG["weights"]
    W = CFG["weights"]; av = [c for c in SC.COMPONENTS if x["scores"][c] is not None]      # 2026-10-21: missing is left out, not 0
    assert x["final_score"] == pytest.approx(sum(W[c] * x["scores"][c] for c in av) * sum(W[c] for c in SC.COMPONENTS) / sum(W[c] for c in av)
                                           - sum(W[p] * x["scores"][p] for p in SC.PENALTIES if x["scores"][p] is not None), abs=1e-3)
    assert x["scores"]["live_shadow"] is None and "live_shadow" in x["missing"]      # no live trades: shown as missing, not faked


def test_suspended_and_stale_data():
    out = {x["strategy_id"]: x for x in SC.score_all(_inputs(suspended={"good"}), CFG)}
    assert out["good"]["status"] == "paused"
    out = {x["strategy_id"]: x for x in SC.score_all(_inputs(fresh=False), CFG)}
    assert out["fresh"]["status"] != "selected" and out["fresh"]["scores"]["data_quality"] == -1.0


def test_weights_come_from_config():
    cfg = copy.deepcopy(CFG); cfg["weights"]["historical"] = 0.0
    a = {x["strategy_id"]: x for x in SC.score_all(_inputs(), CFG)}
    b = {x["strategy_id"]: x for x in SC.score_all(_inputs(), cfg)}
    assert b["good"]["score_basis"]["weight_total"] == a["good"]["score_basis"]["weight_total"] - 1.0      # weights read from config
    assert a["good"]["final_score"] != b["good"]["final_score"]


# ---------------- signals and plans ----------------
def _coin(px=100.0, atr=0.01, dq="ok", status="ok"):
    return dict(regime="range", status=status, data_quality=dq, features=dict(close=px, atr_pct=atr))


def _scores(**st):
    return [dict(strategy_id=k, status=v, confidence=0.8, strategy_version="v1", tf="15m", expected_edge_bps=30.0, estimated_cost_bps=2.0) for k, v in st.items()]


def test_signals_merge_conflict_and_expiry():
    zoo = {"a": dict(pos={"BTC": 1.0, "ETH": 1.0}), "b": dict(pos={"BTC": 1.0}), "c": dict(pos={"ETH": -1.0})}
    ent = {("a", "BTC"): (str(T - pd.Timedelta("5min")), 1), ("b", "BTC"): (str(T - pd.Timedelta("10min")), 1),
           ("a", "ETH"): (str(T - pd.Timedelta("5h")), 1)}
    sig = PL.signals(T, zoo, _scores(a="candidate", b="selected", c="candidate"), {"BTC": _coin(), "ETH": _coin(2000, 0.02)}, ent,
                     dict(capital_usd=1000, leverage=1.0), {"BTC": dict(min_quote=10)}, CFG, dict(regime="range", status="ok"), OKX)
    btc = next(s for s in sig if s["symbol"] == "BTC")
    assert sorted(btc["strategy_id"]) == ["a", "b"] and btc["side"] == "long" and btc["final"] and not btc["expired"]
    assert btc["entry_zone"] == dict(min=pytest.approx(99.75), max=pytest.approx(100.25)) and btc["invalidation_price"] == pytest.approx(98.0)
    assert btc["signal_expires_at"] == str(pd.Timestamp(str(T - pd.Timedelta("5min"))) + pd.Timedelta(minutes=30))   # newest member entry (2026-10-29)
    assert btc["member_entries"] == {"a": str(T - pd.Timedelta("5min")), "b": str(T - pd.Timedelta("10min"))}   # both inside their own 2 bars
    eth_long = next(s for s in sig if s["symbol"] == "ETH" and s["side"] == "long")
    assert eth_long["expired"] and "신호 만료" in eth_long["reject_reasons"] and any(f.startswith("conflict") for f in eth_long["risk_flags"])
    eth_short = next(s for s in sig if s["symbol"] == "ETH" and s["side"] == "short")
    assert eth_short["expired"] and any("진입 시각 모름" in r for r in eth_short["reject_reasons"])


def _plan(side="long"):
    sig = dict(signal_id="s1", symbol="BTC", venue="lighter", side=side, entry_zone=dict(min=99.75, max=100.25),
               invalidation_price=98.0 if side == "long" else 102.0, max_notional_usd=5000, signal_expires_at=str(T + pd.Timedelta("1h")), _px=100.0, _atr=0.01)
    return PL.make_plan(sig, 1000, CFG, T)


def bar(i, hi, lo, cl): return dict(at=str(T + pd.Timedelta(minutes=15 * i)), high=hi, low=lo, close=cl)


def test_plan_format():
    p = _plan()
    assert p["mode"] == "observe" and p["state"] == "pending" and p["risk_amount"] == 10.0 and p["position_size"] == pytest.approx(5.0)
    assert (p["take_profit_1"], p["take_profit_2"], p["take_profit_3"]) == (102.0, 104.0, 106.0)
    assert p["break_even_trigger"]["price"] == 102.0 and p["trailing_stop_rule"]["after"] == "take_profit_2" and p["partial_exit_ratio"] == [0.33, 0.33, 0.34]


def test_plan_win_path_partial_breakeven_trailing():
    p = _plan()
    for b in (bar(1, 100.3, 99.9, 100.1), bar(2, 102.2, 100.0, 102.0), bar(3, 104.1, 101.9, 104.0), bar(4, 104.5, 103.6, 104.2), bar(5, 106.2, 104.0, 106.0)):
        PL.step_plan(p, b)
    assert [l["to"] for l in p["log"]] == ["pending", "open", "breakeven", "trailing", "fully_exited"]
    assert p["realized_r"] == pytest.approx(0.33 * 1 + 0.33 * 2 + 0.34 * 3, abs=1e-3)


def test_plan_stop_breakeven_time_and_expiry():
    p = _plan(); PL.step_plan(p, bar(1, 100.3, 99.9, 100.1)); PL.step_plan(p, bar(2, 100.1, 97.5, 98.0))
    assert p["state"] == "stopped" and p["realized_r"] == pytest.approx(-1.0)
    p = _plan(); PL.step_plan(p, bar(1, 100.3, 99.9, 100.1)); PL.step_plan(p, bar(2, 102.1, 100.0, 101.5)); PL.step_plan(p, bar(3, 101.0, 99.9, 100.0))
    assert [l["to"] for l in p["log"]][-2:] == ["breakeven", "fully_exited"] and p["realized_r"] == pytest.approx(0.33)
    p = _plan(); PL.step_plan(p, bar(1, 100.3, 99.9, 100.1))
    for i in range(2, 20): PL.step_plan(p, bar(i, 100.6, 99.6, 100.4))
    assert p["state"] == "time_exit" and p["log"][-1]["reason"].startswith("16봉")
    p = _plan(); PL.step_plan(p, bar(10, 120, 119, 119.5))
    assert p["state"] == "fully_exited" and "만료" in p["log"][-1]["reason"]
    p = _plan(); PL.step_plan(p, bar(1, 100.3, 99.9, 100.1)); PL.step_plan(p, bar(2, 100.2, 99.9, 100.0), emergency="데이터 지연")
    assert p["state"] == "emergency_exit"


def test_plan_short_mirror():
    p = _plan("short")
    assert p["take_profit_1"] == 98.0 and p["initial_stop"] == 102.0
    PL.step_plan(p, bar(1, 100.3, 99.9, 100.1)); PL.step_plan(p, bar(2, 100.0, 97.9, 98.0))
    assert p["state"] == "breakeven" and p["stop"] == pytest.approx(100.0)


def test_joiner_on_held_coin_is_a_signal_and_each_entry_is_counted_once():
    """2026-10-29: a strategy entering a coin an older strategy already holds the same way was dated by the older entry and
    expired; 445 of 593 zoo entries never reached the ledger. Now: newest entry dates it, ledger counts each entry once."""
    from learn import ledger as LG
    zoo = {"old": dict(pos={"BTC": 1.0}), "new": dict(pos={"BTC": 1.0})}
    ent = {("old", "BTC"): (str(T - pd.Timedelta("5h")), 1), ("new", "BTC"): (str(T - pd.Timedelta("2min")), 1)}
    sig = PL.signals(T, zoo, _scores(old="candidate", new="candidate"), {"BTC": _coin()}, ent, dict(capital_usd=1000, leverage=1.0),
                     {"BTC": dict(min_quote=10)}, CFG, dict(regime="range", status="ok"), OKX)
    s = next(x for x in sig if x["symbol"] == "BTC")
    assert not s["expired"] and s["signal_created_at"] == str(T - pd.Timedelta("2min")) and s["member_entries"] == {"new": str(T - pd.Timedelta("2min"))}
    led = {}
    s.update(_px=100.0, _atr=0.01)
    led["r0"] = dict(at=str(T - pd.Timedelta("5h")), symbol="BTC", side=1, strategies=["old"])          # the old entry, logged then
    assert LG.add(led, s, T) and led[s["signal_id"]]["strategies"] == ["new"] and led[s["signal_id"]]["with"] == ["old"]
    s2 = dict(s, signal_id="again")                                                                    # same entries seen again: no row
    assert not LG.add(led, s2, T + pd.Timedelta("1min"))
    led2 = {}
    s3 = dict(s, signal_id="nolog")                                                                    # nothing logged before: the old
    assert LG.add(led2, s3, T) and led2["nolog"]["strategies"] == ["new"] and led2["nolog"]["with"] == ["old"]   # entry is too late to count
    s4 = dict(s); s4.pop("member_entries"); s4["signal_id"] = "legacy"                                 # extra-coin rows: unchanged
    assert LG.add(led2, s4, T) and led2["legacy"]["strategies"] == s["strategy_id"]
