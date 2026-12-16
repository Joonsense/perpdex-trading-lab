"""One fills ledger for every wallet, venue and mode (shadow now, live later): state/exec/fills.jsonl.
Positions and PnL are always rebuilt from fills (no second source of truth)."""
from __future__ import annotations
import json, os

LIVE = False


def append(path, rows):
    if not rows: return
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "a") as f:
        for r in rows: f.write(json.dumps(r, separators=(",", ":"), default=str) + "\n")


def read(path):
    out = []
    if os.path.exists(path):
        for line in open(path):
            try: out.append(json.loads(line))
            except ValueError: pass
    return out


def _fills(fills, mode=None):
    """Filled / partial fills of the mode, each once: a row repeated with the same fill id (intent, or intent_id for
    order programs) counts once (2026-11-01 audit F13: the same fill fed twice counted qty 2)."""
    seen = set()
    for f in fills:
        if f.get("status") not in ("filled", "partial") or not f.get("qty"): continue
        if mode and f.get("mode") != mode: continue
        u = f.get("intent") or f.get("intent_id")
        if u is not None:
            if u in seen: continue
            seen.add(u)
        yield f


def positions(fills, mode=None) -> dict:
    """{(wallet, venue, symbol): dict(qty, avg, realized, fees, volume, n)} from filled / partial fills (average cost)."""
    pos = {}
    for f in _fills(fills, mode):
        k = (f["wallet"], f["venue"], f["symbol"])
        p = pos.setdefault(k, dict(qty=0.0, avg=0.0, realized=0.0, fees=0.0, volume=0.0, n=0))
        q = f["side"] * f["qty"]; px = f["vwap"]
        p["fees"] += f.get("fee_usd", 0.0); p["volume"] += f["qty"] * px; p["n"] += 1
        if p["qty"] == 0 or (p["qty"] > 0) == (q > 0):              # open or add
            tot = p["qty"] + q
            p["avg"] = (p["avg"] * abs(p["qty"]) + px * abs(q)) / abs(tot) if tot else 0.0
            p["qty"] = tot
        else:                                                       # reduce, close or flip
            close = min(abs(q), abs(p["qty"]))
            p["realized"] += close * (px - p["avg"]) * (1 if p["qty"] > 0 else -1)
            rest = abs(q) - close
            p["qty"] += q
            if abs(p["qty"]) < 1e-12: p["qty"] = 0.0; p["avg"] = 0.0
            elif rest > 0: p["avg"] = px                             # flipped: the remainder opens at this price
    return pos


def wallet_view(pos: dict, mids: dict) -> dict:
    """{wallet: dict(realized, unreal, fees, net, volume, gross, open)} with mids {(venue, symbol): px}."""
    out = {}
    for (w, v, s), p in pos.items():
        o = out.setdefault(w, dict(realized=0.0, unreal=0.0, fees=0.0, volume=0.0, gross=0.0, open=[]))
        m = mids.get((v, s))
        u = p["qty"] * (m - p["avg"]) if (m and p["qty"]) else 0.0
        o["realized"] += p["realized"]; o["unreal"] += u; o["fees"] += p["fees"]; o["volume"] += p["volume"]
        if p["qty"]:
            o["gross"] += abs(p["qty"]) * (m or p["avg"])
            o["open"].append(dict(venue=v, symbol=s, qty=round(p["qty"], 10), avg=p["avg"], mid=m, unreal=round(u, 6)))
    for o in out.values(): o["net"] = o["realized"] + o["unreal"] - o["fees"]
    return out


def round_trips(fills, mode=None) -> list:
    """Closed trades per (wallet, venue, symbol): from flat to flat (a flip closes one and opens the next).
    pnl = realized price PnL - fees of the fills in that trade (funding is tracked per wallet, not per trade)."""
    out, cur = [], {}
    for f in _fills(fills, mode):
        k = (f["wallet"], f["venue"], f["symbol"])
        t = cur.setdefault(k, dict(qty=0.0, avg=0.0, pnl=0.0, fees=0.0, opened=f["ts"], side=f["side"], notional=0.0))
        q = f["side"] * f["qty"]; px = f["vwap"]; t["fees"] += f.get("fee_usd", 0.0)
        if t["qty"] == 0 or (t["qty"] > 0) == (q > 0):
            tot = t["qty"] + q; t["avg"] = (t["avg"] * abs(t["qty"]) + px * abs(q)) / abs(tot); t["qty"] = tot
            t["notional"] = max(t["notional"], abs(tot) * px)
            if t["qty"] and abs(t["qty"]) == abs(q): t["side"] = 1 if q > 0 else -1; t["opened"] = f["ts"]
            continue
        close = min(abs(q), abs(t["qty"])); t["pnl"] += close * (px - t["avg"]) * (1 if t["qty"] > 0 else -1)
        rest = abs(q) - close; t["qty"] += q
        if abs(t["qty"]) < 1e-12 or rest > 0:
            out.append(dict(wallet=k[0], venue=k[1], symbol=k[2], side=t["side"], opened=t["opened"], closed=f["ts"],
                            notional=t["notional"], pnl=t["pnl"] - t["fees"], win=int(t["pnl"] - t["fees"] > 0)))
            cur.pop(k)
            if rest > 0:
                cur[k] = dict(qty=(1 if q > 0 else -1) * rest, avg=px, pnl=0.0, fees=0.0, opened=f["ts"], side=1 if q > 0 else -1, notional=rest * px)
    return out
