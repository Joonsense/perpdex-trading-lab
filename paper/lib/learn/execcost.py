"""Measured execution cost at the signal (owner 2026-10-21): when a live signal of the verdict strategy enters the decision
ledger, read the Lighter and Hyperliquid books right then and walk them at fixed sizes. OBSERVATION ONLY: no order, no
plan, and the pre-registered verdict (lib/learn/verdict.py) never reads it; it answers whether the ledger's assumed cost
(estimated_cost_bps, the same number the verdict sample pays) holds in the minutes a liquidation fade fires, when books thin.

Per venue and size (USD notional): mid, buy and sell VWAP walking the book (no limit), round trip in bp of mid = spread +
impact both ways + taker fee both ways, the entry side alone, the HL reference price vs that venue's mid (basis), and the
share filled when the book is shorter than the size. Rows: state/learn/exec_cost.jsonl (append only).
summary(): per venue and size, median and worst measured round trip vs the median assumed, and the verdict sample's mean
re-priced with the measured cost on the rows that have both (a sensitivity line, not a verdict)."""
from __future__ import annotations
import json, os, statistics, time

LIVE = False
SW = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../.."))
VENUES = ("lighter", "hyperliquid")
SIZES = (100.0, 1000.0)
OUT = f"{SW}/state/learn/exec_cost.jsonl"


def walk(levels: list, usd: float) -> tuple:
    """(base filled, VWAP, filled share of usd) walking (price, size_base) levels best first."""
    got = cost = 0.0
    for px, sz in levels:
        take = min(sz, (usd - cost) / px)
        if take <= 0: break
        got += take; cost += take * px
        if cost >= usd - 1e-9: break
    return got, (cost / got if got > 0 else None), (cost / usd if usd else 0.0)


def measure(row: dict, coin: str, levels_fn, specs: dict, sizes=SIZES, venues=VENUES) -> dict:
    out = dict(at=row.get("at"), symbol=coin, side=row.get("side"), strategies=row.get("strategies"), ref_px=row.get("px"),
               assumed_rt_bp=round((row.get("cost") or 0) * 2 * 1e4, 2), measured_at=round(time.time(), 3), venues={})
    for v in venues:
        sp = (specs.get(v) or {}).get(coin) or {}
        t0 = time.time()
        try: bids, asks = levels_fn(v, sp.get("key", coin))
        except Exception as e:  # noqa: BLE001
            out["venues"][v] = dict(error=f"{type(e).__name__}: {e}"[:200]); continue
        if not bids or not asks: out["venues"][v] = dict(error="empty book"); continue
        mid = (bids[0][0] + asks[0][0]) / 2; fee = float(sp.get("taker") or 0.0)
        r = dict(mid=mid, book_ms=round((time.time() - t0) * 1000), spread_bp=round((asks[0][0] - bids[0][0]) / mid * 1e4, 2),
                 basis_bp=None if not row.get("px") else round((mid / row["px"] - 1) * 1e4, 2), taker=fee, sizes={})
        for usd in sizes:
            _, bv, bf = walk(asks, usd); _, sv, sf = walk(bids, usd)
            if bv is None or sv is None: r["sizes"][str(int(usd))] = dict(filled=round(min(bf, sf), 4)); continue
            buy_bp = (bv / mid - 1) * 1e4 + fee * 1e4; sell_bp = (1 - sv / mid) * 1e4 + fee * 1e4
            r["sizes"][str(int(usd))] = dict(rt_bp=round(buy_bp + sell_bp, 2), entry_bp=round(buy_bp if (row.get("side") or 1) > 0 else sell_bp, 2),
                                             filled=round(min(bf, sf), 4))
        out["venues"][v] = r
    return out


def record(row: dict, coin: str, out: str = OUT, levels_fn=None, specs: dict | None = None) -> dict | None:
    """Measure and append; never raises (it runs beside the live judge)."""
    try:
        if levels_fn is None:
            from swanperp import venues as V
            levels_fn = V._levels
        if specs is None:
            specs = ((json.load(open(f"{SW}/state/onchain/specs.json")) or {}).get("venues")) or {}
        m = measure(row, coin, levels_fn, specs)
        with open(out, "a") as f: f.write(json.dumps(m, default=str) + "\n")
        return m
    except Exception:  # noqa: BLE001
        return None


def load(p: str = OUT) -> list:
    if not os.path.exists(p): return []
    rows = []
    for ln in open(p):
        try: rows.append(json.loads(ln))
        except ValueError: pass
    return rows


def summary(rows: list, ledger_rows: dict | None = None, strategy: str | None = None) -> dict:
    rows = [r for r in rows if not strategy or strategy in (r.get("strategies") or [])]
    res = dict(n=len(rows), assumed_rt_bp=statistics.median([r["assumed_rt_bp"] for r in rows]) if rows else None, venues={})
    for v in VENUES:
        for s in SIZES:
            xs = [r["venues"][v]["sizes"][str(int(s))]["rt_bp"] for r in rows
                  if "rt_bp" in (((r.get("venues") or {}).get(v) or {}).get("sizes") or {}).get(str(int(s)), {})]
            if xs: res["venues"][f"{v}@{int(s)}"] = dict(n=len(xs), median_rt_bp=round(statistics.median(xs), 2), worst_rt_bp=round(max(xs), 2))
    if ledger_rows:   # re-price the settled ledger rows that have a measurement: ret - measured rt + assumed rt (Lighter, $100)
        by = {(r.get("at"), r.get("symbol"), r.get("side")): r for r in rows}
        adj = []
        for lr in ledger_rows.values():
            m = by.get((lr.get("at"), lr.get("symbol"), lr.get("side")))
            o = lr.get("rule_out"); x = ((((m or {}).get("venues") or {}).get("lighter") or {}).get("sizes") or {}).get("100") or {}
            if not m or not o or not lr.get("done") or "rt_bp" not in x: continue
            adj.append((o["ret_bp"], o["ret_bp"] - x["rt_bp"] + m["assumed_rt_bp"]))
        if adj: res["repriced"] = dict(n=len(adj), mean_bp=round(sum(a for a, _ in adj) / len(adj), 2), mean_bp_lighter=round(sum(b for _, b in adj) / len(adj), 2))
    return res
