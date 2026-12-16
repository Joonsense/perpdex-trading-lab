"""Extra venues (CEX + more DEXs). Public, read-only endpoints only. No keys, no accounts.
Funding normalized to `hourly` = rate-per-interval / interval_h. oi_usd = -1 means venue has no bulk OI endpoint (volume filter used)."""
from __future__ import annotations
from concurrent.futures import ThreadPoolExecutor
from .venues import _f, _get, _post, _rec

def _iv_ms(ms, d=8):
    h = _f(ms) / 3_600_000
    return h if h in (1, 2, 4, 8) else d

# ---- Binance-API clones (Binance USD-M, Aster) ----
def _binlike(venue, base):
    pi = _get(f"{base}/fapi/v1/premiumIndex"); fi = {x["symbol"]: x.get("fundingIntervalHours", 8) for x in _get(f"{base}/fapi/v1/fundingInfo")}
    vol = {x["symbol"]: _f(x.get("quoteVolume")) for x in _get(f"{base}/fapi/v1/ticker/24hr")}
    out = []
    for x in pi:
        s = x["symbol"]
        if not s.endswith("USDT") or s not in vol:
            continue
        iv = _f(fi.get(s, 8)) or 8
        out.append(_rec(venue, s[:-4], _f(x.get("lastFundingRate")) / iv, iv, x.get("markPrice"), -1, vol[s], s))
    return out
def binance(): return _binlike("binance", "https://fapi.binance.com")
def aster(): return _binlike("aster", "https://fapi.asterdex.com")

OKX = "https://www.okx.com/api/v5"
def okx():
    fr = {x["instId"]: x for x in _get(f"{OKX}/public/funding-rate", params={"instId": "ANY"})["data"]}
    oi = {x["instId"]: _f(x.get("oiUsd")) for x in _get(f"{OKX}/public/open-interest", params={"instType": "SWAP"})["data"]}
    ct = {x["instId"]: _f(x.get("ctVal"), 1) for x in _get(f"{OKX}/public/instruments", params={"instType": "SWAP"})["data"]}
    out = []
    for t in _get(f"{OKX}/market/tickers", params={"instType": "SWAP"})["data"]:
        i = t["instId"]
        if not i.endswith("-USDT-SWAP") or i not in fr:
            continue
        f = fr[i]; iv = _iv_ms(_f(f.get("nextFundingTime")) - _f(f.get("fundingTime"))) if f.get("nextFundingTime") else _iv_ms(_f(f.get("fundingTime")) - _f(f.get("prevFundingTime")))
        px = _f(t.get("last"))
        out.append(_rec("okx", i.split("-")[0], _f(f.get("fundingRate")) / iv, iv, px, oi.get(i, -1), _f(t.get("volCcy24h")) * px, (i, ct.get(i, 1))))
    return out

BG = "https://api.bitget.com/api/v2/mix/market"
def bitget():
    fr = {x["symbol"]: _f(x.get("fundingRateInterval"), 8) or 8 for x in _get(f"{BG}/current-fund-rate", params={"productType": "USDT-FUTURES"})["data"]}
    out = []
    for x in _get(f"{BG}/tickers", params={"productType": "USDT-FUTURES"})["data"]:
        s = x["symbol"]
        if not s.endswith("USDT") or x.get("deliveryTime"):
            continue
        iv = fr.get(s, 8); px = _f(x.get("markPrice"))
        out.append(_rec("bitget", s[:-4], _f(x.get("fundingRate")) / iv, iv, px, _f(x.get("holdingAmount")) * px, x.get("usdtVolume"), s))
    return out

GATE = "https://api.gateio.ws/api/v4/futures/usdt"
def gate():
    c = {x["name"]: x for x in _get(f"{GATE}/contracts") if not x.get("in_delisting")}
    out = []
    for t in _get(f"{GATE}/tickers"):
        n = t["contract"]
        if n not in c or not n.endswith("_USDT"):
            continue
        k = c[n]; iv = _f(k.get("funding_interval"), 28800) / 3600 or 8; px = _f(t.get("mark_price")); q = _f(t.get("quanto_multiplier") or k.get("quanto_multiplier"), 1)
        out.append(_rec("gate", n[:-5], _f(t.get("funding_rate")) / iv, iv, px, _f(t.get("total_size")) * q * px, t.get("volume_24h_quote"), (n, q)))
    return out

