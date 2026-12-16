"""Contract specs and live book quality for the three on-chain perp venues, from their public read-only APIs.

  Lighter      GET orderBookDetails     price/size decimals, min_base/min_quote, maker/taker fee, initial / maintenance /
                                        closeout margin fractions (1/10000), liquidation_fee (%)
  Hyperliquid  POST info meta           szDecimals, maxLeverage, marginTables (maintenance = 1 / (2 x max leverage), HL docs)
  Extended     GET info/markets         minPriceChange, minOrderSizeChange, minOrderSize, maxLeverage, riskFactorConfig
Values the APIs do not publish are filled from documentation and listed under `assumed` with the reason, so the dashboard
can show which numbers are measured and which are estimates. No keys, no accounts, no order endpoints.
Output: state/onchain/specs.json (all coins), depth.json (latest book metrics for the watched coins), depth.csv (history).
"""
from __future__ import annotations
import json, os, time
from datetime import datetime, timezone
import requests
from swanperp import venues as V
from swanperp.fees import TAKER
from onchain.fill import book_metrics

LIVE = False
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
OUT = os.path.join(ROOT, "state", "onchain")
HL = "https://api.hyperliquid.xyz/info"
EXT = "https://api.starknet.extended.exchange/api/v1"
S = requests.Session(); S.headers["User-Agent"] = "swan-paper-onchain/0.1"
WATCH = ["BTC", "ETH", "SOL", "XRP", "DOGE", "SUI"]
VENUES = ("lighter", "hyperliquid", "extended")
# documented, not published by the API (each one is shown as an estimate)
HL_MAKER = 0.00015          # hyperliquid.gitbook.io fees: base tier perps maker 0.015%, taker 0.045%
EXT_MAKER = 0.0             # docs.extended.exchange fees: maker 0%, taker 0.025%
EXT_MMF_OF_IMF = 0.5        # Extended maintenance margin = half the initial margin (docs, estimate)
EXT_LIQ_FEE = 0.01          # Extended liquidation fee 1% of position value (estimate)
SPEC_TTL_S = 6 * 3600
DEPTH_TTL_S = 10 * 60


def _now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def lighter_specs() -> dict:
    d = S.get(f"{V.LIGHTER}/orderBookDetails", timeout=20).json()["order_book_details"]
    out = {}
    for o in d:
        if o.get("status") != "active" or o.get("market_type", "perp") != "perp": continue
        imf = float(o["default_initial_margin_fraction"]) / 1e4; mn = float(o["min_initial_margin_fraction"]) / 1e4
        out[o["symbol"]] = dict(
            key=o["market_id"], tick=10.0 ** -int(o["price_decimals"]), step=10.0 ** -int(o["size_decimals"]),
            min_base=float(o["min_base_amount"]), min_quote=float(o["min_quote_amount"]),
            taker=float(o["taker_fee"]) / 100, maker=float(o["maker_fee"]) / 100,
            imf=imf, max_lev=round(1 / mn, 2) if mn else None, default_lev=round(1 / imf, 2) if imf else None,
            mmf=float(o["maintenance_margin_fraction"]) / 1e4, closeout=float(o["closeout_margin_fraction"]) / 1e4,
            liq_fee=float(o["liquidation_fee"]) / 100, funding_h=1, mark=float(o.get("mark_price") or 0) or None,
            index=float(o.get("index_price") or 0) or None, oi_base=float(o.get("open_interest") or 0),
            vol24_usd=float(o.get("daily_quote_token_volume") or 0), assumed=[])
    return out


def hyperliquid_specs() -> dict:
    meta, ctx = S.post(HL, json={"type": "metaAndAssetCtxs"}, timeout=20).json()
    tables = {i: t for i, t in meta.get("marginTables", [])}
    out = {}
    for u, c in zip(meta["universe"], ctx):
        if u.get("isDelisted"): continue
        tiers = (tables.get(u.get("marginTableId")) or {}).get("marginTiers") or [dict(lowerBound="0", maxLeverage=u["maxLeverage"])]
        ml = float(tiers[0]["maxLeverage"]); mark = float(c.get("markPx") or 0) or None
        out[u["name"]] = dict(
            key=u["name"], tick_rule="hl", sz_decimals=int(u["szDecimals"]), step=10.0 ** -int(u["szDecimals"]),
            min_base=0.0, min_quote=10.0, taker=TAKER["hyperliquid"], maker=HL_MAKER, imf=1 / ml, max_lev=ml,
            mmf=1 / (2 * ml), liq_fee=1 / (2 * ml), funding_h=1, mark=mark, index=float(c.get("oraclePx") or 0) or None,
            oi_base=float(c.get("openInterest") or 0), vol24_usd=float(c.get("dayNtlVlm") or 0),
            tiers=[dict(from_usd=float(t["lowerBound"]), max_lev=float(t["maxLeverage"])) for t in tiers],
            assumed=["fees: base tier from docs (account tier not public)", "liq_fee: the maintenance margin is lost on liquidation (estimate)"])
    return out


