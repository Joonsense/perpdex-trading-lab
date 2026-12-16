"""Public read-only data for micro_scalp (no keys, no accounts, no order endpoints).

  Hyperliquid info API   candleSnapshot 15m (price path), fundingHistory (funding z + HL settlement), meta (size decimals),
                         metaAndAssetCtxs (current funding), l2Book (slippage)
  Lighter public API     orderBookDetails (min order, size decimals), funding-rates / fundings (funding), orderBookOrders (slippage)
  Binance public data    futures/data/openInterestHist 15m (OI; Hyperliquid has no OI history). Kept only ~30 days by Binance.
Order books are read through lib/swanperp/venues.py (_levels + walk), the same fetchers the other paper engines use.
"""
from __future__ import annotations
import math, time
import pandas as pd, requests
from swanperp import venues as V
from swanperp.fees import TAKER

HL = "https://api.hyperliquid.xyz/info"
LIGHTER = V.LIGHTER
BN_OI = "https://fapi.binance.com/futures/data/openInterestHist"
OI_NO_PROGRESS_STOP = True                            # bin/learn.py reloads this module in bin/live.py once when missing
S = requests.Session(); S.headers["User-Agent"] = "swan-paper-micro-scalp/0.1"
COINS = ["BTC", "ETH", "SOL", "XRP", "DOGE", "SUI"]   # money/backtest/signals.py COINS
FEES = {"lighter": TAKER["lighter"], "hyperliquid": TAKER["hyperliquid"]}


def _retry(fn, conn_tries=3):
    """429 / 5xx: back off and retry a few times (this IP also serves the SWAN engine and the other paper loops). A dropped
    connection or a timeout: retry after 1 s, 2 s (zoo lost 31 frame reads to 'Connection reset by peer' 10-20 .. 11-01, each a
    coin skipped for the cycle; the first retry usually lands)."""
    c = 0
    for i in range(5):
        try: r = fn()
        except (requests.ConnectionError, requests.Timeout):
            c += 1
            if c >= conn_tries: raise
            time.sleep(c); continue
        if r.status_code != 429 and r.status_code < 500: break
        time.sleep(5 * (i + 1))
    r.raise_for_status(); return r.json()


def _post(body):
    return _retry(lambda: S.post(HL, json=body, timeout=20))


def _get(url, **params):
    return _retry(lambda: S.get(url, params=params, timeout=20))


def hl_candles(coin: str, start_ms: int, end_ms: int, closed_only=True) -> pd.DataFrame:
    d = _post({"type": "candleSnapshot", "req": {"coin": coin, "interval": "15m", "startTime": start_ms, "endTime": end_ms}})
    df = pd.DataFrame(d)
    df.index = pd.to_datetime(df.t, unit="ms", utc=True)
    df = df[["o", "h", "l", "c", "v"]].astype(float).rename(columns=dict(o="open", h="high", l="low", c="close", v="volume"))
    if closed_only:
        df = df[df.index + pd.Timedelta("15min") <= pd.Timestamp.now("UTC")]   # drop the still-forming candle
    return df


def binance_oi(coin: str, start_ms: int, end_ms: int) -> pd.Series:
    """USD OI snapshots (sumOpenInterestValue) stamped at the snapshot time. 500 per request, ~30 days kept by Binance."""
    out, t = [], max(start_ms, int(time.time() * 1000) - int(29.9 * 86400000))
    while t < end_ms:
        d = _get(BN_OI, symbol=coin + "USDT", period="15m", limit=500, startTime=t, endTime=min(end_ms, t + 500 * 900000))
        if not d: t += 500 * 900000; continue
        out += [(int(x["timestamp"]), float(x["sumOpenInterestValue"])) for x in d]
        if out[-1][0] + 1 <= t: break                     # Binance answers a startTime past its newest snapshot with that snapshot
        t = out[-1][0] + 1                                # again: before it publishes the new bar (up to ~3 min after :00/:30)
        if len(d) < 500 and t >= end_ms - 900000: break
        time.sleep(0.15)
    if not out: return pd.Series(dtype=float)
    s = pd.Series([v for _, v in out], index=pd.to_datetime([k for k, _ in out], unit="ms", utc=True))
    return s[~s.index.duplicated(keep="last")].sort_index()


def binance_oi_recent(coin: str, n: int = 40) -> pd.Series:
    d = _get(BN_OI, symbol=coin + "USDT", period="15m", limit=n)
    return pd.Series([float(x["sumOpenInterestValue"]) for x in d], index=pd.to_datetime([int(x["timestamp"]) for x in d], unit="ms", utc=True))


def hl_funding(coin: str, start_ms: int) -> pd.Series:
    rows, t = [], start_ms
    while True:
        d = _post({"type": "fundingHistory", "coin": coin, "startTime": t})
        if not d: break
        rows += d; t = d[-1]["time"] + 1
        if len(d) < 500: break
        time.sleep(0.2)
    s = pd.Series([float(x["fundingRate"]) for x in rows], index=pd.to_datetime([x["time"] for x in rows], unit="ms", utc=True), dtype=float)
    return s[~s.index.duplicated(keep="last")].sort_index()


def lighter_markets() -> dict:
    return {o["symbol"]: o for o in _get(f"{LIGHTER}/orderBookDetails")["order_book_details"]
            if o.get("status") == "active" and o.get("market_type", "perp") == "perp"}


