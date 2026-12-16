"""money/backtest/strategies.intraday_mom (audit F10): anchor="ny" measures the first window from the 09:30 New York open,
not from the calendar date's first bar; DST via tz conversion; weekends give no signal; utc0 unchanged."""
import os, sys
import numpy as np, pandas as pd, pytest
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(SW, "money", "backtest"))
import strategies as S   # noqa: E402


def ny_day(date, early=100.0, open_=200.0, close30=190.0):
    """5m bars for one whole New York calendar date: price `early` before 09:30, the 09:30 bar opens at `open_`,
    the bar closing the first 30 min (09:55) closes at `close30`, flat at close30 after."""
    loc = pd.date_range(f"{date} 00:00", f"{date} 23:55", freq="5min", tz="America/New_York")
    m = np.asarray(loc.hour * 60 + loc.minute)
    o = np.where(m < 570, early, np.where(m == 570, open_, close30)).astype(float)
    c = np.where(m < 570, early, np.where(m < 595, open_, close30)).astype(float)
    df = pd.DataFrame(dict(open=o, high=np.maximum(o, c), low=np.minimum(o, c), close=c, volume=1.0), index=loc.tz_convert("UTC"))
    return df, m


def _last30(pos, m):
    w = (m >= 570 + 390 - 35) & (m < 570 + 390 - 5)
    return pos[w], pos[~w]


@pytest.mark.parametrize("date", ["2026-07-15", "2026-03-09", "2026-11-02"])   # summer, Monday after DST start, Monday after DST end
def test_ny_anchor_uses_0930_open(date):
    df, m = ny_day(date)                       # true first-30-min move 200 -> 190 = -5%; date's first price 100 would say +90%
    pos = np.asarray(S.intraday_mom(df, "BTC", w=30, anchor="ny"))
    inw, outw = _last30(pos, m)
    assert len(inw) == 6 and (inw == -1).all() and (outw == 0).all()


def test_ny_anchor_dst_utc_times():
    for date, utc_h in (("2026-03-06", 14), ("2026-03-09", 13), ("2026-10-30", 13), ("2026-11-02", 14)):
        df, m = ny_day(date)
        sid, mins, last, ins = S._session(df, "ny")
        assert df.index[ins][0] == pd.Timestamp(f"{date} {utc_h}:30", tz="UTC")


def test_ny_anchor_up_move_and_weekend():
    df, m = ny_day("2026-03-09", early=300.0, open_=100.0, close30=110.0)   # +10% true, date's first price says -63%
    inw, _ = _last30(np.asarray(S.intraday_mom(df, "BTC", anchor="ny")), m)
    assert (inw == 1).all()
    sat, _ = ny_day("2026-03-07")
    assert (np.asarray(S.intraday_mom(sat, "BTC", anchor="ny")) == 0).all()


def _old_utc0(df, w=30):
    sid, mins, last, ins = S._session(df, "utc0"); L = 1440
    g = pd.Series(sid, index=df.index).values
    o = df.open.groupby(g).transform("first")
    step = (df.index[1] - df.index[0]).total_seconds() / 60
    at_w = ins & (mins == w - step)
    r1 = pd.Series(np.where(at_w, df.close / o - 1, np.nan), index=df.index).groupby(g).transform("max")
    window = ins & (mins >= L - 30 - step) & (mins < L - step)
    return np.where(window, np.sign(r1.fillna(0).values), 0.0)


@pytest.mark.parametrize("w", [30, 60])
def test_utc0_anchor_unchanged(w):
    rng = np.random.default_rng(7); idx = pd.date_range("2026-03-05", periods=288 * 6, freq="5min", tz="UTC")
    c = 100 * np.exp(np.cumsum(rng.normal(0, 0.002, len(idx))))
    df = pd.DataFrame(dict(open=np.r_[c[0], c[:-1]] * (1 + rng.normal(0, 1e-4, len(idx))), high=c * 1.001, low=c * 0.999, close=c, volume=1.0), index=idx)
    new = np.asarray(S.intraday_mom(df, "BTC", w=w, anchor="utc0")); old = _old_utc0(df, w)
    assert np.array_equal(new, old) and (new != 0).any()
