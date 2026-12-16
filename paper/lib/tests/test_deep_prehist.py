"""Bear-year check of the proposal (lib/lab/deep_prehist.py): the archive pointer restores everything, years are labelled."""
import os, sys
import pandas as pd
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path[:0] = [os.path.join(HERE, "..", "..", "lib"), os.path.join(HERE, "..", "..", "money", "backtest")]
from lab import deep_prehist as DP, apr_frontier as AF  # noqa: E402
from zoo import evaluate as E  # noqa: E402


def test_point_restores_lib_and_years(tmp_path):
    before = (E.BL.CLEAN, E.BL.START, E.BL.END, list(E.BL.COINS), AF.YEARS)
    os.makedirs(tmp_path / "state/lab/deep/clean")
    (tmp_path / "state/lab/deep/clean/BTC_5m.pkl").write_bytes(b"")
    with DP._Point(str(tmp_path)):
        assert E.BL.COINS == ["BTC"] and AF.YEARS == DP.YEARS and E.BL.END == DP.END and E.BL.CLEAN.startswith(str(tmp_path))
    assert (E.BL.CLEAN, E.BL.START, E.BL.END, list(E.BL.COINS), AF.YEARS) == before
    assert DP.LIVE is False


def test_year_labels():
    e = pd.DatetimeIndex(["2021-10-01", "2022-09-30 23:59", "2022-10-01", "2023-09-30", "2023-10-01"], tz="UTC")
    assert DP._year(e).tolist() == ["y1", "y1", "y2", "y2", "out"]


def test_breaker_pauses_coin_after_losses():
    t0 = pd.Timestamp("2022-05-01", tz="UTC"); h = pd.Timedelta(hours=1)
    rows = [("LUNA", t0, -900), ("LUNA", t0 + 2 * h, -900), ("LUNA", t0 + 4 * h, +50),            # closed losses -1800bp before the 3rd: paused
            ("LUNA", t0 + pd.Timedelta(days=31), +50), ("BTC", t0 + 4 * h, -10)]                   # 30 days later: open again; other coins untouched
    t = pd.DataFrame([dict(coin=c, entry=e, bp_original=b, bars_original=4, f_fund="neg", coins_1h=1) for c, e, b in rows])
    assert DP.breaker(t, "original", "none").tolist() == [True, True, False, True, True]
    t.loc[1, "f_fund"] = "norm"                                                                   # the filter decides which trades count
    assert DP.breaker(t, "original", "fund_neg").tolist() == [True, True, True, True, True]


def test_regime_mask_drops_only_longs_on_below_days():
    below = pd.Series([False, True], index=pd.DatetimeIndex(["2022-06-01", "2022-06-02"], tz="UTC"))
    t = pd.DataFrame(dict(entry=pd.DatetimeIndex(["2022-06-01 10:00", "2022-06-02 10:00", "2022-06-02 11:00", "2022-06-03 01:00"], tz="UTC"), side=[1, 1, -1, 1]))
    assert DP.regime_mask(t, below).tolist() == [True, False, True, True]
