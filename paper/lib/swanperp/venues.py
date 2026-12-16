"""Public, read-only market + order-book fetchers for 7 venues (requests only, no keys).

Each market fetcher returns normalized dicts:
  symbol, venue, hourly (fraction per hour, + = longs pay), interval_h, mark, oi_usd, vol_usd, book_key
book(venue, rec, notional) returns (buy_avg, sell_avg, mid) for a market order of `notional` USD,
or None if the visible book is too thin.
"""
from __future__ import annotations
import requests

UA = {"User-Agent": "swan-funding-bot/0.1"}
T = 20
HOURS_YEAR = 8760


def _f(x, d=0.0):
    try:
        return float(x)
    except (TypeError, ValueError):
        return d


def norm_symbol(s: str) -> str:
    s = s.upper()
    for p in ("1000000", "100000", "10000", "1000"):
        if s.startswith(p) and len(s) > len(p):
            return "K" + s[len(p):] if p == "1000" else s
    return s


def _rec(venue, sym, hourly, interval, px, oi_usd, vol, key):
    return dict(symbol=norm_symbol(sym), venue=venue, hourly=hourly, interval_h=interval, mark=_f(px),
                oi_usd=round(_f(oi_usd), 2), vol_usd=round(_f(vol), 2), book_key=key)


def _get(url, **kw):
    r = requests.get(url, headers=UA, timeout=T, **kw)
    r.raise_for_status()
    return r.json()


def _post(url, payload):
    r = requests.post(url, json=payload, headers=UA, timeout=T)
    r.raise_for_status()
    return r.json()


# ---------------- markets ----------------
def hyperliquid():
    meta, ctx = _post("https://api.hyperliquid.xyz/info", {"type": "metaAndAssetCtxs"})
    out = []
    for u, c in zip(meta["universe"], ctx):
        if u.get("isDelisted"):
            continue
        px = _f(c.get("markPx"))
        out.append(_rec("hyperliquid", u["name"], _f(c.get("funding")), 1, px, _f(c.get("openInterest")) * px, c.get("dayNtlVlm"), u["name"]))
    return out


LIGHTER = "https://mainnet.zklighter.elliot.ai/api/v1"


def lighter():
    ob = _get(f"{LIGHTER}/orderBookDetails")["order_book_details"]
    fr = _get(f"{LIGHTER}/funding-rates")["funding_rates"]
    rate = {x["market_id"]: _f(x["rate"]) for x in fr if x.get("exchange") == "lighter"}  # 8h-equivalent
    out = []
    for o in ob:
        if o.get("status") != "active" or o.get("market_type", "perp") != "perp" or o["market_id"] not in rate:
            continue
        px = _f(o.get("mark_price") or o.get("last_trade_price"))
        out.append(_rec("lighter", o["symbol"], rate[o["market_id"]] / 8, 1, px, _f(o.get("open_interest")) * px,
                        o.get("daily_quote_token_volume"), o["market_id"]))
    return out


def extended():
    d = _get("https://api.starknet.extended.exchange/api/v1/info/markets")["data"]
    out = []
    for m in d:
        if not m.get("active") or m.get("status") != "ACTIVE" or m.get("type", "PERPETUAL") != "PERPETUAL":
            continue
        s = m.get("marketStats") or {}
        out.append(_rec("extended", m["assetName"], _f(s.get("fundingRate")), 1, s.get("markPrice"), s.get("openInterest"),
                        s.get("dailyVolume"), m["name"]))
    return out


def variational():
    d = _get("https://omni-client-api.prod.ap-northeast-1.variational.io/metadata/stats")["listings"]
    out = []
    for x in d:
        oi = x.get("open_interest") or {}
        oi_side = (_f(oi.get("long_open_interest")) + _f(oi.get("short_open_interest"))) / 2
        iv = _f(x.get("funding_interval_s"), 28800) / 3600 or 8
        # funding_rate is an annualized decimal (BTC 0.1095 = 10.95% APR)
        out.append(_rec("variational", x["ticker"], _f(x.get("funding_rate")) / HOURS_YEAR, iv, x.get("mark_price"), oi_side,
                        x.get("volume_24h"), x.get("quotes") or {}))
    return out


def pacifica():
    d = _get("https://api.pacifica.fi/api/v1/info/prices")["data"]
    return [_rec("pacifica", x["symbol"], _f(x.get("funding")), 1, x.get("mark"), _f(x.get("open_interest")) * _f(x.get("mark")),
                 x.get("volume_24h"), x["symbol"]) for x in d]


def bybit():
    d = _get("https://api.bybit.com/v5/market/tickers", params={"category": "linear"})["result"]["list"]
    out = []
    for x in d:
        s = x["symbol"]
        if not s.endswith("USDT") or x.get("deliveryTime", "0") not in ("0", ""):
            continue
        iv = _f(x.get("fundingIntervalHour"), 8) or 8
        out.append(_rec("bybit", s[:-4], _f(x.get("fundingRate")) / iv, iv, x.get("markPrice"), x.get("openInterestValue"),
                        x.get("turnover24h"), s))
    return out


