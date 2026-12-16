"""lib/learn/candles.py: cached candles topped up from three bars back equal a full read, ask for little, and refetch in full
when the cache is stale or old."""
import numpy as np, pandas as pd
from learn import candles as KC


def _src(tf="15m", n=6000):
    i = pd.date_range("2026-09-01", periods=n, freq="15min", tz="UTC")
    return pd.DataFrame(dict(open=np.arange(n, dtype=float), high=np.arange(n) + 1.0, low=np.arange(n) - 1.0, close=np.arange(n) + 0.5, volume=np.ones(n)), index=i)


def _fetcher(src, asked, revise=None):
    def f(coin, tf, start, end):
        asked.append(start)
        k = src[(src.index >= pd.Timestamp(start, unit="ms", tz="UTC")) & (src.index <= pd.Timestamp(end, unit="ms", tz="UTC"))].copy()
        if len(k): k.iloc[-1, k.columns.get_loc("close")] += 1000.0          # the still-forming bar, not final yet
        return k
    return f


def _full(src, now, days):
    lo = now - pd.Timedelta(days=days)
    return src[(src.index >= lo) & (src.index + pd.Timedelta("15min") <= now)]


def test_topup_matches_full_read(monkeypatch):
    monkeypatch.setattr(KC, "_K", {}); src = _src(); asked = []
    t = pd.Timestamp("2026-10-20 10:00:07", tz="UTC")
    for step in range(12):                                     # 12 closes in a row, 15 min apart
        now = t + pd.Timedelta(minutes=15 * step); ms = int(now.timestamp() * 1000)
        got = KC.get("BTC", "15m", 40, ms, fetch=_fetcher(src, asked))
        pd.testing.assert_frame_equal(got, _full(src, now, 40), check_freq=False)
    assert asked[0] == int((t - pd.Timedelta(days=40)).timestamp() * 1000)                 # first call: the whole window
    assert all(a >= int((t - pd.Timedelta(hours=1)).timestamp() * 1000) for a in asked[1:])  # then only the last bars


def test_full_read_when_stale_or_old(monkeypatch):
    monkeypatch.setattr(KC, "_K", {}); src = _src(); asked = []
    t = pd.Timestamp("2026-10-20 10:00:07", tz="UTC"); ms = lambda x: int(x.timestamp() * 1000)
    KC.get("BTC", "15m", 40, ms(t), fetch=_fetcher(src, asked))
    later = t + pd.Timedelta(days=2)                                    # cache end older than a day: full read
    got = KC.get("BTC", "15m", 40, ms(later), fetch=_fetcher(src, asked))
    assert asked[-1] == ms(later - pd.Timedelta(days=40))
    pd.testing.assert_frame_equal(got, _full(src, later, 40), check_freq=False)
    late = later + pd.Timedelta(seconds=KC.FULL_EVERY_S + 60)        # FULL_EVERY_S after the last full read: full read again
    KC.get("BTC", "15m", 40, ms(late), fetch=_fetcher(src, asked))
    assert asked[-1] == ms(late - pd.Timedelta(days=40))


def test_funding_topup_matches_full_read(monkeypatch):
    monkeypatch.setattr(KC, "_F", {})
    full = pd.Series(np.arange(3000.0), index=pd.date_range("2026-07-01", periods=3000, freq="h", tz="UTC")); asked = []
    def fetch(now):
        def f(coin, t):
            asked.append(t); return full[(full.index >= pd.Timestamp(t, unit="ms", tz="UTC")) & (full.index <= now)]
        return f
    t = pd.Timestamp("2026-10-20 10:00:07", tz="UTC")
    for step in range(5):
        now = t + pd.Timedelta(hours=step); ms = int(now.timestamp() * 1000)
        got = KC.funding("BTC", 42, ms, fetch=fetch(now))
        want = full[(full.index >= now - pd.Timedelta(days=42)) & (full.index <= now)]
        pd.testing.assert_series_equal(got, want, check_freq=False)
    assert asked[0] == int((t - pd.Timedelta(days=42)).timestamp() * 1000)
    assert all(a >= int((t - pd.Timedelta(hours=3)).timestamp() * 1000) for a in asked[1:])