def lighter_funding(market_id: int, start_s: int, end_s: int) -> pd.Series:
    """Hourly Lighter funding, + = longs pay (same sign rule as lib/swanperp/history.py)."""
    d = _get(f"{LIGHTER}/fundings", market_id=market_id, resolution="1h", start_timestamp=start_s, end_timestamp=end_s, count_back=1000)
    pts = [(int(x["timestamp"]), (float(x["rate"]) / 100) * (1 if x["direction"] == "long" else -1)) for x in d.get("fundings", [])]
    s = pd.Series([v for _, v in pts], index=pd.to_datetime([k for k, _ in pts], unit="s", utc=True), dtype=float)
    return s[~s.index.duplicated(keep="last")].sort_index()


def market_specs(coins=COINS) -> dict:
    """{venue: {coin: dict(min_quote, min_base, step, key)}} from the venues' public metadata."""
    meta = _post({"type": "meta"})["universe"]
    hl = {u["name"]: u for u in meta}
    lm = lighter_markets()
    out = {"hyperliquid": {}, "lighter": {}}
    for c in coins:
        if c in hl:
            out["hyperliquid"][c] = dict(min_quote=10.0, min_base=0.0, step=10 ** -int(hl[c]["szDecimals"]), key=c)
        if c in lm:
            o = lm[c]
            out["lighter"][c] = dict(min_quote=float(o["min_quote_amount"]), min_base=float(o["min_base_amount"]),
                                     step=10 ** -int(o["size_decimals"]), key=o["market_id"])
    try:     # on-chain precision: tick grid, maintenance margin, liquidation fee (lib/onchain/specs.py, 6h cache)
        from onchain import specs as OS
        oc = OS.refresh_specs()
        for v in out:
            for c, sp in out[v].items():
                e = OS.engine_spec(v, c, oc)
                if e: sp.update({k: e[k] for k in ("tick", "tick_rule", "sz_decimals", "mmf", "liq_fee", "imf", "max_lev", "maker", "taker") if k in e})
    except Exception:  # noqa: BLE001  specs down: the engine runs without tick rounding / margin check, as before
        pass
    return out


def funding_now(specs) -> dict:
    """{venue: {coin: hourly rate}} at this moment (+ = longs pay)."""
    out = {"hyperliquid": {}, "lighter": {}}
    for r in V.hyperliquid():
        if r["symbol"] in specs["hyperliquid"]: out["hyperliquid"][r["symbol"]] = r["hourly"]
    for r in V.lighter():
        if r["symbol"] in specs["lighter"]: out["lighter"][r["symbol"]] = r["hourly"]
    return out


def book_slip_bps(venue: str, key, side: int, notional: float) -> tuple[float, float] | None:
    """(slippage bps from mid for a taker order of `notional` USD on `side`, mid), from the venue's live order book."""
    bids, asks = V._levels(venue, key)
    if not bids or not asks: return None
    mid = (bids[0][0] + asks[0][0]) / 2
    MIDS[(venue, key)] = (time.time(), mid)
    px = V.walk(asks if side > 0 else bids, notional)
    if px is None or mid <= 0: return None
    return side * (px / mid - 1) * 1e4, mid


def sample_after(event: dict, coin: str, side: int, path: str, offsets=(0, 1, 5, 30, 60, 300)):
    """After a liquidation-fade entry: HL mid at +0, 1, 5, 30, 60 and 300 seconds from now, in a background thread, one
    row per event to `path` (bp in the trade direction vs the +0 mid). Read-only (info allMids)."""
    import json, threading
    def run():
        t0 = time.time(); marks = {}
        for o in offsets:
            time.sleep(max(0.0, t0 + o - time.time()))
            try: marks[str(o)] = float(_post({"type": "allMids"})[coin])
            except Exception: marks[str(o)] = None   # noqa: BLE001
        m0 = marks.get("0")
        row = dict(event_id=event.get("event_id"), coin=coin, side=side, state=event.get("cascade_state"), at=t0, marks=marks,
                   bp={o: (round(side * (m / m0 - 1) * 1e4, 3) if m and m0 else None) for o, m in marks.items()})
        with open(path, "a") as f: f.write(json.dumps(row) + "\n")
    threading.Thread(target=run, daemon=True).start()


MIDS: dict = {}     # (venue, key) -> (unix time, mid) from the last live book read


def basis(venue: str, coin: str, specs: dict, max_age_s: float = 60.0) -> float | None:
    """Live venue mid / Hyperliquid mid - 1 for coin (the signal price is HL's). Uses book reads from the last minute,
    fetching a book only when none is fresh. None when either side is unavailable."""
    if venue == "hyperliquid": return 0.0
    def mid(v, key):
        t = MIDS.get((v, key))
        if t and time.time() - t[0] <= max_age_s: return t[1]
        r = book_slip_bps(v, key, 1, 10.0)
        return r[1] if r else None
    try:
        vm = mid(venue, specs[venue][coin]["key"]); hm = mid("hyperliquid", specs["hyperliquid"][coin]["key"])
    except Exception:  # noqa: BLE001
        return None
    return vm / hm - 1 if vm and hm else None


def slip_table(specs, notional=200.0) -> dict:
    """{venue: {coin: average buy/sell slippage bps}} at `notional`, measured once (used for backtests and as a fallback)."""
    out = {}
    for v, cs in specs.items():
        out[v] = {}
        for c, sp in cs.items():
            try:
                b, s = book_slip_bps(v, sp["key"], 1, notional), book_slip_bps(v, sp["key"], -1, notional)
                if b and s: out[v][c] = round((b[0] + s[0]) / 2, 4)
            except Exception:  # noqa: BLE001  a venue down for one coin must not stop the others
                pass
            time.sleep(0.15)
    return out


def finite(x):
    return x is not None and isinstance(x, (int, float)) and math.isfinite(x)
