"""Position overlay: every position SWAN knows about (shadow wallets, engine books, real accounts read by public address)
diagnosed against the market and the other bots, with a suggested action. Suggestions only: nothing here closes anything.

  per position   mark, unrealized PnL, funding cost or income per day at the current rate, distance to liquidation
                 (when the margin is known), the zoo A/B strategies that hold the same or the opposite side on that coin
                 now, the HL smart-money consensus on that coin, the market buckets now
  hedge pairs    (same coin, opposite sides, two venues) the price gap between the venues now vs at entry: this is the risk
                 that cost wallet A/B about $1 on LIT on 2026-10-21
  actions        증거금   liquidation within 10%
                 베이시스  hedge gap moved >= 25bp against us and more than the funding the pair earned so far
                 펀딩     paying more than 0.005%/h
                 역방향   strong smart money (>= 5 wallets, >= 70% one side) or >= 2 A/B strategies on the other side
                 유지     none of the above
"""
from __future__ import annotations
import json, os

LIVE = False


def _j(p, d=None):
    try: return json.load(open(p))
    except Exception: return d   # noqa: BLE001


def collect(sw) -> list:
    pos = []
    st = _j(f"{sw}/state/exec/shadow_status.json", {}) or {}
    for w, x in (st.get("wallets") or {}).items():
        for o in (x.get("book") or {}).get("open", []):
            pos.append(dict(owner=f"그림자 {w}", venue=o["venue"], coin=o["symbol"], qty=o["qty"], entry=o["avg"], mark=o.get("mid"), upnl=o.get("unreal")))
    h = _j(f"{sw}/state/hedge_volume/state.json", {}) or {}
    for n, b in (h.get("books") or {}).items():
        p = b.get("pos")
        if not p: continue
        for v, s in (("extended", p["dir"]), ("lighter", -p["dir"])):
            pos.append(dict(owner=f"hedge_volume {n}", venue=v, coin=p["coin"], qty=s * p["qty"], entry=p["px"][v], mark=None, margin=b["legs"].get(v), funding=p.get("funding")))
    for eng in ("micro_scalp", "quant"):
        s = _j(f"{sw}/state/{eng}/state.json", {}) or {}
        for n, b in (s.get("books") or {}).items():
            for p in b.get("positions") or []:
                pos.append(dict(owner=f"{eng} {n}", venue=b["venue"], coin=p["coin"], qty=p["side"] * p["qty"], entry=p["entry_px"], mark=None,
                                stop=p.get("stop_ref"), tp=p.get("tp_ref")))
    for k, a in ((_j(f"{sw}/state/exec/accounts.json", {}) or {}).get("accounts") or {}).items():
        for p in (a or {}).get("positions") or []:
            pos.append(dict(owner=f"실계좌 {k}", venue=a.get("venue", k.split(":")[-1]), coin=p["symbol"], qty=p["qty"], entry=p["entry"], mark=None,
                            upnl=p.get("upnl"), liq=p.get("liq")))
    return pos


