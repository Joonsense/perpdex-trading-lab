"""Cross-venue funding spread ranking with fee + order-book-depth slippage costs."""
from __future__ import annotations
import time
from concurrent.futures import ThreadPoolExecutor
from itertools import combinations
from . import venues as V
from .fees import TAKER

HOURS_YEAR = 8760
DEFAULTS = dict(notional_usd=10_000, hold_hours=168, min_oi_usd=1_000_000, min_vol_usd=500_000,
                max_price_gap=0.01, candidates=30)


def collect(names=None, workers=7):
    names = list(names or V.MARKETS)
    from . import db as D   # SWANPERP_SOURCE=db (default): read the shared database (swanperp/db.py), live = fetch here
    if D.source() == "db":
        try:
            return D.collect(names)
        except Exception as e:  # noqa: BLE001
            D.note(f"db collect failed, live fallback this run: {str(e)[:160]}")
    def one(n):
        t = time.time()
        try:
            recs = V.MARKETS_ALL[n]()
            return recs, dict(venue=n, ok=True, markets=len(recs), ms=int((time.time() - t) * 1000))
        except Exception as e:  # noqa: BLE001
            return [], dict(venue=n, ok=False, markets=0, error=str(e)[:160], ms=int((time.time() - t) * 1000))
    with ThreadPoolExecutor(workers) as ex:
        res = list(ex.map(one, names))
    return [r for recs, _ in res for r in recs], [s for _, s in res]


def held_pairs(recs, held, have, hold_hours=168):
    """Held pairs (keys 'SYM|long_venue|short_venue') that gross_pairs left out, rebuilt in the held orientation. gross_pairs orients
    each pair by this hour's funding and drops it when the spread is <= 0 or a filter misses; the paper books then read the held
    pair as unmeasurable and closed it (compound_all 19 of 26 exits, tournament most of 384, 10-20 .. 11-01)."""
    by = {(r["venue"], r["symbol"]): r for r in recs}; out = []
    for k in held:
        if not k or k in have: continue
        sym, lv, sv = k.split("|"); lo, hi = by.get((lv, sym)), by.get((sv, sym))
        if not lo or not hi or not lo.get("mark") or not hi.get("mark") or lv not in TAKER or sv not in TAKER: continue
        gross = (hi["hourly"] - lo["hourly"]) * HOURS_YEAR * 100; fee = 2 * (TAKER[lv] + TAKER[sv]) * 100
        out.append(dict(symbol=sym, long=lo, short=hi, gross_apr=gross, fee_rt_pct=fee, pre=gross - fee * HOURS_YEAR / hold_hours))
    return out


def gross_pairs(recs, cfg=None):
    """All (long=lower funding, short=higher funding) pairs per symbol that pass OI/volume/price-gap filters,
    pre-ranked by spread minus taker fees only. Returns list of dicts (no slippage yet)."""
    c = {**DEFAULTS, **(cfg or {})}
    by = {}
    for r in recs:
        if (r["oi_usd"] >= c["min_oi_usd"] or (r["oi_usd"] < 0 and r["vol_usd"] >= 5 * c["min_oi_usd"])) and r["vol_usd"] >= c["min_vol_usd"] and r["mark"] > 0:
            by.setdefault(r["symbol"], []).append(r)
    out = []
    for sym, rs in by.items():
        for a, b in combinations(rs, 2):
            if a["venue"] == b["venue"]:
                continue
            lo, hi = (a, b) if a["hourly"] <= b["hourly"] else (b, a)
            if hi["hourly"] - lo["hourly"] <= 0:
                continue
            if abs(lo["mark"] / hi["mark"] - 1) > c["max_price_gap"]:
                continue  # likely a different asset behind the same ticker
            gross = (hi["hourly"] - lo["hourly"]) * HOURS_YEAR * 100
            fee_pct = 2 * (TAKER[lo["venue"]] + TAKER[hi["venue"]]) * 100
            out.append(dict(symbol=sym, long=lo, short=hi, gross_apr=gross, fee_rt_pct=fee_pct,
                            pre=gross - fee_pct * HOURS_YEAR / c["hold_hours"]))
    out.sort(key=lambda p: p["pre"], reverse=True)
    return out


