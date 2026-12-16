"""Engines wait (bounded) for a late Binance OI snapshot only when the rest of a rule already holds (2026-11-01)."""
import os, sys
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import pandas as pd
from micro_scalp import signals as G

T = pd.Timestamp("2026-10-30 00:15", tz="UTC"); CLOSE = T + G.BAR


def oi(last): return pd.Series([1.0, 1.0], index=[last - G.BAR, last])


def test_pending_only_when_late_and_rule_half_met():
    move = dict(z1h=-4.5, doi1h=-0.001, doi4h=0.0, fz=0.0, ret4h=0.0, atr=1.0, close=100.0)
    calm = dict(move, z1h=-1.0)
    assert G.oi_pending(oi(T), move, CLOSE) and not G.oi_pending(oi(CLOSE), move, CLOSE) and not G.oi_pending(oi(T), calm, CLOSE)
    sq = dict(calm, fz=1.5, ret4h=-0.01, doi4h=0.02)                    # crowded long, price down, OI 4h +2% (> half of 3%)
    assert G.oi_pending(oi(T), sq, CLOSE) and not G.oi_pending(oi(T), dict(sq, doi4h=0.005), CLOSE)


def test_wait_oi_refetches_until_published_then_rebuilds():
    clock = [CLOSE + pd.Timedelta(seconds=90)]; calls = []
    frames = {"BTC": pd.DataFrame([dict(z1h=-4.5, doi1h=0.0, doi4h=0.0, fz=0.0, ret4h=0.0, atr=1.0, close=1.0)], index=[T]),
              "SOL": pd.DataFrame([dict(z1h=-0.5, doi1h=0.0, doi4h=0.0, fz=0.0, ret4h=0.0, atr=1.0, close=1.0)], index=[T])}
    ois = {"BTC": oi(T), "SOL": oi(T)}
    def fetch(c):
        calls.append(c); return oi(CLOSE) if clock[0] >= CLOSE + pd.Timedelta(seconds=150) else oi(T)
    def sleep(s): clock[0] += pd.Timedelta(seconds=s)
    out = G.wait_oi(frames, ois, T, lambda c: "rebuilt", fetch, sleep, lambda: clock[0], log=lambda m: None)
    assert out == {"BTC": 150.0} and frames["BTC"] == "rebuilt" and set(calls) == {"BTC"}   # SOL: no rule half met, not waited


def test_wait_oi_gives_up_at_the_bound():
    clock = [CLOSE + pd.Timedelta(seconds=90)]
    frames = {"BTC": pd.DataFrame([dict(z1h=5.0, doi1h=0.0, doi4h=0.0, fz=0.0, ret4h=0.0, atr=1.0, close=1.0)], index=[T])}
    def sleep(s): clock[0] += pd.Timedelta(seconds=s)
    out = G.wait_oi(frames, {"BTC": oi(T)}, T, lambda c: "x", lambda c: oi(T), sleep, lambda: clock[0], log=lambda m: None)
    assert out == {"BTC": None} and (clock[0] - CLOSE).total_seconds() <= G.OI_WAIT_S + 15


def test_fade_crash_day_needs_btc_dumping_too():
    import numpy as np
    from lab import families as FA
    idx = pd.date_range("2026-01-01", periods=1200, freq="15min", tz="UTC"); rng = np.random.default_rng(5)
    walk = lambda: pd.Series(100 * np.exp(np.cumsum(rng.normal(0, 0.002, len(idx)))), index=idx)
    coin, btc_calm, btc_dump = walk(), walk(), walk()
    coin.iloc[-5:] = coin.iloc[-6] * np.array([1, 0.98, 0.96, 0.94, 0.92])          # the coin's last hour: -8 %, far past 5.4 sd
    btc_dump.iloc[-5:] = btc_dump.iloc[-6] * np.array([1, 0.99, 0.98, 0.97, 0.96])  # BTC -4 % over the same hour
    df = pd.DataFrame(dict(open=coin, high=coin, low=coin, close=coin, oi=1.0), index=idx)
    try:
        for b, fires in ((btc_calm, False), (btc_dump, True)):
            FA.CONTEXT["15m"] = pd.DataFrame(dict(BTC=b))
            p = np.asarray(FA.fade_crash_day(df, "ETH"), dtype=float)
            assert bool(p[-1] > 0) is fires and (p >= 0).all()                       # long only
    finally:
        FA.CONTEXT.pop("15m", None)
