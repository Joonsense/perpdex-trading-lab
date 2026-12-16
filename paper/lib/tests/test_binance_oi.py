"""binance_oi stops when Binance repeats its newest snapshot (2026-11-01: XRP looped ~180 s after :30 until the new bar)."""
from micro_scalp import data as D

Q = 900_000


def _fake(newest):
    calls = []
    def get(url, **p):
        calls.append(p["startTime"])
        ts = [t for t in range(0, newest + 1, Q) if p["startTime"] <= t <= p["endTime"]][:p["limit"]] or [newest]
        return [dict(timestamp=t, sumOpenInterestValue=str(t / Q)) for t in ts]
    return get, calls


def test_stops_on_repeated_newest_snapshot(monkeypatch):
    newest = 1_000 * Q
    get, calls = _fake(newest)
    monkeypatch.setattr(D, "_get", get); monkeypatch.setattr(D.time, "sleep", lambda s: None)
    monkeypatch.setattr(D.time, "time", lambda: (newest + Q + 60_000) / 1000)    # the next bar is due but not published yet
    s = D.binance_oi("XRP", newest - 8 * Q, newest + Q + 60_000)
    assert len(calls) == 2 and s.index[-1].value // 1_000_000 == newest and len(s) == 9


def test_pages_through_full_reads(monkeypatch):
    newest = 1_200 * Q
    get, calls = _fake(newest)
    monkeypatch.setattr(D, "_get", get); monkeypatch.setattr(D.time, "sleep", lambda s: None)
    monkeypatch.setattr(D.time, "time", lambda: (newest + 60_000) / 1000)
    s = D.binance_oi("BTC", 0, newest + 60_000)
    assert len(s) == 1_201 and len(calls) == 3