MEXC = "https://contract.mexc.com/api/v1/contract"
def mexc():
    det = {x["symbol"]: x for x in _get(f"{MEXC}/detail")["data"]}
    out = []
    for t in _get(f"{MEXC}/ticker")["data"]:
        s = t["symbol"]
        if not s.endswith("_USDT") or s not in det:
            continue
        cs = _f(det[s].get("contractSize"), 1); px = _f(t.get("fairPrice") or t.get("lastPrice")); iv = 8  # ticker has no cycle; MEXC default 8h (some 4h/1h, flagged as estimate)
        out.append(_rec("mexc", s[:-5], _f(t.get("fundingRate")) / iv, iv, px, _f(t.get("holdVol")) * cs * px, t.get("amount24"), (s, cs)))
    return out

KC = "https://api-futures.kucoin.com/api/v1"
def kucoin():
    out = []
    for x in _get(f"{KC}/contracts/active")["data"]:
        if x.get("quoteCurrency") != "USDT" or x.get("expireDate") or x.get("status", "Open") != "Open":
            continue
        iv = _iv_ms(x.get("currentFundingRateGranularity") or x.get("fundingRateGranularity")); px = _f(x.get("markPrice")); m = _f(x.get("multiplier"), 1)
        b = x["baseCurrency"]; b = "BTC" if b == "XBT" else b
        out.append(_rec("kucoin", b, _f(x.get("fundingFeeRate")) / iv, iv, px, _f(x.get("openInterest")) * m * px, x.get("turnoverOf24h"), (x["symbol"], m)))
    return out

HTX = "https://api.hbdm.com"
def htx():
    fr = {x["contract_code"]: x for x in _get(f"{HTX}/linear-swap-api/v1/swap_batch_funding_rate")["data"]}
    ci = {x["contract_code"]: _f(x.get("contract_size"), 1) for x in _get(f"{HTX}/linear-swap-api/v1/swap_contract_info", params={"business_type": "swap"})["data"]}
    out = []
    for t in _get(f"{HTX}/linear-swap-ex/market/detail/batch_merged", params={"business_type": "swap"})["ticks"]:
        c = t["contract_code"]
        if not c.endswith("-USDT") or c not in fr:
            continue
        iv = 8  # batch endpoint has no interval; HTX default 8h (estimate)
        out.append(_rec("htx", c[:-5], _f(fr[c].get("funding_rate")) / iv, iv, t.get("close"), -1, t.get("trade_turnover"), (c, ci.get(c, 1))))
    return out

PDX = "https://api.prod.paradex.trade/v1"
def paradex():
    out = []
    for x in _get(f"{PDX}/markets/summary", params={"market": "ALL"})["results"]:
        s = x["symbol"]
        if not s.endswith("-USD-PERP") or x.get("funding_rate") in ("", None):
            continue
        px = _f(x.get("mark_price"))  # funding_rate is quoted per 8h, accrues continuously
        out.append(_rec("paradex", s.split("-")[0], _f(x.get("funding_rate")) / 8, 8, px, _f(x.get("open_interest")) * px, x.get("volume_24h"), s))
    return out

GRVT = "https://market-data.grvt.io/full/v1"
def grvt():
    ins = [x for x in _post(f"{GRVT}/instruments", {"kind": ["PERPETUAL"], "is_active": True, "limit": 1000})["result"] if x.get("quote") == "USDT"]
    def one(x):
        try:
            return x, _post(f"{GRVT}/ticker", {"instrument": x["instrument"]})["result"]
        except Exception:  # noqa: BLE001
            return x, None
    with ThreadPoolExecutor(12) as ex:
        res = list(ex.map(one, ins))
    out = []
    for x, t in res:
        if not t:
            continue
        iv = _f(x.get("funding_interval_hours"), 8) or 8; px = _f(t.get("mark_price"))  # funding_rate in percent per interval
        vol = _f(t.get("buy_volume_24h_q")) + _f(t.get("sell_volume_24h_q"))
        out.append(_rec("grvt", x["base"], _f(t.get("funding_rate")) / 100 / iv, iv, px, _f(t.get("open_interest")) * px, vol, x["instrument"]))
    return out

