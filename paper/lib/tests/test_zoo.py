"""zoo: new strategies use no future bars, live accounting = backtest accounting, no joining at start, wallet mix, paper guard."""
import os, sys
import numpy as np, pandas as pd, pytest
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(SW, "lib"))
from zoo import extra as X, live as L, wallets as W   # noqa: E402


def synth(n=600, seed=3, freq="1h"):
    rng = np.random.default_rng(seed); idx = pd.date_range("2026-08-01", periods=n, freq=freq, tz="UTC")
    c = 100 * np.exp(np.cumsum(rng.normal(0, 0.006, n)))
    df = pd.DataFrame(dict(open=np.r_[c[0], c[:-1]], high=c * 1.003, low=c * 0.997, close=c, volume=1.0), index=idx)
    df["ret"] = df.close.pct_change().fillna(0.0); df["fund"] = 0.0; df["hlfund_rate"] = 0.0; df["oi"] = np.nan; df["quote_volume"] = df.close
    return df


@pytest.mark.parametrize("fn,params", [(X.vol_breakout, dict(k=0.5)), (X.ma_cross, dict(fast=20, slow=60)), (X.supertrend, dict(n=10, mult=3.0)), (X.macd, dict())])
def test_new_strategies_do_not_look_ahead(fn, params):
    df = synth(); full = np.asarray(fn(df, "BTC", **params), dtype=float)
    for i in (120, 250, 333, 480, 599):
        part = np.asarray(fn(df.iloc[: i + 1], "BTC", **params), dtype=float)
        assert part[-1] == full[i], (fn.__name__, i)


def test_pair_positions_no_look_ahead():
    a, b = synth(seed=1).close, synth(seed=2).close
    full = X.pair_positions(a, b)
    for i in (100, 300, 599):
        assert X.pair_positions(a.iloc[: i + 1], b.iloc[: i + 1]).iloc[-1] == full.iloc[i]


def test_live_accounting_matches_backtest_formula_and_does_not_join():
    df = synth(); fn = lambda d, c: X.ma_cross(d, c, 20, 60)
    st = {}; L.advance(st, "k", "basket", fn, {}, {"BTC": df.iloc[:300]})
    s = st["k"]; assert s["pos"] == {"BTC": 0.0} and "BTC" in s["armed"]
    L.advance(st, "k", "basket", fn, {}, {"BTC": df})
    pos = pd.Series(np.asarray(fn(df, "BTC"), float), index=df.index)
    # expected: flat until the target first differs from the armed value, then follow; cost on every change
    armed = pos.iloc[299]; held = 0.0; eq = 1.0; follow = False; cr = L.cost_rate("lighter", "BTC")
    for t in df.index[300:]:
        new = pos[t]
        if not follow:
            if new == armed: new = 0.0
            else: follow = True
        eq *= 1 + held * df.ret[t] - abs(new - held) * cr; held = new
    assert s["eq"]["lighter"] == pytest.approx(eq, rel=1e-12)


def test_wallet_mix_equal_weight_and_leverage():
    c1, c2 = [1.01, 1.02], [0.99, 0.98]
    curve, mdd = W.mix([c1, c2], 2.0)
    assert curve[0] == pytest.approx(1.0) and mdd <= 0
    curve, _ = W.mix([[1.01, 1.0201]], 2.0); assert curve[-1] == pytest.approx(1.02 ** 2)


def test_zoo_paper_only():
    for f in [os.path.join(SW, "bin", "zoo.py"), os.path.join(SW, "bin", "paper_dashboard.py")] + [os.path.join(SW, "lib", "zoo", x) for x in os.listdir(os.path.join(SW, "lib", "zoo")) if x.endswith(".py")]:
        s = open(f).read()
        for w in ("hyperliquid.xyz/exchange", "sendTx", "create_order", "private_key", "eth_account", "keychain"): assert w not in s, (w, f)
    assert '("127.0.0.1", PORT)' in open(os.path.join(SW, "bin", "paper_dashboard.py")).read()


# ---------------- tier v2 and governance ----------------
from zoo import evaluate as E   # noqa: E402


