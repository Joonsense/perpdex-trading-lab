"""APR map of the live program (lib/lab/apr_frontier.py): slots, one position per coin, the daily loss stop, compounding."""
import os, sys
import numpy as np, pandas as pd
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, "..", "..", "lib"))
from lab import apr_frontier as AF  # noqa: E402


def _t(rows):
    T = lambda s: pd.Timestamp(s, tz="UTC")
    t = pd.DataFrame([dict(coin=c, decided=T(d), entry=T(d), f_fund=f, coins_1h=k, bp_validated=b, bars_validated=n,
                           bp_original=b, bars_original=n, year="y2", event=0) for c, d, b, n, f, k in rows])
    return t


def test_slots_coin_and_compounding():
    t = _t([("BTC", "2024-11-01 00:00", 100.0, 4, "neg", 1), ("ETH", "2024-11-01 00:00", 100.0, 4, "norm", 2),
            ("SOL", "2024-11-01 00:15", 100.0, 4, "norm", 3),          # both slots busy: skipped with cap 2
            ("BTC", "2024-11-01 00:30", 100.0, 4, "norm", 3),          # BTC still held: skipped at any cap
            ("SOL", "2024-11-01 02:00", 100.0, 4, "norm", 1)])         # after both closed: taken
    r = AF.simulate(t, "validated", "none", 2, 0.5, 0)
    assert r["taken"].tolist() == [True, True, False, False, True]
    assert abs(r["end"] - 100 * 1.01 * 1.005) < 1e-9                   # two at $50 (+1 % of equity), then one at 0.5 x 101
    r6 = AF.simulate(t, "validated", "none", 6, 0.5, 0)
    assert r6["taken"].tolist() == [True, True, True, False, True]
    assert AF.simulate(t, "validated", "fund_neg", 6, 0.5, 0)["taken"].tolist() == [True, False, False, False, False]
    assert AF.simulate(t, "validated", "c3", 6, 0.5, 0)["taken"].tolist() == [False, False, True, True, False]   # the filtered-out BTC never held the coin


def test_day_stop_and_drawdown():
    t = _t([("BTC", "2024-11-01 00:00", -300.0, 1, "norm", 1),             # -3 % of equity at frac 1: day stop reached
            ("ETH", "2024-11-01 01:00", 100.0, 1, "norm", 1),              # same UTC day: no entry
            ("ETH", "2024-11-02 01:00", 100.0, 1, "norm", 1)])             # next day: trading again
    r = AF.simulate(t, "validated", "none", 6, 1.0, 0)
    assert r["taken"].tolist() == [True, False, True]
    assert abs(r["mdd"] - 0.03) < 1e-9 and abs(r["worst_day"] + 0.03) < 1e-9
    assert AF.LIVE is False


def test_paired_bootstrap_direction():
    t = _t([("BTC", f"2024-11-0{i} 00:00", 0.0, 1, "norm", 1) for i in range(1, 7)]).assign(event=range(6))
    better, worse = np.full(6, 0.01), np.zeros(6)
    assert AF.boot_p(t.assign(year="y1"), better, worse) == 0.0           # P(better <= worse) over y1 + y2
    assert AF.boot_p(t.assign(year="y1"), worse, better) == 1.0


def test_with_x_adds_extended_signals_on_shared_slots(monkeypatch):
    from lab import prehist_x as PX
    base = _t([("BTC", f"2024-11-{d:02d} 00:00", 50.0, 4, "norm", 1) for d in range(1, 21)]).drop(columns=["event"])
    base["event"] = range(len(base))
    xt = _t([("AAVE", f"2024-11-{d:02d} 06:00", 80.0, 4, "neg", 0) for d in range(1, 21)]).drop(columns=["year", "event", "coins_1h"])
    monkeypatch.setattr(PX, "trades", lambda sw: xt)
    r = AF.with_x("unused", base)
    assert r["coins_x"] == ["AAVE"] and r["trades_x"]["y2"] == 20
    c = r["configs"][0]
    assert c["base"]["taken"] == 20 and c["with_x"]["taken"] == 40 and c["x_taken"] == 20
    assert c["with_x"]["apr_2y"] > c["base"]["apr_2y"] and c["p_not_better"] == 0.0