def finalize(pair, slip_long_pct, slip_short_pct, cfg=None):
    """Turn a pair + measured round-trip slippage (% of notional, per leg) into an output row."""
    c = {**DEFAULTS, **(cfg or {})}
    lo, hi = pair["long"], pair["short"]
    cost = pair["fee_rt_pct"] + slip_long_pct + slip_short_pct  # % of notional, open+close both legs
    gross = pair["gross_apr"]
    net = gross - cost * HOURS_YEAR / c["hold_hours"]
    be = cost / (gross / HOURS_YEAR) if gross > 0 else None
    flags = []
    if lo["hourly"] < 0 < hi["hourly"]:
        flags.append("both legs receive funding")
    if lo["interval_h"] != hi["interval_h"]:  # accrual timing differs; hourly-equivalent rates used
        flags.append("different settlement intervals")
    if lo["hourly"] == 0 or hi["hourly"] == 0:
        flags.append("one leg at 0% (market may be closed)")
    if gross > 300:
        flags.append("extreme rate, often short-lived")
    return dict(symbol=pair["symbol"], long_venue=lo["venue"], short_venue=hi["venue"],
                long_interval_h=lo["interval_h"], short_interval_h=hi["interval_h"],
                long_apr=round(lo["hourly"] * HOURS_YEAR * 100, 2), short_apr=round(hi["hourly"] * HOURS_YEAR * 100, 2),
                gross_apr=round(gross, 2), fees_rt_pct=round(pair["fee_rt_pct"], 4),
                slippage_rt_pct=round(slip_long_pct + slip_short_pct, 4), cost_rt_pct=round(cost, 4),
                net_apr=round(net, 2), breakeven_h=round(be, 1) if be is not None else None,
                min_oi_usd=round(min(lo["oi_usd"], hi["oi_usd"])), category=V.category(lo["venue"], hi["venue"]), notional_usd=c["notional_usd"],
                hold_hours=c["hold_hours"], flags=flags)


def rt_slippage_pct(fill, mark):
    """Round-trip slippage for one leg: enter on one side, exit on the other => (buy_avg - sell_avg)/mid."""
    buy, sell = fill
    mid = (buy + sell) / 2 or mark
    return max(buy - sell, 0.0) / mid * 100


def rank(recs, cfg=None, fill_fn=None, one_per_symbol=True):
    """Full ranking. fill_fn(rec, notional) -> (buy, sell) | None (defaults to live order books)."""
    c = {**DEFAULTS, **(cfg or {})}
    fill_fn = fill_fn or V.fills
    pairs = gross_pairs(recs, c)
    if one_per_symbol:  # keep the best 2 fee-adjusted pairs per symbol as candidates
        seen, cand = {}, []
        for p in pairs:
            if seen.get(p["symbol"], 0) < 2:
                cand.append(p); seen[p["symbol"]] = seen.get(p["symbol"], 0) + 1
        pairs = cand
    pairs = pairs[: c["candidates"]]
    legs = {(r["venue"], r["symbol"]): r for p in pairs for r in (p["long"], p["short"])}
    def get(k):
        try:
            return k, fill_fn(legs[k], c["notional_usd"])
        except Exception:  # noqa: BLE001
            return k, None
    with ThreadPoolExecutor(8) as ex:
        fl = dict(ex.map(get, legs))
    rows = []
    for p in pairs:
        fa, fb = fl.get((p["long"]["venue"], p["symbol"])), fl.get((p["short"]["venue"], p["symbol"]))
        if not fa or not fb:
            continue  # book too thin for the reference size
        rows.append(finalize(p, rt_slippage_pct(fa, p["long"]["mark"]), rt_slippage_pct(fb, p["short"]["mark"]), c))
    rows.sort(key=lambda r: r["net_apr"], reverse=True)
    if one_per_symbol:
        best, out = set(), []
        for r in rows:
            if r["symbol"] not in best:
                best.add(r["symbol"]); out.append(r)
        rows = out
    return rows
