"""Order intent swan.order.v1: one schema for every venue kind. A strategy (or a target-position follower) writes an intent;
an adapter runs it. In swan-paper the adapters are paper and shadow only; a live executor reads the same intent.

  id, ts, wallet, strategy, source           who wants it and why
  venue, kind, symbol, key                   where (key = the venue's own market id)
  side (+1 buy / -1 sell), qty (base units), reduce_only
  order: type market|limit|post_only, px (limit), tif, max_slip_bp (market protection)
  ref: mid and book time the intent was sized on
  normalized: qty / px on the venue grid, and the reasons a venue would reject it (empty = sendable)
"""
from __future__ import annotations
import hashlib, json, time
from onchain.fill import round_qty, round_px, order_reject
from exec.venues import venue

LIVE = False
SCHEMA = "swan.order.v1"


def make(wallet, strategy, venue_name, symbol, side, qty, *, key=None, source="", order_type="market", px=None, reduce_only=False,
         max_slip_bp=15.0, ref_mid=None, ts=None) -> dict:
    ts = ts or time.time()
    body = dict(schema=SCHEMA, ts=round(ts, 3), wallet=wallet, strategy=strategy, source=source, venue=venue_name,
                kind=venue(venue_name)["kind"], symbol=symbol, key=key, side=int(side), qty=float(qty), reduce_only=bool(reduce_only),
                order=dict(type=order_type, px=px, tif="IOC" if order_type == "market" else "GTC", max_slip_bp=max_slip_bp),
                ref=dict(mid=ref_mid))
    body["id"] = hashlib.sha1(json.dumps(body, sort_keys=True, default=str).encode()).hexdigest()[:16]
    return body


def normalize(it: dict, spec: dict | None) -> dict:
    """Put qty / px on the venue grid and list rejections. A market order gets a protective limit at mid +- max_slip_bp,
    rounded against us (what an on-chain IOC needs anyway)."""
    out = dict(it); rej = []
    if not spec: rej.append("no_spec")
    q = round_qty(it["qty"], spec)
    px = it["order"].get("px")
    mid = (it.get("ref") or {}).get("mid")
    if it["order"]["type"] == "market" and mid:
        px = mid * (1 + it["side"] * it["order"]["max_slip_bp"] / 1e4)
    if px: px = round_px(px, spec, it["side"])
    if spec:
        r = order_reject(q, px or mid or 0.0, spec)
        if r and not (it.get("reduce_only") and r in ("below_min_quote",)): rej.append(r)   # a reduce-only close may be under min value
    if q != it["qty"]: rej_note = f"qty {it['qty']:.10g} -> {q:.10g} (lot)"
    else: rej_note = None
    out["normalized"] = dict(qty=q, px=px, reject=rej, note=rej_note)
    return out
