"""Hyperliquid candles kept in memory per (coin, interval, days) and topped up with the last few bars instead of refetched whole.

2026-11-01: the 15m judge in bin/live.py spent 186 s fetching its frames at 02:45. The zoo cycle (24 full candle reads, ~1100 of
the IP's 1200 HL weight a minute), the judge (6 x 40 days of 15m, ~500) and the hourly snapshot all landed in the same minute
after the judge moved next to the zoo write; the 429 back-off (5 + 10 + 15 s ...) then held the fade signal. HL charges
candleSnapshot 20 + 1 per 60 candles returned: 40 days of 15m = ~84, the top-up = ~20.

A full read when the cache is empty, older than a day at its end, or older than FULL_EVERY_S (self-heal for revised bars);
otherwise from the cached bar three back. Closed bars only. Same frame as a full read (lib/tests/test_candles.py).
"""
from __future__ import annotations
import time
import pandas as pd

LIVE = False
TFMS = {"5m": 300_000, "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000}
DAY_MS = 86_400_000
FULL_EVERY_S = 6 * 3600
g = globals(); g.setdefault("_K", {})             # (coin, tf, days) -> (frame, time of the last full read); kept across reloads


def _fetch(coin: str, tf: str, start_ms: int, end_ms: int) -> pd.DataFrame:
    from micro_scalp import data as D
    d = D._post({"type": "candleSnapshot", "req": {"coin": coin, "interval": tf, "startTime": start_ms, "endTime": end_ms}})
    k = pd.DataFrame(d)
    if not len(k): return pd.DataFrame(columns=["open", "high", "low", "close", "volume"], index=pd.DatetimeIndex([], tz="UTC"))
    k.index = pd.to_datetime(k.t, unit="ms", utc=True)
    return k[["o", "h", "l", "c", "v"]].astype(float).rename(columns=dict(o="open", h="high", l="low", c="close", v="volume"))


def get(coin: str, tf: str, days: float, now_ms: int | None = None, fetch=_fetch) -> pd.DataFrame:
    """Closed bars of the last `days` days, as a full candleSnapshot read would return them."""
    now_ms = now_ms or int(time.time() * 1000); full = now_ms - int(days * DAY_MS); key = (coin, tf, days)
    old, t_full = _K.get(key, (None, 0.0))
    inc = (old is not None and len(old) > 3 and now_ms - old.index[-1].timestamp() * 1000 < DAY_MS
           and now_ms / 1000 - t_full < FULL_EVERY_S)
    k = fetch(coin, tf, int(old.index[-3].timestamp() * 1000) if inc else full, now_ms)
    if inc:
        k = pd.concat([old, k]); k = k[~k.index.duplicated(keep="last")].sort_index()
    else:
        t_full = now_ms / 1000
    k = k[(k.index >= pd.Timestamp(full, unit="ms", tz="UTC")) & (k.index + pd.Timedelta(milliseconds=TFMS[tf]) <= pd.Timestamp(now_ms, unit="ms", tz="UTC"))]
    _K[key] = (k, t_full)
    return k


g.setdefault("_F", {})                            # (coin, days) -> (hourly funding, time of the last full read)


def funding(coin: str, days: float, now_ms: int | None = None, fetch=None) -> "pd.Series":
    """HL hourly funding of the last `days` days, topped up from the cached point two back (fundingHistory is 20 + 1 per 20
    items: 42 days = ~2 pages, ~110 weight; the top-up ~20). Full read on the same rules as get()."""
    from micro_scalp import data as D
    fetch = fetch or D.hl_funding
    now_ms = now_ms or int(time.time() * 1000); full = now_ms - int(days * DAY_MS); key = (coin, days)
    old, t_full = _F.get(key, (None, 0.0))
    inc = (old is not None and len(old) > 2 and now_ms - old.index[-1].timestamp() * 1000 < DAY_MS
           and now_ms / 1000 - t_full < FULL_EVERY_S)
    f = fetch(coin, int(old.index[-2].timestamp() * 1000) if inc else full)
    if inc:
        f = pd.concat([old, f]); f = f[~f.index.duplicated(keep="last")].sort_index()
    else:
        t_full = now_ms / 1000
    f = f[f.index >= pd.Timestamp(full, unit="ms", tz="UTC")]
    _F[key] = (f, t_full)
    return f
