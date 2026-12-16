"""Deploy readiness per wallet member, from files only. Replaces "wait 30 trades / 29 days" with checks that can pass now:

  backtest   zoo tier A or B (C never goes in)            holdout   October holdout >= -2%
  min_order  the member's per-coin slice at this wallet's capital clears the venue minimum on every coin
  cost       backtest edge per trade >= 2 x round-trip cost at that size (taker fee + measured book slippage, both sides)
  shadow     the shadow follower filled this member's orders on the live book with no venue rejection (waits for a signal)
  route      a live executor exists for the venue (lib/exec/venues.py); keys and the switch to live stay with owner
Status: shadow_now (in shadow, trading as if live) / live_candidate (shadow proven + route exists: the owner's approval and keys
remain) / hold (a check failed).
"""
from __future__ import annotations
from exec.venues import VENUES

LIVE = False
HOLDOUT_MIN = -0.02


def _slip_at(depth_rows, venue, coin, usd):
    r = next((x for x in depth_rows if x["venue"] == venue and x["coin"] == coin), None)
    if not r: return None
    pts = [(float(k), v) for k, v in (r.get("slip_bp") or {}).items() if v is not None]
    if not pts: return None
    pts.sort()
    for n, v in pts:
        if usd <= n: return v
    return pts[-1][1]


def zoo_member(k, bt, wallet_cfg, acc, n_members, specs, depth_rows, fills):
    v = acc.get("venue", "lighter"); cap = acc.get("capital_usd", 0); lev = wallet_cfg.get("zoo_leverage", 1.0)
    coins = ["ETH", "BTC"] if "pair" in k else ["BTC", "ETH", "SOL", "XRP", "DOGE", "SUI"]
    per_coin = cap / max(n_members, 1) * lev / (1 if "pair" in k else len(coins))
    L = bt["lighter"]; oos = L["oos"]
    chk = {}
    chk["backtest"] = (bt["tier"] in ("A", "B"), f"등급 {bt['tier']}")
    h = ((bt.get("holdout") or {}).get("lighter") or {}).get("net")
    chk["holdout"] = (h is None or h >= HOLDOUT_MIN, "없음" if h is None else f"{h * 100:+.1f}%")
    mins = []
    for c in coins:
        sp = (specs.get(v) or {}).get(c) or {}
        mins.append(max(float(sp.get("min_quote") or 0), float(sp.get("min_base") or 0) * float(sp.get("mark") or 0)))
    need = max(mins) if mins else 0
    chk["min_order"] = (per_coin >= need, f"코인당 ${per_coin:,.0f} / 최소 ${need:,.0f}")
    edge = (oos.get("net") or 0) / oos["trades"] * 1e4 if oos.get("trades") else None
    fee = float(((specs.get(v) or {}).get("BTC") or {}).get("taker") or 0) * 1e4
    sl = [x for x in (_slip_at(depth_rows, v, c, per_coin) for c in coins) if x is not None]
    cost = 2 * (fee + (sum(sl) / len(sl) if sl else 1.0))
    chk["cost"] = (edge is not None and edge >= 2 * cost, f"거래당 {edge:+.1f}bp / 왕복 비용 {cost:.1f}bp" if edge is not None else "거래 없음")
    mine = [f for f in fills if f.get("wallet") == acc.get("id") and k in (f.get("members") or {})]
    ok = [f for f in mine if f["status"] in ("filled", "partial")]; bad = [f for f in mine if f["status"] == "rejected"]
    chk["shadow"] = (None if not mine else (len(ok) > 0 and not bad), "신호 대기" if not mine else f"체결 {len(ok)} · 거절 {len(bad)}")
    r = VENUES.get(v, {}).get("live", "none")
    chk["route"] = (None if r == "none" else True, {"swan": "SWAN (운영자 키 등록 필요)", "none": "경로 없음"}.get(r, r))
    return chk


def engine_member(e, eng_status, acc, fills):
    eng, book = e.split(":", 1); chk = {}
    b = next((x for x in (eng_status.get(eng) or {}).get("books", []) if x.get("book") == book), None) if eng != "hedge_volume" else \
        ((eng_status.get(eng) or {}).get("books") or {}).get(book)
    chk["backtest"] = (b is not None, "실시간 모의 장부" if b else "장부 없음")
    chk["holdout"] = (None, "해당 없음")
    un = (b or {}).get("unfilled") or (b or {}).get("skipped") or {}
    chk["min_order"] = ("min_notional" not in un and "min_order" not in un, f"최소주문 미달 {un.get('min_notional', un.get('min_order', 0))}회")
    dd = (b or {}).get("max_dd_pct")
    chk["cost"] = (None, f"낙폭 {dd:.2f}%" if dd is not None else "-")
    mine = [f for f in fills if f.get("wallet") == acc.get("id") and e in (f.get("members") or {})]
    ok = [f for f in mine if f["status"] in ("filled", "partial")]; bad = [f for f in mine if f["status"] == "rejected"]
    chk["shadow"] = (None if not mine else (len(ok) > 0 and not bad), "신호 대기" if not mine else f"체결 {len(ok)} · 거절 {len(bad)}")
    v = "lighter" if "lighter" in book or eng == "quant" else "hyperliquid" if "hyperliquid" in book else "extended"
    r = VENUES.get(v, {}).get("live", "none")
    chk["route"] = (None if r == "none" else True, ("Extended 경로 없음 · " if eng == "hedge_volume" else "") + {"swan": "SWAN (운영자 키 등록 필요)", "none": "경로 없음"}.get(r, r))
    return chk


def status(chk):
    hard = [k for k in ("backtest", "holdout", "min_order", "cost") if chk[k][0] is False]
    if hard: return "hold", hard
    if chk["shadow"][0] is True and chk["route"][0] is True: return "live_candidate", []
    if chk["shadow"][0] is False: return "hold", ["shadow"]
    return "shadow_now", []
