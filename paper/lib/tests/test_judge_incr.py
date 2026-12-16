"""bin/learn.py _incr: cached funding / OI topped up from the last point equals a full refetch, and asks for little."""
import importlib.util, os, sys
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, ".."))
import numpy as np, pandas as pd  # noqa: E402
spec = importlib.util.spec_from_file_location("learn_cli_t", os.path.join(HERE, "..", "..", "bin", "learn.py"))
LRN = importlib.util.module_from_spec(spec); spec.loader.exec_module(LRN)


def test_incr_matches_full_fetch():
    full = pd.Series(np.arange(2000.0), index=pd.date_range("2026-09-01", periods=2000, freq="h", tz="UTC"))
    asked = []
    def fetch(now):
        def f(t):
            asked.append(t); return full[(full.index >= pd.Timestamp(t, unit="ms", tz="UTC")) & (full.index <= now)]
        return f
    keep = 40 * 86_400_000; st = {}
    n1 = pd.Timestamp("2026-10-20", tz="UTC"); n2 = pd.Timestamp("2026-10-22 05:00", tz="UTC")
    LRN._incr(st, "_f", "BTC", fetch(n1), keep, int(n1.timestamp() * 1000))
    got = LRN._incr(st, "_f", "BTC", fetch(n2), keep, int(n2.timestamp() * 1000))
    want = full[(full.index >= n2 - pd.Timedelta(milliseconds=keep)) & (full.index <= n2)]
    assert got.equals(want)
    assert asked[-1] == int((n1 - pd.Timedelta(hours=2)).timestamp() * 1000)        # second call asked only from the last point - 2 h


def test_regime_frames_wait_for_close_oi(monkeypatch):
    """Binance publishes the :00/:30 OI late: the last bar's OI is NaN (not the snapshot 15 min older) until the next judge."""
    from micro_scalp import data as D
    from learn import candles as KC
    now = pd.Timestamp.now("UTC"); close = now.floor("15min"); idx = pd.date_range(end=close - pd.Timedelta("15min"), periods=300, freq="15min", tz="UTC")
    k = pd.DataFrame(dict(open=1.0, high=1.01, low=0.99, close=1.0, volume=10.0), index=idx)
    oi_pts = pd.Series(np.arange(1.0, 302.0), index=pd.date_range(end=close, periods=301, freq="15min", tz="UTC"))
    published = {"upto": close - pd.Timedelta("15min")}
    monkeypatch.setattr(LRN, "COINS", ["BTC"]); monkeypatch.setattr(LRN.time, "sleep", lambda s: None)
    monkeypatch.setattr(KC, "get", lambda c, tf, days, now_ms=None, fetch=None: k)
    monkeypatch.setattr(D, "hl_funding", lambda c, t: pd.Series([0.0001], index=[idx[-1]]))
    monkeypatch.setattr(D, "binance_oi", lambda c, s, e: oi_pts[(oi_pts.index >= pd.Timestamp(s, unit="ms", tz="UTC")) & (oi_pts.index <= published["upto"])])
    st = {}
    fr = LRN.regime_inputs(st)
    assert np.isnan(fr["BTC"].oi.iloc[-1]) and fr["BTC"].oi.iloc[-2] == 300.0 and st["_frames_oi_wait"] == ["BTC"]
    published["upto"] = close
    fr = LRN.regime_inputs(st)
    assert fr["BTC"].oi.iloc[-1] == 301.0 and st["_frames_oi_wait"] == []
