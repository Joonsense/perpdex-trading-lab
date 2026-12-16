"""the owner's priorities (2026-10-21) as code: rule ranking (win rate, then payoff per risk, then shorter hold), the paper risk
ladder and balance, the caps (one trade gains <= 10%, leverage 1x, open risk, one plan per coin). Fixed fixtures only."""
import json, os, sys
import numpy as np, pandas as pd, pytest
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(SW, "lib"))
from learn import exits as X, plan as PL   # noqa: E402

CFG = json.load(open(os.path.join(SW, "config", "scoring.json")))
# the account replay may rewrite config sizing (lib/learn/account.py): tests pin the sizing they were written for
CFG["sizing"] = dict(CFG["sizing"], risk_steps_pct=[0.25, 0.5, 0.75, 1.0], start_step=0, step_up=dict(window=20, min_win_lo=0.55, min_sum_r=0.0),
                     step_down=dict(consec_losses=2, drawdown_pct=3.0), max_open_risk_pct=2.0, max_trade_risk_pct=1.0, max_leverage=1.0,
                     max_trade_gain_pct_of_balance=10.0, max_trade_gain_pct_of_margin=10.0, max_plans_per_coin=1, mode="slice", open_fit=False)
CFG["sizing"].pop("notional_steps_pct", None)
OKX = {k: dict(original=dict(oos=dict(n=40, win=0.6, avg_win_bp=50.0, avg_loss_bp=40.0))) for k in ("a", "b", "c", "cand")}   # own exit: loss <= win
T = pd.Timestamp("2026-10-21 02:00", tz="UTC")


def test_rank_win_rate_then_payoff_then_hold():
    n = 300; is_m = np.arange(n) < 200; i = np.arange(n)
    a = np.where(i % 10 < 8, 0.0030, -0.0030)            # 80% wins, loses 30bp (= the average win: allowed)
    b = np.where(i % 10 < 8, 0.0030, -0.0020)            # 80% wins, loses 20bp: same win rate, better payoff per risk
    c = np.where(i % 10 < 6, 0.0060, -0.0030)            # 60% wins: lower win rate, never chosen over a and b
    base = np.where(i % 2 == 0, 0.003, -0.002)
    R = np.stack([a, b, c] + [base] * (len(X.RULES) - 3))
    Hd = np.stack([np.full(n, 8), np.full(n, 30), np.full(n, 2)] + [np.full(n, 10)] * (len(X.RULES) - 3))
    res = X.choose(R, base, is_m, X.MIN_IS, Hd, np.full(n, 10))
    assert res["rule"] == X.RULES[1] and res["status"] == "validated" and res["oos"]["hold_bars"] == 30.0
    Hd2 = Hd.copy(); R2 = R.copy(); R2[1] = a                                        # a and b now identical: the shorter hold wins
    assert X.choose(R2, base, is_m, X.MIN_IS, Hd2, np.full(n, 10))["rule"] == X.RULES[0]


def _closed(rs, risk=2.5):
    out = {}
    for k, r in enumerate(rs):
        out[f"p{k}"] = dict(state="fully_exited" if r > 0 else "stopped", filled=1.0, realized_r=r, risk_amount=risk, symbol="BTC",
                            remaining=0.0, log=[dict(at=str(T + pd.Timedelta(minutes=k)), to="x")])
    return out


def test_ladder_starts_small_and_steps_up_only_on_proof():
    z = PL.sizing({}, CFG, 1000.0)
    assert z["risk_pct"] == 0.25 and z["step"] == 0 and z["balance"] == 1000.0 and z["closed"] == 0
    z = PL.sizing(_closed([0.3] * 19), CFG, 1000.0)
    assert z["step"] == 0 and z["on_rung"] == 19                                     # 19 wins: not yet
    z = PL.sizing(_closed([0.3] * 20), CFG, 1000.0)
    assert z["step"] == 1 and z["risk_pct"] == 0.5 and z["balance"] == pytest.approx(1000 + 20 * 0.3 * 2.5) and z["on_rung"] == 0
    z = PL.sizing(_closed([0.3] * 12 + [-1.0] * 8), CFG, 1000.0)
    assert z["step"] == 0                                                            # 60% wins: lower bound under 55%, stays