def diagnose(sw) -> list:
    from onchain.fill import liq_price
    pos = collect(sw)
    specs = (_j(f"{sw}/state/onchain/specs.json", {}) or {}).get("venues", {})
    depth = {(r["venue"], r["coin"]): r for r in (_j(f"{sw}/state/onchain/depth.json", {}) or {}).get("rows", [])}
    zoo = (_j(f"{sw}/state/zoo/state.json", {}) or {}).get("strategies", {}); bt = (_j(f"{sw}/state/zoo/backtest.json", {}) or {}).get("strategies", {})
    cons = (_j(f"{sw}/state/exec/smart.json", {}) or {}).get("consensus", {}); now = (_j(f"{sw}/state/learn/now.json", {}) or {}).get("coins", {})
    mids = {k: r["mid"] for k, r in depth.items()}
    for w in ((_j(f"{sw}/state/exec/shadow_status.json", {}) or {}).get("wallets") or {}).values():   # shadow reads the live book every 5 min
        for o in (w.get("book") or {}).get("open", []):
            if o.get("mid"): mids.setdefault((o["venue"], o["symbol"]), o["mid"])
    fund = {}
    p = f"{sw}/state/exec/funding.jsonl"
    if os.path.exists(p):
        for line in open(p):
            try: r = json.loads(line); fund[(r["venue"], r["symbol"])] = r["rate"]
            except ValueError: pass
    out = []
    for x in pos:
        v, c, q = x["venue"], x["coin"], x["qty"]; side = 1 if q > 0 else -1
        mark = x.get("mark") or mids.get((v, c)) or x["entry"]
        upnl = x.get("upnl") if x.get("upnl") is not None else q * (mark - x["entry"])
        rate = fund.get((v, c)); f_day = None if rate is None else -side * abs(q) * mark * rate * 24
        sp = (specs.get(v) or {}).get(c) or {}
        liq = x.get("liq")
        if liq is None and x.get("margin") is not None and sp.get("mmf"): liq = liq_price(x["entry"], side, abs(q), x["margin"], sp["mmf"])
        dist = abs(liq / mark - 1) * 100 if liq and mark else None
        same = [k for k, s in zoo.items() if (bt.get(k) or {}).get("tier") in ("A", "B") and ((s.get("pos") or {}).get(c) or 0) * side > 0]
        opp = [k for k, s in zoo.items() if (bt.get(k) or {}).get("tier") in ("A", "B") and ((s.get("pos") or {}).get(c) or 0) * side < 0]
        sm = cons.get(c) or {}; smn = sm.get("n", 0); smb = ((sm.get("n_long", 0) - sm.get("n_short", 0)) / smn) if smn else 0
        out.append(dict(x, side=side, mark=mark, upnl=round(upnl, 4), notional=round(abs(q) * mark, 2), funding_rate=rate,
                        funding_day=None if f_day is None else round(f_day, 4), liq=None if liq is None else round(liq, 6), liq_dist=None if dist is None else round(dist, 2),
                        agree=same, oppose=opp, smart=dict(n=smn, bias=round(smb, 2)), buckets=now.get(c, {}), actions=[]))
    # hedge pairs: same owner, same coin, opposite sides on two venues
    groups = {}
    for i, x in enumerate(out): groups.setdefault((x["owner"], x["coin"]), []).append(i)
    for (owner, c), ids in groups.items():
        if len(ids) != 2 or out[ids[0]]["side"] == out[ids[1]]["side"]: continue
        a, b = (out[i] for i in ids); L, S = (a, b) if a["side"] > 0 else (b, a)
        entry_gap = (L["entry"] / S["entry"] - 1) * 1e4; now_gap = (L["mark"] / S["mark"] - 1) * 1e4
        moved = now_gap - entry_gap; earned = sum(x.get("funding") or 0 for x in (a, b)) if owner.startswith("hedge") else None
        for x in (a, b):
            x["pair"] = dict(entry_gap_bp=round(entry_gap, 2), now_gap_bp=round(now_gap, 2), moved_bp=round(moved, 2),
                             pair_upnl=round(a["upnl"] + b["upnl"], 4), funding_day=round((a["funding_day"] or 0) + (b["funding_day"] or 0), 4))
            if moved <= -25 and -(a["upnl"] + b["upnl"]) > max(earned or 0, 0):
                x["actions"].append("베이시스: 거래소 간 가격차가 진입 때보다 불리하게 벌어져 펀딩 수익을 넘음 → 다음 교체 때 깊은 코인으로")
    for x in out:
        if x["liq_dist"] is not None and x["liq_dist"] < 10: x["actions"].append("증거금: 청산까지 10% 미만 → 증거금 보강 또는 축소")
        if x["funding_rate"] is not None and -x["side"] * x["funding_rate"] < -5e-5: x["actions"].append("펀딩: 시간당 0.005% 넘게 내는 중")
        if "pair" not in x:
            if x["smart"]["n"] >= 5 and x["smart"]["bias"] * x["side"] <= -0.7: x["actions"].append(f"역방향: 스마트머니 {x['smart']['n']}개 지갑이 반대")
            if len(x["oppose"]) >= 2: x["actions"].append(f"역방향: A·B 전략 {len(x['oppose'])}개가 반대 방향")
        if not x["actions"]: x["actions"].append("유지")
    return out
