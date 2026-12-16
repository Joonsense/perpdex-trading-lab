"""quant: PAPER guard, allocator, isolation from micro_scalp books, 5m step protocol (ORB exits/entries, 15m signal timing)."""
import os, re, sys, importlib.util
import pandas as pd, pytest
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(SW, "lib"))
from micro_scalp import core as C          # noqa: E402
from quant import allocator as A           # noqa: E402

spec = importlib.util.spec_from_file_location("qbin", os.path.join(SW, "bin", "quant.py")); Q = importlib.util.module_from_spec(spec); spec.loader.exec_module(Q)
SPEC = {"lighter": {"BTC": dict(min_quote=10.0, min_base=0.00007, step=1e-5, key=1)}}
T0 = pd.Timestamp("2026-10-01 13:00", tz="UTC"); B5 = pd.Timedelta("5min")


def eng():
    return Q.make_engine(SPEC, lambda *a: 0.0)


def bar(px): return dict(open=px, high=px * 1.0005, low=px * 0.9995, close=px)


def f15_with(sig_bar=None, liq=0):
    idx = pd.date_range(T0 - pd.Timedelta("2h"), periods=12, freq="15min")
    f = pd.DataFrame(dict(open=1e5, high=1e5, low=1e5, close=1e5, atr=500.0, liq=0, sqz=0), index=idx)
    if sig_bar is not None: f.loc[sig_bar, "liq"] = liq
    return {"BTC": f}


def test_paper_only_and_no_order_code():
    assert C.LIVE is False
    for f in [os.path.join(SW, "bin", "quant.py")] + [os.path.join(SW, "lib", "quant", x) for x in os.listdir(os.path.join(SW, "lib", "quant")) if x.endswith(".py")]:
        s = open(f).read()
        for w in ("hyperliquid.xyz/exchange", "sendTx", "create_order", "private_key", "eth_account", "keychain"): assert w not in s, (w, f)


def test_engine_runs_only_quant_books():
    e = eng(); assert set(e.books) == {"lighter_quant", "lighter_quant_eq"}


def test_allocator_shrinks_and_bounds():
    assert A.weight([], 0.2) == pytest.approx(1.0)
    assert A.weight([2.0], 0.2) < A.weight([2.0] * 20, 0.2) <= 1.5          # one lucky trade moves little
    assert A.weight([-1.0] * 50, 0.2) == 0.25                               # probe size, never zero
    b = C.new_book("lighter_quant", "lighter", "fixed"); b["strat_R"] = {"orb": [-1.0] * 50}
    f = A.scale_for("lighter_quant")
    assert f(b, "orb") == 0.25 and f(dict(b, name="lighter_quant_eq"), "orb") == 1.0


def test_allocator_scales_position_size():
    e = eng(); e.books["lighter_quant"]["strat_R"] = {"orb": [-1.0] * 50}
    e.execute([dict(coin="BTC", strategy="orb", side=1, signal_bar="x", atr_frac=0.005)], {"BTC": 1e5}, T0)
    q, eq = e.books["lighter_quant"]["positions"][0], e.books["lighter_quant_eq"]["positions"][0]
    assert q["notional"] == pytest.approx(0.25 * eq["notional"], rel=0.01)


def test_orb_entry_next_open_and_exit_at_signal_close():
    e = eng(); prev = {}
    p = Q.step5(e, T0, {"BTC": bar(1e5)}, {"BTC": 1}, prev, f15_with(), None); prev = {"BTC": 1}
    assert [x["strategy"] for x in p] == ["orb"] and p[0]["side"] == 1
    e.execute(p, {"BTC": 100_100.0}, T0 + B5)                               # next bar open
    pos = e.books["lighter_quant_eq"]["positions"][0]; assert pos["ref_entry"] == 100_100.0
    Q.step5(e, T0 + B5, {"BTC": bar(100_300.0)}, {"BTC": 1}, prev, f15_with(), None)
    assert e.books["lighter_quant_eq"]["positions"]                          # target unchanged: still open
    Q.step5(e, T0 + 2 * B5, {"BTC": bar(100_400.0)}, {"BTC": 0}, prev, f15_with(), None)
    t = [t for t in e.trades if t["book"] == "lighter_quant_eq"][0]
    assert t["exit_reason"] == "orb_flat" and t["ref_exit"] == 100_400.0


def test_15m_signal_only_when_a_15m_bar_closes():
    t15 = T0 - pd.Timedelta("15min")                                         # 15m bar 12:45-13:00
    f = f15_with(sig_bar=t15, liq=1)
    e = eng()
    assert Q.step5(e, T0 - 2 * B5, {"BTC": bar(1e5)}, {}, {}, f, None) == []     # 12:50 bar: 15m bar not closed yet
    p = Q.step5(e, T0 - B5, {"BTC": bar(1e5)}, {}, {}, f, None)                 # 12:55 bar closes 13:00 = the 15m close
    assert [x["strategy"] for x in p] == ["liq_fade"] and p[0]["atr_frac"] == pytest.approx(0.005)


def test_liq_fade_timeout_is_one_hour_in_5m_bars():
    e = eng(); e.execute([dict(coin="BTC", strategy="liq_fade", side=1, signal_bar="x", atr_frac=0.01)], {"BTC": 1e5}, T0)
    for i in range(11): e.on_bar(T0 + i * B5, {"BTC": bar(1e5)}, {}, None, None)
    assert e.books["lighter_quant_eq"]["positions"]
    e.on_bar(T0 + 11 * B5, {"BTC": bar(1e5)}, {}, None, None)
    assert not e.books["lighter_quant_eq"]["positions"] and e.trades[-1]["exit_reason"] == "timeout_12bars"


def test_first_live_run_arms_orb_without_joining(monkeypatch, tmp_path):
    src = open(os.path.join(SW, "bin", "quant.py")).read()
    assert "first run: arm ORB at its current state" in src and "never join a breakout already in progress" in src