def extended_specs() -> dict:
    d = S.get(f"{EXT}/info/markets", timeout=20).json()["data"]
    out = {}
    for m in d:
        if not m.get("active") or m.get("status") != "ACTIVE" or m.get("type", "PERPETUAL") != "PERPETUAL": continue
        tc = m["tradingConfig"]; st = m.get("marketStats") or {}
        rf = [x for x in tc.get("riskFactorConfig", []) if x.get("isAvailableForUsers", True)]
        imf = float(rf[0]["riskFactor"]) if rf else 1 / float(tc["maxLeverage"])
        out[m["assetName"]] = dict(
            key=m["name"], tick=float(tc["minPriceChange"]), step=float(tc["minOrderSizeChange"]),
            min_base=float(tc["minOrderSize"]), min_quote=0.0, taker=TAKER["extended"], maker=EXT_MAKER,
            imf=imf, max_lev=float(tc["maxLeverage"]), mmf=imf * EXT_MMF_OF_IMF, liq_fee=EXT_LIQ_FEE, funding_h=1,
            mark=float(st.get("markPrice") or 0) or None, index=float(st.get("indexPrice") or 0) or None,
            oi_usd=float(st.get("openInterest") or 0), vol24_usd=float(st.get("dailyVolume") or 0),
            tiers=[dict(to_usd=float(x["upperBound"]), imf=float(x["riskFactor"])) for x in rf[:6]],
            assumed=["fees: base tier from docs", "mmf = half the initial margin (docs, estimate)", "liq_fee 1% (estimate)"])
    return out


def binance_specs() -> dict:
    """Binance USDM perps (CEX): GET fapi/v1/exchangeInfo filters. Leverage brackets and maintenance need an API key, so
    max_lev / mmf are documented values for the first bracket (estimate)."""
    d = S.get("https://fapi.binance.com/fapi/v1/exchangeInfo", timeout=20).json()
    out = {}
    for x in d["symbols"]:
        if x.get("contractType") != "PERPETUAL" or x.get("quoteAsset") != "USDT" or x.get("status") != "TRADING": continue
        f = {g["filterType"]: g for g in x["filters"]}
        out[x["baseAsset"]] = dict(key=x["symbol"], tick=float(f["PRICE_FILTER"]["tickSize"]), step=float(f["LOT_SIZE"]["stepSize"]),
                                   min_base=float(f["LOT_SIZE"]["minQty"]), min_quote=float((f.get("MIN_NOTIONAL") or {}).get("notional", 5)),
                                   taker=TAKER["binance"], maker=0.0002, imf=1 / 20, max_lev=None, mmf=0.004, liq_fee=0.0125 if x["baseAsset"] != "BTC" else 0.0125,
                                   funding_h=8, assumed=["fees: VIP0 docs", "mmf 0.4%·liq_fee 1.25%: first bracket from docs (brackets need a key)", "max_lev unknown without a key"])
    return out


def okx_specs() -> dict:
    """OKX USDT swaps (CEX): GET public/instruments. Size is in contracts of ctVal base each: step and min are converted
    to base units here so every venue speaks base quantity."""
    d = S.get("https://www.okx.com/api/v5/public/instruments", params={"instType": "SWAP"}, timeout=20).json()["data"]
    out = {}
    for x in d:
        if x.get("settleCcy") != "USDT" or x.get("state") != "live": continue
        ct = float(x["ctVal"]); base = x["ctValCcy"]
        out[base] = dict(key=x["instId"], tick=float(x["tickSz"]), step=float(x["lotSz"]) * ct, min_base=float(x["minSz"]) * ct, min_quote=0.0,
                         contract=ct, taker=TAKER["okx"], maker=0.0002, imf=1 / float(x["lever"]), max_lev=float(x["lever"]), mmf=None, liq_fee=None,
                         funding_h=8, assumed=["fees: Regular Lv1 docs", "mmf/liq_fee tiered, not public per account"])
    return out


def bybit_specs() -> dict:
    """Bybit USDT linear perps (CEX): GET v5/market/instruments-info."""
    d = S.get("https://api.bybit.com/v5/market/instruments-info", params={"category": "linear", "limit": 1000}, timeout=20).json()["result"]["list"]
    out = {}
    for x in d:
        if x.get("contractType") != "LinearPerpetual" or x.get("quoteCoin") != "USDT" or x.get("status") != "Trading": continue
        lf, pf, lv = x["lotSizeFilter"], x["priceFilter"], x["leverageFilter"]
        out[x["baseCoin"]] = dict(key=x["symbol"], tick=float(pf["tickSize"]), step=float(lf["qtyStep"]), min_base=float(lf["minOrderQty"]),
                                  min_quote=float(lf.get("minNotionalValue") or 5), taker=TAKER["bybit"], maker=0.0002, max_lev=float(lv["maxLeverage"]),
                                  imf=1 / float(lv["maxLeverage"]), mmf=0.005, liq_fee=None, funding_h=int(x.get("fundingInterval", 480)) / 60,
                                  assumed=["fees: VIP0 docs", "mmf 0.5% first risk tier (docs, estimate)"])
    return out


