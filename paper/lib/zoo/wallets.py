"""Wallet (risk-tier portfolio) roll-up for the dashboard: reads config/wallets.json, state/zoo/{backtest,state}.json and the
engines' status files. Live wallet return = mean of member returns since each member started (zoo: leverage x unit return,
engines: the book's own return). Backtest wallet curve = equal-weight mix of the zoo members' OOS daily curves x leverage.
Membership changes (owner 2026-10-29, quant out of B and C): a wallet's `changes` list in config/wallets.json removes engine
members from `at` on without rewriting its past. Each change carries the wallet return and every member's return at that
moment (rebase); after it the wallet return chains on: (1 + wallet_ret_at) x (1 + mean of each kept member's return since
the change) - 1. A member that joins later (a zoo re-tier) counts from its own start. `engines` itself keeps the removed
names so a process still running the old code records the old membership until it restarts (no step either way)."""
from __future__ import annotations
import json, os

SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))


def _j(p):
    try: return json.load(open(p))
    except Exception: return None   # noqa: BLE001  a missing or half-written file must not break the page


def engine_books():
    out = {}
    m = _j(f"{SW}/state/micro_scalp/status.json")
    for b in (m or {}).get("books", []): out[f"micro_scalp:{b['book']}"] = dict(ret_pct=b["ret_pct"], dd=b["max_dd_pct"], trades=b["trades"], equity=b["equity"])
    h = _j(f"{SW}/state/hedge_volume/status.json")
    for n, b in ((h or {}).get("books") or {}).items(): out[f"hedge_volume:{n}"] = dict(ret_pct=b["ret_pct"], dd=b["max_dd_pct"], trades=b["rotations"], equity=b["equity"], volume=b["volume"])
    q = _j(f"{SW}/state/quant/status.json")
    for b in (q or {}).get("books", []): out[f"quant:{b['book']}"] = dict(ret_pct=b["ret_pct"], dd=b["max_dd_pct"], trades=b["trades"], equity=b["equity"])
    return out


def mix(curves, lev):
    """Equal-weight daily mix of member equity curves (daily rebalanced), times leverage. Returns (curve, max drawdown)."""
    curves = [c for c in curves if c]
    if not curves: return None, 0.0
    n = min(len(c) for c in curves); eq, out, pk, mdd = 1.0, [], 1.0, 0.0
    for i in range(n):
        r = sum(c[i] / (c[i - 1] if i else 1.0) - 1 for c in curves) / len(curves) * lev
        eq *= 1 + r; out.append(round(eq, 5)); pk = max(pk, eq); mdd = min(mdd, eq / pk - 1)
    return out, mdd


SUSPEND_MULT, SUSPEND_FLOOR = 2.0, 0.03


def suspend_line(bt_entry):
    """Live drawdown (fraction, negative) at which a zoo strategy is suspended."""
    return -max(SUSPEND_MULT * abs(bt_entry["lighter"]["oos"]["mdd"] or 0.0), SUSPEND_FLOOR)


def govern(gov: dict, bt: dict, live: dict, now: str):
    """Update governance in place (called by the zoo loop, never by the dashboard). Returns new events."""
    ev = []; gs = gov.setdefault("suspended", {})
    for k, x in live.items():
        if k in gs or k not in bt: continue
        if x.get("mdd", 0.0) <= suspend_line(bt[k]):
            gs[k] = dict(at=now, frozen_ret=x["eq"]["lighter"] - 1, mdd=x["mdd"], line=suspend_line(bt[k])); ev.append(f"suspend {k} (live mdd {x['mdd']:.2%})")
    return ev


