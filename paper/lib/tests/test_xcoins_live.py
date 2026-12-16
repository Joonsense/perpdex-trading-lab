"""Extra-coin live reads (lib/learn/xcoins.py): the incremental candle / funding cache. Fixed fake API, nothing is fetched."""
import os, sys
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(SW, "lib"))
import pandas as pd  # noqa: E402
from learn import xcoins as XC  # noqa: E402
from micro_scalp import data as D  # noqa: E402

BAR = 900_000


def bars(t0, t1, px):
    return [dict(t=t, o=px(t), h=px(t), l=px(t), c=px(t), v=1.0) for t in range(t0, t1 + 1, BAR)]


def test_candles_full_once_then_incremental(monkeypatch):
    now = int(pd.Timestamp("2026-10-30 16:00", tz="UTC").timestamp() * 1000); asked = []
    def post(body, px=lambda t: 1.0):
        r = body["req"]; asked.append(r["startTime"]); t0 = -(-r["startTime"] // BAR) * BAR
        return bars(t0, r["endTime"] - BAR, px)
    monkeypatch.setattr(XC, "_LK", {}); monkeypatch.setattr(D, "_post", post)
    a = XC._live_k("ZEC", now)
    assert asked == [now - 40 * XC.DAY_MS] and len(a) == 40 * 96
    monkeypatch.setattr(D, "_post", lambda body: post(body, px=lambda t: 2.0))   # the bars since the cached end are re-read
    b = XC._live_k("ZEC", now + 2 * BAR)
    assert asked[-1] == int(a.index[-3].timestamp() * 1000) and len(b) == len(a)       # window stays 40 days
    assert b.index.is_unique and b.close.iloc[-1] == 2.0 and b.close.iloc[-5] == 2.0 and b.close.iloc[-6] == 1.0 and b.index[-1] == a.index[-1] + pd.Timedelta(minutes=30)


def test_funding_incremental(monkeypatch):
    now = int(pd.Timestamp("2026-10-30 16:00", tz="UTC").timestamp() * 1000); H = 3_600_000; asked = []
    def fund(c, start):
        asked.append(start); t0 = -(-start // H) * H
        return pd.Series(0.0001, index=pd.to_datetime(list(range(t0, now + 1, H)), unit="ms", utc=True))
    monkeypatch.setattr(XC, "_LF", {}); monkeypatch.setattr(D, "hl_funding", fund)
    a = XC._live_f("ZEC", now); b = XC._live_f("ZEC", now)
    assert asked[0] == now - 40 * XC.DAY_MS and asked[1] == int(a.index[-2].timestamp() * 1000) and b.equals(a)


def test_cache_survives_the_child_process(monkeypatch, tmp_path):
    monkeypatch.setattr(XC, "LIVE_CACHE", str(tmp_path / "c.pkl"))
    k = pd.DataFrame(dict(close=[1.0, 2.0]), index=pd.to_datetime([0, BAR], unit="ms", utc=True))
    monkeypatch.setattr(XC, "_LK", {"ZEC": k}); monkeypatch.setattr(XC, "_LF", {})
    XC._cache_io(True)
    monkeypatch.setattr(XC, "_LK", {}); XC._cache_io(False)
    assert XC._LK["ZEC"].equals(k)
    monkeypatch.setattr(XC, "live_signals", lambda coins: dict(fallback=list(coins)))
    monkeypatch.setattr(XC.sys, "executable", "/nonexistent/python")          # the child fails: read in process
    assert XC.live_signals_proc(["ZEC"]) == dict(fallback=["ZEC"])
