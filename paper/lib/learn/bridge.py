"""Plan -> approval request export (owner 2026-10-21). PAPER ONLY: this writes request files, it never sends, signs or places
anything, and nothing in this repo reads them back to trade. A future executor outside this repo (SWAN) may read them; it
must ask owner and place the order itself.

state/bridge/perp_requests.jsonl  one row per plan event, append only:
  kind      request (a plan was made: what would be asked for approval) | update (its state changed) | withdraw (it closed
            or was invalidated before entry: the request is void)
  request   id (= position_plan_id), schema 1, mode "approval_required", live false, venue for the price (hyperliquid, the
            base price) and for costs (the plan's venue), symbol, side, entry zone, stop, take profit(s), profit lock, time
            stop, size (coins), notional and risk in USD, risk % of the paper balance, expiry of the entry, evidence (strategies,
            exit rule source, gates all passed, holdout status of the rule), a one-line summary in Korean
state/bridge/index.json  plan id -> last state written (so each event is written once)
"""
from __future__ import annotations
import json, os

LIVE = False
SCHEMA = 1
VOID = ("invalidated", "conflict", "rejected")


def _req(p: dict, sig: dict | None, holdout: dict | None) -> dict:
    side = "롱" if p["side"] == "long" else "숏"
    tp = [p.get(f"take_profit_{i}") for i in (1, 2, 3) if p.get(f"take_profit_{i}") is not None]
    ref = p.get("entry_ref") or 0
    return dict(id=p["position_plan_id"], schema=SCHEMA, mode="approval_required", live=False, price_venue="hyperliquid", cost_venue=p.get("venue"),
                symbol=p["symbol"], side=p["side"], entry_zone=p["entry_zone"], stop=p["initial_stop"], take_profit=tp, lock_profit=p.get("lock_profit"),
                time_stop_bars_15m=(p.get("time_stop") or {}).get("bars"), size=p["position_size"], notional_usd=round(p["position_size"] * ref, 2),
                risk_usd=p["risk_amount"], risk_pct=p.get("risk_pct"), tilt=p.get("tilt"), expires_at=p.get("expires_at"),
                evidence=dict(strategies=(sig or {}).get("strategy_id"), exit_rule=(p.get("exit_rule") or {}).get("source") or "기본 1·2·3R (미검증)",
                              holdout=holdout, gates=(sig or {}).get("gates"), reason_codes=(sig or {}).get("reason_codes")),
                summary=f"{p['symbol']} {side} · 진입 {p['entry_zone']['min']}~{p['entry_zone']['max']} · 손절 {p['initial_stop']} · 익절 {tp or '없음'} · 위험 ${p['risk_amount']} ({p.get('risk_pct')}%)" + (f" · {p['tilt']}" if p.get("tilt") else ""))


def export(plans: dict, sigs: dict, holdout: dict, out_dir: str, now) -> list:
    os.makedirs(out_dir, exist_ok=True)
    ip = f"{out_dir}/index.json"
    try: idx = json.load(open(ip))
    except Exception: idx = {}   # noqa: BLE001
    rows = []
    for pid, p in plans.items():
        last = idx.get(pid)
        if last == p["state"]: continue
        st = (p.get("exit_rule") or {}).get("strategy")
        if last is None:
            kind = "withdraw" if p["state"] in VOID else "request"
            row = dict(at=str(now), kind=kind, state=p["state"], request=_req(p, sigs.get(p["signal_id"]), (holdout or {}).get(st)))
        else:
            kind = "withdraw" if p["state"] in VOID or (p["state"] == "fully_exited" and not p.get("filled")) else "update"
            row = dict(at=str(now), kind=kind, id=pid, state=p["state"], frm=last, realized_r=p.get("realized_r"), last_log=(p.get("log") or [{}])[-1])
        rows.append(row); idx[pid] = p["state"]
    if rows:
        with open(f"{out_dir}/perp_requests.jsonl", "a") as fh:
            for r in rows: fh.write(json.dumps(r, ensure_ascii=False, default=str) + "\n")
        t = ip + ".tmp"; json.dump(idx, open(t, "w")); os.replace(t, ip)
    return rows