def rollup(gov: dict | None = None):
    cfg = _j(f"{SW}/config/wallets.json") or {"wallets": []}
    bt = (_j(f"{SW}/state/zoo/backtest.json") or {}).get("strategies", {})
    live = (_j(f"{SW}/state/zoo/state.json") or {}).get("strategies", {})
    gov = gov if gov is not None else (_j(f"{SW}/state/zoo/governance.json") or {})
    sus = gov.get("suspended", {}); halted = gov.get("halted", {})
    eng = engine_books(); out = []
    for w in cfg["wallets"]:
        zk = [k for k, v in bt.items() if v["tier"] in w["zoo_tiers"]]
        lev = w["zoo_leverage"]; members = []
        for k in zk:
            x = live.get(k); r = sus[k]["frozen_ret"] if k in sus else (x or {}).get("eq", {}).get("lighter", 1.0) - 1
            members.append(dict(id=k, kind="zoo", name=bt[k]["name"], tier=bt[k]["tier"], suspended=k in sus,
                                live_ret_pct=round(lev * r * 100, 3), bt_oos_pct=round(lev * (bt[k]["lighter"]["oos"]["net"] or 0) * 100, 2),
                                holdout_pct=round(lev * (((bt[k].get("holdout") or {}).get("lighter") or {}).get("net") or 0) * 100, 2)))
        ch = w.get("changes") or []; removed = {e for c in ch for e in c.get("removed", [])}; rb = ch[-1] if ch else None
        for e in w["engines"]:
            if e in removed: continue
            b = eng.get(e)
            members.append(dict(id=e, kind="engine", name=e, tier=w["id"], live_ret_pct=(b or {}).get("ret_pct"), dd=(b or {}).get("dd")))
        vals = [m["live_ret_pct"] for m in members if m["live_ret_pct"] is not None]
        hv = [m["holdout_pct"] for m in members if m["kind"] == "zoo"]
        bt_curve, mdd = mix([bt[k].get("oos_curve") for k in zk], lev)
        is_curve, is_mdd = mix([bt[k].get("is_curve") for k in zk], lev)
        live_ret = round(sum(vals) / len(vals), 3) if vals else None
        if rb and vals:
            base = rb.get("members_ret_pct") or {}
            g = [(1 + m["live_ret_pct"] / 100) / (1 + base.get(m["id"], 0.0) / 100) - 1 for m in members if m["live_ret_pct"] is not None]
            live_ret = round(((1 + rb["wallet_ret_pct"] / 100) * (1 + sum(g) / len(g)) - 1) * 100, 3)
        if w["id"] in halted: live_ret = halted[w["id"]]["frozen_ret_pct"]
        out.append(dict(id=w["id"], label=w["label"], rules=w["rules"], leverage=lev, n_members=len(members), max_dd_pct=w.get("max_dd_pct"),
                        halted=halted.get(w["id"]), live_ret_pct=live_ret,
                        bt_holdout_pct=round(sum(hv) / len(hv), 2) if hv else None,
                        bt_oos_ret_pct=round((bt_curve[-1] - 1) * 100, 2) if bt_curve else None, bt_oos_mdd_pct=round(mdd * 100, 2),
                        bt_is_ret_pct=round((is_curve[-1] - 1) * 100, 2) if is_curve else None, bt_is_mdd_pct=round(is_mdd * 100, 2),
                        bt_curve=bt_curve, members=members, removed=sorted(removed), changed_at=rb["at"] if rb else None))
    return out


def guard_wallets(gov: dict, wallets: list, curve_rows: list, now: str):
    """Halt a wallet whose live drawdown passes its max_dd_pct. curve_rows: [(time, wallet, ret_pct)] history incl. now."""
    ev = []; h = gov.setdefault("halted", {})
    for w in wallets:
        if w["id"] in h or not w.get("max_dd_pct"): continue
        eq = [1 + r / 100 for t, i, r in curve_rows if i == w["id"]]
        if not eq: continue
        pk, dd = 1.0, 0.0
        for v in eq: pk = max(pk, v); dd = min(dd, v / pk - 1)
        if dd * 100 <= -w["max_dd_pct"]:
            h[w["id"]] = dict(at=now, frozen_ret_pct=w["live_ret_pct"], dd_pct=round(dd * 100, 3)); ev.append(f"halt wallet {w['id']} (live dd {dd:.2%})")
    return ev