APEX = "https://omni.apex.exchange/api/v3"
def apex():
    syms = [p["symbolDisplayName"] for p in _get(f"{APEX}/symbols")["data"]["contractConfig"]["perpetualContract"] if p.get("enableTrade")]
    def one(s):
        try:
            d = _get(f"{APEX}/ticker", params={"symbol": s})["data"]; return d[0] if d else None
        except Exception:  # noqa: BLE001
            return None
    with ThreadPoolExecutor(12) as ex:
        res = [r for r in ex.map(one, syms) if r]
    out = []
    for t in res:
        s = t["symbol"]; px = _f(t.get("markPrice"))
        if not s.endswith("USDT"):
            continue
        out.append(_rec("apex", s[:-4], _f(t.get("fundingRate")), 1, px, _f(t.get("openInterest")) * px, t.get("turnover24h"), s))  # ApeX settles hourly
    return out

# GRVT and Aster are on hold (owner 2026-10-20 "GRVT·Aster 즉시 제외"): GRVT terms forbid scraping and redistribution,
# Aster needs written consent. The fetchers stay; nothing calls them while they are out of MARKETS.
HOLD = {"grvt", "aster"}
MARKETS = dict(binance=binance, okx=okx, bitget=bitget, gate=gate, mexc=mexc, kucoin=kucoin, htx=htx,
               paradex=paradex, apex=apex)

def _pq(rows, mult=1.0):
    return [(_f(r[0]), _f(r[1]) * mult) for r in rows]

def levels(venue, key):
    if venue in ("binance", "aster"):
        base = "https://fapi.binance.com" if venue == "binance" else "https://fapi.asterdex.com"
        d = _get(f"{base}/fapi/v1/depth", params={"symbol": key, "limit": 100}); return _pq(d["bids"]), _pq(d["asks"])
    if venue == "okx":
        i, ct = key; d = _get(f"{OKX}/market/books", params={"instId": i, "sz": 200})["data"][0]; return _pq(d["bids"], ct), _pq(d["asks"], ct)
    if venue == "bitget":
        d = _get(f"{BG}/merge-depth", params={"symbol": key, "productType": "USDT-FUTURES", "limit": "max"})["data"]; return _pq(d["bids"]), _pq(d["asks"])
    if venue == "gate":
        n, q = key; d = _get(f"{GATE}/order_book", params={"contract": n, "limit": 50})
        return [(_f(x["p"]), _f(x["s"]) * q) for x in d["bids"]], [(_f(x["p"]), _f(x["s"]) * q) for x in d["asks"]]
    if venue == "mexc":
        s, cs = key; d = _get(f"{MEXC}/depth/{s}")["data"]; return _pq(d["bids"], cs), _pq(d["asks"], cs)
    if venue == "kucoin":
        s, m = key; d = _get(f"{KC}/level2/depth100", params={"symbol": s})["data"]; return _pq(d["bids"], m), _pq(d["asks"], m)
    if venue == "htx":
        c, cs = key; d = _get(f"{HTX}/linear-swap-ex/market/depth", params={"contract_code": c, "type": "step0"})["tick"]; return _pq(d["bids"], cs), _pq(d["asks"], cs)
    if venue == "paradex":
        d = _get(f"{PDX}/orderbook/{key}", params={"depth": 100}); return _pq(d["bids"]), _pq(d["asks"])
    if venue == "grvt":
        d = _post(f"{GRVT}/book", {"instrument": key, "depth": 100})["result"]
        return [(_f(x["price"]), _f(x["size"])) for x in d["bids"]], [(_f(x["price"]), _f(x["size"])) for x in d["asks"]]
    if venue == "apex":
        d = _get(f"{APEX}/depth", params={"symbol": key, "limit": 100})["data"]; return _pq(d["b"]), _pq(d["a"])
    raise ValueError(venue)