FETCH = dict(lighter=lighter_specs, hyperliquid=hyperliquid_specs, extended=extended_specs,
             binance=binance_specs, okx=okx_specs, bybit=bybit_specs)


def _read(name):
    p = os.path.join(OUT, name)
    try:
        with open(p) as f: return json.load(f)
    except (OSError, ValueError):
        return None


def _write(name, obj):
    os.makedirs(OUT, exist_ok=True)
    p = os.path.join(OUT, name); tmp = p + ".tmp"
    with open(tmp, "w") as f: json.dump(obj, f, separators=(",", ":"))
    os.replace(tmp, p)


def _age(obj):
    try: return time.time() - datetime.fromisoformat(obj["at"].replace("Z", "+00:00")).timestamp()
    except Exception: return 1e18   # noqa: BLE001


def refresh_specs(force=False) -> dict:
    cur = _read("specs.json")
    if cur and not force and _age(cur) < SPEC_TTL_S: return cur
    out = dict(at=_now(), venues={}, errors={})
    for v, fn in FETCH.items():
        try: out["venues"][v] = fn()
        except Exception as e:  # noqa: BLE001  one venue down keeps the last known specs of that venue
            out["errors"][v] = f"{type(e).__name__}: {e}"
            if cur and v in cur.get("venues", {}): out["venues"][v] = cur["venues"][v]
    _write("specs.json", out)
    return out


def held_coins() -> list:
    """Coins the hedge books hold right now (their books are measured too, for margin distance on the dashboard)."""
    try:
        with open(os.path.join(ROOT, "state", "hedge_volume", "state.json")) as f:
            return sorted({b["pos"]["coin"] for b in json.load(f).get("books", {}).values() if b.get("pos")})
    except (OSError, ValueError, KeyError):
        return []


def refresh_depth(specs: dict | None = None, coins=None, force=False) -> dict:
    cur = _read("depth.json")
    if cur and not force and _age(cur) < DEPTH_TTL_S: return cur
    specs = specs or refresh_specs()
    coins = coins or WATCH + [c for c in held_coins() if c not in WATCH]
    out = dict(at=_now(), rows=[])
    for v in VENUES:
        for c in coins:
            sp = specs["venues"].get(v, {}).get(c)
            if not sp: continue
            try:
                bids, asks = V._levels(v, sp["key"])
                m = book_metrics(bids, asks)
            except Exception as e:  # noqa: BLE001
                m = None; out.setdefault("errors", {})[f"{v}:{c}"] = f"{type(e).__name__}: {e}"
            if m: out["rows"].append(dict(venue=v, coin=c, **{k: (round(x, 6) if isinstance(x, float) else x) for k, x in m.items()}))
            time.sleep(0.12)
    # cross-venue basis vs Hyperliquid mid (bps), the gap a Lighter or Extended fill pays relative to the HL signal price
    hl = {r["coin"]: r["mid"] for r in out["rows"] if r["venue"] == "hyperliquid"}
    for r in out["rows"]:
        r["basis_bp"] = round((r["mid"] / hl[r["coin"]] - 1) * 1e4, 3) if r["coin"] in hl and hl[r["coin"]] else None
    _write("depth.json", out)
    p = os.path.join(OUT, "depth.csv"); new = not os.path.exists(p)
    with open(p, "a") as f:
        if new: f.write("at,venue,coin,spread_bp,slip100_bp,slip1k_bp,slip10k_bp,depth10_usd,basis_bp\n")
        for r in out["rows"]:
            s = r["slip_bp"]
            f.write(f"{out['at']},{r['venue']},{r['coin']},{r['spread_bp']:.4f},{s.get('100')},{s.get('1000')},{s.get('10000')},"
                    f"{r['depth_bid_usd'] + r['depth_ask_usd']:.0f},{r['basis_bp']}\n")
    return out


def engine_spec(venue: str, coin: str, specs: dict | None = None) -> dict | None:
    """The subset the PAPER fill simulators use (tick rule, lot, minimums, fees, margin), or None if unknown."""
    specs = specs or _read("specs.json") or {}
    sp = (specs.get("venues") or {}).get(venue, {}).get(coin)
    if not sp: return None
    keep = ("tick", "tick_rule", "sz_decimals", "step", "min_base", "min_quote", "taker", "maker", "imf", "mmf", "liq_fee", "max_lev")
    return {k: sp[k] for k in keep if k in sp}