def dydx():
    m = _get("https://indexer.dydx.trade/v4/perpetualMarkets")["markets"]
    out = []
    for k, v in m.items():
        if v.get("status") != "ACTIVE":
            continue
        px = _f(v.get("oraclePrice"))
        out.append(_rec("dydx", k.split("-")[0], _f(v.get("nextFundingRate")), 1, px, _f(v.get("openInterest")) * px, v.get("volume24H"), k))
    return out


MARKETS = dict(hyperliquid=hyperliquid, lighter=lighter, extended=extended, variational=variational,
               pacifica=pacifica, bybit=bybit, dydx=dydx)


# ---------------- order books ----------------
def _levels(venue, key):
    """Return (bids, asks) as lists of (price, size_base), best first."""
    if venue in _ext.MARKETS:
        return _ext.levels(venue, key)
    if venue == "hyperliquid":
        lv = _post("https://api.hyperliquid.xyz/info", {"type": "l2Book", "coin": key})["levels"]
        return [(_f(x["px"]), _f(x["sz"])) for x in lv[0]], [(_f(x["px"]), _f(x["sz"])) for x in lv[1]]
    if venue == "lighter":
        d = _get(f"{LIGHTER}/orderBookOrders", params={"market_id": key, "limit": 100})
        return ([(_f(x["price"]), _f(x["remaining_base_amount"])) for x in d.get("bids", [])],
                [(_f(x["price"]), _f(x["remaining_base_amount"])) for x in d.get("asks", [])])
    if venue == "extended":
        d = _get(f"https://api.starknet.extended.exchange/api/v1/info/markets/{key}/orderbook")["data"]
        return [(_f(x["price"]), _f(x["qty"])) for x in d.get("bid", [])], [(_f(x["price"]), _f(x["qty"])) for x in d.get("ask", [])]
    if venue == "pacifica":
        lv = _get("https://api.pacifica.fi/api/v1/book", params={"symbol": key})["data"]["l"]
        return [(_f(x["p"]), _f(x["a"])) for x in lv[0]], [(_f(x["p"]), _f(x["a"])) for x in lv[1]]
    if venue == "bybit":
        d = _get("https://api.bybit.com/v5/market/orderbook", params={"category": "linear", "symbol": key, "limit": 200})["result"]
        return [(_f(p), _f(s)) for p, s in d["b"]], [(_f(p), _f(s)) for p, s in d["a"]]
    if venue == "dydx":
        d = _get(f"https://indexer.dydx.trade/v4/orderbooks/perpetualMarket/{key}")
        return [(_f(x["price"]), _f(x["size"])) for x in d["bids"]], [(_f(x["price"]), _f(x["size"])) for x in d["asks"]]
    raise ValueError(venue)


def walk(levels, notional):
    """Average fill price for `notional` USD against levels [(px, size)], or None if too thin."""
    left, cost, qty = notional, 0.0, 0.0
    for px, sz in levels:
        if px <= 0 or sz <= 0:
            continue
        take = min(left, px * sz)
        cost += take
        qty += take / px
        left -= take
        if left <= 1e-9:
            return cost / qty
    return None


def variational_fill(quotes, notional):
    """Interpolate Variational RFQ quotes (size_1k, size_100k) for notional. Returns (buy, sell)."""
    q1, q100 = quotes.get("size_1k") or {}, quotes.get("size_100k") or {}
    if not q1 or not q100:
        return None
    w = min(max((notional - 1_000) / 99_000, 0.0), 1.0)
    buy = _f(q1["ask"]) + w * (_f(q100["ask"]) - _f(q1["ask"]))
    sell = _f(q1["bid"]) + w * (_f(q100["bid"]) - _f(q1["bid"]))
    return (buy, sell) if buy > 0 and sell > 0 else None


def fills(rec, notional):
    """(buy_avg, sell_avg) for a market order of `notional` USD on this venue/market, or None."""
    if rec.get("_db"):      # record read from the shared database: stored book summary, no venue call (swanperp/db.py)
        from . import db as D
        return D.fills(rec, notional)
    if rec["venue"] == "variational":
        return variational_fill(rec["book_key"], notional)
    bids, asks = _levels(rec["venue"], rec["book_key"])
    b, s = walk(asks, notional), walk(bids, notional)
    return (b, s) if b and s else None


# ---- extended universe (CEX + more DEX), shared with compound_all ----
from . import ext as _ext  # noqa: E402
MARKETS_ALL = {**MARKETS, **_ext.MARKETS}
CEX = {"bybit", "binance", "okx", "bitget", "gate", "mexc", "kucoin", "htx"}
DEX = set(MARKETS_ALL) - CEX


def category(a, b):
    ca, cb = a in CEX, b in CEX
    return "CEX-CEX" if ca and cb else ("DEX-DEX" if not ca and not cb else "DEX-CEX")
