"""Adapters that run a normalized swan.order.v1 intent. PAPER ONLY: none of them sends an order anywhere.

ShadowAdapter  reads the venue's live public order book at that moment and fills the intent the way the venue would:
               IOC against the visible levels, only at prices inside the protective limit (partial fill if the book is
               thinner), taker fee from the venue spec. The result is exactly what a live market order would have got,
               minus queue/latency effects, which are logged (book read time) so they can be compared later.
PaperAdapter   the same arithmetic against a price the caller gives (backtests, no network).
A live executor is NOT here (see lib/exec/venues.py `live`): it would read the same intent and must produce the same
fill record shape, so live and shadow can be compared line by line.
"""
from __future__ import annotations
import time
from swanperp import venues as V

LIVE = False


def _fill_record(it, status, qty=0.0, vwap=None, mid=None, fee=0.0, levels=0, note=None, book_ms=None):
    n = it["normalized"]
    slip = None if vwap is None or not mid else round(it["side"] * (vwap / mid - 1) * 1e4, 4)
    return dict(intent=it["id"], ts=round(time.time(), 3), mode=it.get("mode", "shadow"), wallet=it["wallet"], strategy=it["strategy"],
                venue=it["venue"], kind=it["kind"], symbol=it["symbol"], side=it["side"], qty_req=n["qty"], qty=qty, vwap=vwap, mid=mid,
                limit=n["px"], slip_bp=slip, fee_usd=round(fee, 8), levels=levels, status=status, note=note, book_ms=book_ms,
                reduce_only=it.get("reduce_only", False), source=it.get("source", ""))


def ioc_fill(levels, qty, side, limit):
    """Take up to qty from best-first levels at prices no worse than limit. Returns (filled qty, vwap, levels used)."""
    left, cost, used = qty, 0.0, 0
    for px, sz in levels:
        if px <= 0 or sz <= 0: continue
        if limit is not None and ((side > 0 and px > limit + 1e-12) or (side < 0 and px < limit - 1e-12)): break
        take = min(left, sz); cost += take * px; left -= take; used += 1
        if left <= 1e-12: break
    got = qty - max(left, 0.0)
    return got, (cost / got if got > 0 else None), used


class ShadowAdapter:
    def __init__(self, specs: dict):
        self.specs = specs     # state/onchain/specs.json "venues"

    def run(self, it: dict) -> dict:
        n = it["normalized"]
        if n["reject"]: return _fill_record(it, "rejected", note=",".join(n["reject"]))
        sp = (self.specs.get(it["venue"]) or {}).get(it["symbol"]) or {}
        t0 = time.time()
        try: bids, asks = V._levels(it["venue"], it.get("key") or sp.get("key"))
        except Exception as e:  # noqa: BLE001
            return _fill_record(it, "no_book", note=f"{type(e).__name__}: {e}")
        ms = round((time.time() - t0) * 1000)
        if not bids or not asks: return _fill_record(it, "no_book", book_ms=ms)
        mid = (bids[0][0] + asks[0][0]) / 2
        limit = n["px"]
        q, vwap, used = ioc_fill(asks if it["side"] > 0 else bids, n["qty"], it["side"], limit)
        if q <= 0: return _fill_record(it, "unfilled", mid=mid, note="book outside the protective limit", book_ms=ms)
        fee = q * vwap * float(sp.get("taker") or 0.0)
        return _fill_record(it, "filled" if q >= n["qty"] - 1e-12 else "partial", q, vwap, mid, fee, used, book_ms=ms)


class PaperAdapter:
    def __init__(self, specs: dict, slip_bp: float = 1.0):
        self.specs, self.slip_bp = specs, slip_bp

    def run(self, it: dict, px: float) -> dict:
        n = it["normalized"]
        if n["reject"]: return _fill_record(it, "rejected", note=",".join(n["reject"]))
        sp = (self.specs.get(it["venue"]) or {}).get(it["symbol"]) or {}
        vwap = px * (1 + it["side"] * self.slip_bp / 1e4)
        return _fill_record(it, "filled", n["qty"], vwap, px, n["qty"] * vwap * float(sp.get("taker") or 0.0), 1)
