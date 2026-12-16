"""Venue fetchers. Each returns list of normalized records:
symbol, venue, fundingRateHourly (fraction, + = longs pay), fundingIntervalHours, markPrice, openInterestUsd, volume24hUsd."""
from __future__ import annotations
import requests

UA = {"User-Agent": "perp-funding-comparator/1.0"}
T = 25

def _f(x, d=0.0):
    try: return float(x)
    except (TypeError, ValueError): return d

def _rec(venue, sym, hourly, interval, px, oi_base=None, oi_usd=None, vol=0.0):
    sym = sym.upper().replace("1000", "K") if sym.upper().startswith("1000") else sym.upper()
    oi = oi_usd if oi_usd is not None else _f(oi_base) * _f(px)
    return dict(symbol=sym, venue=venue, fundingRateHourly=hourly, fundingIntervalHours=interval,
                markPrice=_f(px), openInterestUsd=round(oi, 2), volume24hUsd=round(_f(vol), 2))

def hyperliquid():
    meta, ctx = requests.post("https://api.hyperliquid.xyz/info", json={"type": "metaAndAssetCtxs"}, headers=UA, timeout=T).json()
    out = []
    for u, c in zip(meta["universe"], ctx):
        if u.get("isDelisted"): continue
        out.append(_rec("hyperliquid", u["name"], _f(c.get("funding")), 1, c.get("markPx"), c.get("openInterest"), vol=c.get("dayNtlVlm")))
    return out

def lighter():
    base = "https://mainnet.zklighter.elliot.ai/api/v1"
    ob = requests.get(f"{base}/orderBookDetails", headers=UA, timeout=T).json()["order_book_details"]
    fr = requests.get(f"{base}/funding-rates", headers=UA, timeout=T).json()["funding_rates"]
    rate = {x["market_id"]: _f(x["rate"]) for x in fr if x["exchange"] == "lighter"}  # 8h-equivalent
    out = []
    for o in ob:
        if o.get("status") != "active" or o.get("market_type", "perp") != "perp" or o["market_id"] not in rate: continue
        px = o.get("mark_price") or o.get("last_trade_price")
        # Lighter OI is reported per side (base units); we use it as-is
        out.append(_rec("lighter", o["symbol"], rate[o["market_id"]] / 8, 1, px, o.get("open_interest"), vol=o.get("daily_quote_token_volume")))
    return out

def aster():
    b = "https://fapi.asterdex.com/fapi/v1"
    pi = requests.get(f"{b}/premiumIndex", headers=UA, timeout=T).json()
    fi = {x["symbol"]: x.get("fundingIntervalHours", 8) for x in requests.get(f"{b}/fundingInfo", headers=UA, timeout=T).json()}
    tk = {x["symbol"]: _f(x.get("quoteVolume")) for x in requests.get(f"{b}/ticker/24hr", headers=UA, timeout=T).json()}
    out = []
    for p in pi:
        s = p["symbol"]
        if not s.endswith("USDT"): continue
        iv = fi.get(s, 8) or 8
        # no bulk OI endpoint: use 24h quote volume / 3 as OI proxy (flagged)
        r = _rec("aster", s[:-4], _f(p.get("lastFundingRate")) / iv, iv, p.get("markPrice"), oi_usd=tk.get(s, 0) / 3, vol=tk.get(s, 0))
        r["oiIsProxy"] = True
        out.append(r)
    return out

def dydx():
    m = requests.get("https://indexer.dydx.trade/v4/perpetualMarkets", headers=UA, timeout=T).json()["markets"]
    return [_rec("dydx", k.split("-")[0], _f(v.get("nextFundingRate")), 1, v.get("oraclePrice"), v.get("openInterest"), vol=v.get("volume24H"))
            for k, v in m.items() if v.get("status") == "ACTIVE"]

def paradex():
    mk = requests.get("https://api.prod.paradex.trade/v1/markets", headers=UA, timeout=T).json()["results"]
    per = {m["symbol"]: _f(m.get("funding_period_hours"), 8) or 8 for m in mk if m.get("asset_kind") == "PERP"}
    sm = requests.get("https://api.prod.paradex.trade/v1/markets/summary", params={"market": "ALL"}, headers=UA, timeout=T).json()["results"]
    out = []
    for s in sm:
        if s["symbol"] not in per or s.get("funding_rate") in ("", None): continue
        iv = per[s["symbol"]]
        out.append(_rec("paradex", s["symbol"].split("-")[0], _f(s["funding_rate"]) / iv, iv, s.get("mark_price"), s.get("open_interest"), vol=s.get("volume_24h")))
    return out

def pacifica():
    d = requests.get("https://api.pacifica.fi/api/v1/info/prices", headers=UA, timeout=T).json()["data"]
    return [_rec("pacifica", x["symbol"], _f(x.get("funding")), 1, x.get("mark"), x.get("open_interest"), vol=x.get("volume_24h")) for x in d]

def orderly():
    rows = requests.get("https://api-evm.orderly.org/v1/public/futures", headers=UA, timeout=T).json()["data"]["rows"]
    return [_rec("orderly", r["symbol"].split("_")[1], _f(r.get("est_funding_rate")) / 8, 8, r.get("mark_price"), r.get("open_interest"), vol=r.get("24h_amount"))
            for r in rows if r.get("status", "ACTIVE") == "ACTIVE" and not r.get("is_pretge")]

VENUES = dict(hyperliquid=hyperliquid, lighter=lighter, aster=aster, dydx=dydx, paradex=paradex, pacifica=pacifica, orderly=orderly)
