"""On-chain execution arithmetic (pure: no network, no files). PAPER only, nothing here places or signs an order.

The three venues settle on chain with fixed contract rules; a paper fill is only as precise as the rules it follows:
  tick     a price must sit on the venue's price grid (Lighter price_decimals, Extended minPriceChange,
           Hyperliquid 5 significant figures and at most 6 - szDecimals decimals, integers always allowed)
  lot      a size must sit on the size grid (Lighter size_decimals, Extended minOrderSizeChange, HL szDecimals)
  minimum  size >= min_base and value >= min_quote (Lighter min_base_amount / min_quote_amount, Extended minOrderSize, HL $10)
  margin   cross margin is liquidated when account value < sum(maintenance fraction x position value)
A synthetic price (reference x (1 + slippage)) is rounded AGAINST us onto the tick grid: buys up, sells down.
"""
from __future__ import annotations
import math

LIVE = False


def hl_tick(px: float, sz_decimals: int) -> float:
    """Hyperliquid perp price grid at price px: <= 5 significant figures, <= 6 - szDecimals decimals, integers always ok."""
    if not px or px <= 0: return 0.0
    t = 10.0 ** (math.floor(math.log10(px)) - 4)
    t = max(t, 10.0 ** -(6 - int(sz_decimals)))
    return min(t, 1.0)


def tick_of(sp: dict | None, px: float) -> float:
    """Tick size for a spec at price px (0 = unknown, no rounding)."""
    if not sp: return 0.0
    if sp.get("tick_rule") == "hl": return hl_tick(px, sp.get("sz_decimals", 0))
    return float(sp.get("tick") or 0.0)


def round_px(px: float, sp: dict | None, side: int) -> float:
    """Round a taker fill price onto the tick grid against the taker: side +1 (buy) rounds up, -1 (sell) rounds down."""
    t = tick_of(sp, px)
    if t <= 0 or px <= 0: return px
    n = px / t
    n = math.ceil(n - 1e-9) if side > 0 else math.floor(n + 1e-9)
    return round(n * t, 12)


def round_qty(qty: float, sp: dict | None) -> float:
    """Floor a size onto the lot grid (an on-chain order can never be larger than asked)."""
    step = float((sp or {}).get("step") or 0.0)
    if step <= 0: return qty
    return round(math.floor(max(qty, 0.0) / step + 1e-9) * step, 12)


def order_reject(qty: float, px: float, sp: dict | None) -> str | None:
    """Why the venue would reject this order, or None."""
    sp = sp or {}
    if qty <= 0: return "zero_size"
    if qty + 1e-12 < float(sp.get("min_base") or 0.0): return "below_min_base"
    if qty * px + 1e-9 < float(sp.get("min_quote") or 0.0): return "below_min_quote"
    return None


def walk_qty(levels, qty: float):
    """Take `qty` base from levels [(px, size)] best first. Returns (vwap, worst_px, levels_used) or None if too thin."""
    left, cost, used, worst = qty, 0.0, 0, None
    for px, sz in levels:
        if px <= 0 or sz <= 0: continue
        take = min(left, sz); cost += take * px; left -= take; used += 1; worst = px
        if left <= 1e-12: return cost / qty, worst, used
    return None


def book_metrics(bids, asks, notionals=(100.0, 1000.0, 10000.0), band_bp=10.0) -> dict | None:
    """Spread, taker slippage at several sizes (bps from mid, both sides averaged) and depth within +-band_bp of mid."""
    if not bids or not asks: return None
    bb, ba = bids[0][0], asks[0][0]
    if bb <= 0 or ba <= 0 or ba < bb: return None
    mid = (bb + ba) / 2
    out = dict(mid=mid, bid=bb, ask=ba, spread_bp=(ba - bb) / mid * 1e4, slip_bp={})
    for n in notionals:
        r = []
        for lv, s in ((asks, 1), (bids, -1)):
            q = walk_qty(lv, n / mid)
            r.append(None if q is None else s * (q[0] / mid - 1) * 1e4)
        out["slip_bp"][str(int(n))] = None if None in r else round(sum(r) / 2, 3)
    lo, hi = mid * (1 - band_bp / 1e4), mid * (1 + band_bp / 1e4)
    out["depth_bid_usd"] = sum(p * s for p, s in bids if p >= lo)
    out["depth_ask_usd"] = sum(p * s for p, s in asks if p <= hi)
    return out


def liq_price(entry: float, side: int, qty: float, margin: float, mmf: float) -> float | None:
    """Isolated-leg liquidation price: margin + side*qty*(P - entry) = mmf * qty * P."""
    if qty <= 0 or mmf is None: return None
    if side > 0:
        d = qty * (1 - mmf)
        return (entry * qty - margin) / d if d > 0 else None
    return (margin + entry * qty) / (qty * (1 + mmf))


def funding_usd(side: int, qty: float, px: float, hourly_rate: float) -> float:
    """One hourly settlement: longs pay a positive rate on position value (qty x mark/oracle), shorts receive it."""
    return -side * qty * px * hourly_rate