def test_ladder_steps_down_on_losses_and_drawdown():
    z = PL.sizing(_closed([0.3] * 20 + [-1.0, -1.0]), CFG, 1000.0)
    assert z["step"] == 0 and "연속 손실" in z["history"][-1]["why"]
    big = _closed([0.3] * 20 + [-1.0], risk=40.0)                                    # one loss of 4% of the balance
    z = PL.sizing(big, CFG, 1000.0)
    assert z["step"] == 0 and "낙폭" in z["history"][-1]["why"]


def _sig(rule=None, px=100.0, atr=0.01, notional=1e6):
    ex = None if rule is None else dict(rule=rule, strategy="a", source="a · 전체", oos=None, original_oos=None)
    return dict(signal_id="s1", symbol="BTC", venue="lighter", side="long", entry_zone=dict(min=px * 0.9975, max=px * 1.0025),
                invalidation_price=px * (1 - (rule["sl"] if rule else 2) * atr), max_notional_usd=notional, signal_expires_at=str(T + pd.Timedelta("1h")),
                _px=px, _atr=atr, exit_rule=ex, decision="plan", gates={k: True for k in PL.GATES})


def test_caps_leverage_and_gain():
    p = PL.make_plan(_sig(dict(tp=1.0, sl=0.5, T=4, sig=False)), 1000, CFG, T, risk_pct=1.0)
    assert p["position_size"] * 100.0 <= 1000 + 1e-6 and any("레버리지" in c for c in p["size_caps"])      # 1x: notional <= balance
    p = PL.make_plan(_sig(dict(tp=1.0, sl=4.0, T=4, sig=False), atr=0.2), 1000, CFG, T, risk_pct=1.0)
    gain = p["position_size"] * (p["take_profit_1"] - 100.0)
    assert gain <= 100.0 + 1e-6                                                       # one trade books at most 10% of the balance
    assert PL.plan_for(_sig(dict(tp=1.0, sl=4.0, T=4, sig=False), atr=0.2), 1000, CFG, T, 1.0) is None   # +20% of margin: no plan
    ok = PL.plan_for(_sig(dict(tp=1.0, sl=3.0, T=4, sig=True)), 1000, CFG, T, 0.25)
    assert ok and ok["risk_pct"] == 0.25 and ok["gain_pct_of_margin"] == pytest.approx(1.0) and ok["risk_amount"] == pytest.approx(2.5)


def _book_sig(book):
    coin = dict(regime="range", status="ok", data_quality="ok", features=dict(close=100.0, atr_pct=0.01))
    sc = [dict(strategy_id="a", status="candidate", confidence=0.8, strategy_version="v", tf="15m", expected_edge_bps=30.0, estimated_cost_bps=2.0)]
    return PL.signals(T, {"a": dict(pos={"BTC": 1.0})}, sc, {"BTC": coin}, {("a", "BTC"): (str(T), 1)}, dict(capital_usd=1000, leverage=1.0),
                      {"BTC": dict(min_quote=10)}, CFG, dict(regime="range", status="ok"), OKX, book)[0]


def test_exposure_gate():
    assert _book_sig(dict(active_coins=[], open_risk_pct=0.0, risk_pct=0.25, max_open_risk_pct=2.0))["decision"] == "plan"
    g = _book_sig(dict(active_coins=["BTC"], open_risk_pct=0.25, risk_pct=0.25, max_open_risk_pct=2.0))
    assert g["decision"] == "wait" and not g["gates"]["exposure"] and any("이미 진행 중" in r for r in g["reject_reasons"])
    g = _book_sig(dict(active_coins=[], open_risk_pct=1.9, risk_pct=0.25, max_open_risk_pct=2.0))
    assert g["decision"] == "wait" and any("한도" in r for r in g["reject_reasons"])


def test_open_risk_counts_active_plans():
    plans = _closed([0.3]); plans["a"] = dict(state="open", filled=1.0, remaining=0.67, risk_amount=3.0, symbol="ETH", log=[dict(at=str(T))])
    plans["b"] = dict(state="pending", filled=0.0, remaining=1.0, risk_amount=2.0, symbol="SOL", log=[dict(at=str(T))])
    z = PL.sizing(plans, CFG, 1000.0)
    assert z["open_risk_usd"] == pytest.approx(3.0 * 0.67 + 2.0) and z["active_coins"] == ["ETH", "SOL"]