def test_holdout_demotes_one_step_and_never_promotes():
    ho = lambda n: {"lighter": {"net": n}}
    assert E.final_tier("A", ho(-0.03)) == ("B", "holdout -3.0% < -2%")
    assert E.final_tier("B", ho(-0.05))[0] == "C" and E.final_tier("C", ho(-0.5)) == ("C", None)
    assert E.final_tier("A", ho(-0.019))[0] == "A" and E.final_tier("C", ho(+0.20))[0] == "C"
    assert E.final_tier("B", None) == ("B", None)


def test_strategy_suspension_line_and_freeze():
    bt = {"s1": {"lighter": {"oos": {"mdd": -0.04}}}, "s2": {"lighter": {"oos": {"mdd": -0.001}}}}
    assert W.suspend_line(bt["s1"]) == pytest.approx(-0.08) and W.suspend_line(bt["s2"]) == pytest.approx(-0.03)
    gov = {}; live = {"s1": {"eq": {"lighter": 0.93}, "mdd": -0.081}, "s2": {"eq": {"lighter": 0.99}, "mdd": -0.02}}
    ev = W.govern(gov, bt, live, "t")
    assert list(gov["suspended"]) == ["s1"] and gov["suspended"]["s1"]["frozen_ret"] == pytest.approx(-0.07) and len(ev) == 1
    assert W.govern(gov, bt, live, "t2") == []                                   # already suspended: no repeat


def test_wallet_halt_on_live_drawdown():
    gov = {}; ws = [dict(id="A", max_dd_pct=3.0, live_ret_pct=-2.5), dict(id="X", max_dd_pct=None, live_ret_pct=-9.0)]
    rows = [("t1", "A", 1.0), ("t2", "A", -2.5), ("t1", "X", 0.0), ("t2", "X", -9.0)]
    ev = W.guard_wallets(gov, ws, rows, "t2")
    assert "A" in gov["halted"] and gov["halted"]["A"]["frozen_ret_pct"] == -2.5 and "X" not in gov["halted"] and len(ev) == 1


def test_live_loop_records_per_trade_wins():
    """Per-trade results on Lighter: each closed run of a position = one trade, its return = price legs - funding - entry
    and exit costs; the sum over trades plus what is still open equals the equity's additive return."""
    df = synth(); fn = lambda d, c: X.ma_cross(d, c, 20, 60)
    st = {}; L.advance(st, "k", "basket", fn, {}, {"BTC": df.iloc[:300]}); L.advance(st, "k", "basket", fn, {}, {"BTC": df})
    s = st["k"]; cr = L.cost_rate("lighter", "BTC")
    pos = pd.Series(np.asarray(fn(df, "BTC"), float), index=df.index); armed = pos.iloc[299]; held = 0.0; follow = False; acc = None; res = []
    for t in df.index[300:]:
        new = pos[t]
        if not follow:
            if new == armed: new = 0.0
            else: follow = True
        if held != 0: acc += held * df.ret[t] - (abs(held) * cr if new != held else 0.0)
        if new != held and held != 0: res.append(acc); acc = None
        if new != held and new != 0: acc = -abs(new) * cr
        held = new
    assert s["closed"] == len(res) > 0 and s["wins"] == sum(x > 0 for x in res) and s["sum_bp"] == pytest.approx(sum(res) * 1e4, abs=1e-3)
    assert s["closed"] <= s["trades"] <= s["closed"] + 1                                   # an open trade is counted but not closed


def test_positions_open_before_tracking_are_not_counted():
    df = synth(); fn = lambda d, c: X.ma_cross(d, c, 20, 60)
    st = {}; L.advance(st, "k", "basket", fn, {}, {"BTC": df.iloc[:300]}); L.advance(st, "k", "basket", fn, {}, {"BTC": df.iloc[:450]})
    s = st["k"]
    if not any(s["pos"].values()): pytest.skip("synthetic path flat at the cut")
    s.pop("acc", None); s.pop("closed", None); s.pop("wins", None); s.pop("sum_bp", None)          # as if the loop restarted mid-trade on old code
    L.advance(st, "k", "basket", fn, {}, {"BTC": df})
    pos = pd.Series(np.asarray(fn(df, "BTC"), float), index=df.index)
    changes = int(((pos.diff().fillna(0) != 0) & (pos.shift().fillna(0) != 0)).iloc[450:].sum())   # closes after the cut
    assert s.get("closed", 0) == changes - 1                                                        # the trade open at the cut is skipped
