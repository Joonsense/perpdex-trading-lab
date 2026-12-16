"""Strategy dossier (owner 2026-10-21): for EVERY strategy, why it is where it is - why it is still alive, why it won, why it
failed - and a history of every change. OBSERVATION / PAPER: a record, nothing reads it to trade.

Per zoo strategy (judge scores) and per lab family (state/lab/state.json):
  now        status, final score, the reasons the scoring gave
  evidence   every check that decided it, with value / threshold / pass: scoring reasons, exit rule verdict (exits.json),
             entry filter verdict (entry_filters.json), holdout re-check (holdout_x.json), edge decay (decay), lab checks
  why_alive  the checks it passes (for candidate / selected / adopted pieces) - "why it is still here"
  why_out    the checks it fails - "why it is out"
  wins       where the out-of-sample money came from, from the 1-year journal (strategy's own exit): per bucket of each
             market dimension (volatility, 7-day trend, 24 h move, funding, OI, session, side, coin, cascade) the trades,
             win rate, mean and share of the total profit; the 3 best and 3 worst buckets; average hold of wins vs losses
  forward    holdout / ledger results so far
History: state/learn/dossier_history.jsonl gets one row whenever a strategy's status, adopted exit rule, entry filter,
holdout verdict or decay verdict changes (what changed, from -> to, and the reasons at that moment). Never rewritten.
"""
from __future__ import annotations
import json, os
import numpy as np, pandas as pd

LIVE = False
DIMS = (("f_vol", "변동성"), ("f_trend7", "7일 추세"), ("f_day1", "24시간 등락"), ("f_fund", "펀딩"), ("f_oi4", "4시간 OI"),
        ("f_session", "세션"), ("side_lbl", "방향"), ("coin", "코인"), ("f_cascade", "캐스케이드"))


def attribution(d: pd.DataFrame) -> dict:
    """d: journal rows of one strategy (pnl after costs, win). Where the money came from, per bucket."""
    if not len(d): return dict(n=0)
    tot = float(d.pnl.sum()); out = dict(n=int(len(d)), win=round(float(d.win.mean()), 4), mean_bp=round(float(d.pnl.mean()) * 1e4, 2),
                                          total_pct=round(tot * 100, 2), dims={})
    rows = []
    for col, lab in DIMS:
        if col not in d: continue
        g = d.groupby(col).agg(n=("pnl", "size"), win=("win", "mean"), mean=("pnl", "mean"), sum=("pnl", "sum"))
        out["dims"][lab] = [dict(bucket=str(b), n=int(r.n), win=round(float(r.win), 3), mean_bp=round(float(r["mean"]) * 1e4, 1),
                                 share=round(float(r["sum"]) / tot, 3) if tot else None) for b, r in g.iterrows()]
        rows += [dict(dim=lab, bucket=str(b), n=int(r.n), win=round(float(r.win), 3), mean_bp=round(float(r["mean"]) * 1e4, 1), sum_bp=round(float(r["sum"]) * 1e4, 1))
                 for b, r in g.iterrows() if r.n >= 5 and col not in ("coin",)]
    rows.sort(key=lambda r: -r["sum_bp"])
    out["best"] = rows[:3]; out["worst"] = sorted(rows, key=lambda r: r["sum_bp"])[:3]
    if "bars" in d:
        w, l = d[d.pnl > 0], d[d.pnl <= 0]
        out["hold_bars"] = dict(wins=round(float(w.bars.mean()), 1) if len(w) else None, losses=round(float(l.bars.mean()), 1) if len(l) else None)
    return out


def _story(a: dict) -> str:
    """One Korean sentence on where it won and lost (deterministic)."""
    if not a.get("n"): return "뒤 구간 거래 없음"
    b = a.get("best") or []; w = a.get("worst") or []
    s = f"뒤 구간 {a['n']}건 승률 {a['win']:.0%} 거래당 {a['mean_bp']:+.1f}bp."
    if b: s += " 이익은 " + ", ".join(f"{x['dim']} {x['bucket']}({x['n']}건 승률 {x['win']:.0%} {x['mean_bp']:+.0f}bp)" for x in b[:2]) + "에서 많이 났고"
    if w: s += " 손실은 " + ", ".join(f"{x['dim']} {x['bucket']}({x['n']}건 {x['mean_bp']:+.0f}bp)" for x in w[:2]) + "에서 났다."
    h = a.get("hold_bars") or {}
    if h.get("wins") is not None and h.get("losses") is not None:
        s += f" 이긴 거래 평균 {h['wins']}봉, 진 거래 {h['losses']}봉 보유."
    return s


def build(scores: list, journal: pd.DataFrame | None, split, exits: dict, filters: dict, holdx: dict, decay: dict, lab: dict, tilts: dict | None = None) -> dict:
    out = {}
    for s in scores:
        k = s["strategy_id"]; ev = []
        for r in s.get("reasons") or []: ev.append(dict(src="점수", name=r, ok=False))
        alive = s["status"] in ("selected", "candidate")
        if alive: ev.append(dict(src="점수", name=f"최종 점수 {s.get('final_score')} ≥ 후보 기준, 뒤 구간 거래당 {s.get('expected_edge_bps')}bp (비용 전)", ok=True))
        x = (exits or {}).get(k) or {}
        for c in ((x.get("verdict") or {}).get("checks") or []): ev.append(dict(src="청산 규칙", name=f"{c['name']} {c['value']} (기준 {c['need']})", ok=c["ok"]))
        f = (filters or {}).get(k) or {}
        for c in ((f.get("verdict") or {}).get("checks") or []): ev.append(dict(src="진입 필터", name=f"{c['name']} {c['value']} (기준 {c['need']})", ok=c["ok"]))
        h = (holdx or {}).get(k)
        if h: ev.append(dict(src="holdout", name=f"{h['status']}: {h.get('why')}", ok=h["status"] in ("pass", "better_but_losing", "insufficient")))
        tl = (tilts or {}).get(k) or {}
        for x in tl.get("tilts") or []:
            ap = ((tl.get("applied") or {}).get(f"{x['key']}={x['bucket']}") or {})
            ev.append(dict(src="조건부 비중", name=f"{x['label']} 일 때 x{ap.get('weight', 1.5)} 적용 (검증 상한 x{x['cap']}, {ap.get('why', '시작')})", ok=True))
        dk = (decay or {}).get(k)
        if dk: ev.append(dict(src="엣지 약화", name=f"{dk['status']}: {dk.get('why')}", ok=dk["status"] in ("ok", "insufficient", "watch")))
        a = dict(n=0); cum = []
        if journal is not None and len(journal):
            d = journal[(journal.strategy == k) & (journal.entry >= split)]
            a = attribution(d)
            da = journal[journal.strategy == k]                  # whole year, the strategy's own exit: cumulative by month
            if len(da):
                g = da.groupby(pd.DatetimeIndex(da.entry).strftime("%Y-%m")).pnl.agg(["size", "sum"])
                cum = [dict(month=m, n=int(x["size"]), cum_bp=round(float(c) * 1e4, 1)) for (m, x), c in zip(g.iterrows(), g["sum"].cumsum())]
        out[k] = dict(kind="zoo", status=s["status"], final_score=s.get("final_score"), win_rate=s.get("win_rate"), reasons=s.get("reasons") or [],
                      exit_rule=x.get("rule") if x.get("status") == "validated" else None, entry_filter=[r["label"] for r in f.get("rules", [])] if f.get("status") == "validated" else [],
                      holdout=None if not h else h.get("status"), decay=None if not dk else dk.get("status"),
                      tilt=[f"{x['label']} x{((tl.get('applied') or {}).get(x['key'] + '=' + x['bucket']) or {}).get('weight', 1.5)}" for x in tl.get("tilts") or []],
                      why_alive=[e["src"] + ": " + e["name"] for e in ev if e["ok"]], why_out=[e["src"] + ": " + e["name"] for e in ev if not e["ok"]],
                      wins=a, story=_story(a), cum=cum)
    for k, f in ((lab or {}).get("families") or {}).items():
        l = f.get("last") or {}; ck = l.get("checks") or []; rf = f.get("reflection") or {}
        out[f"lab:{k}"] = dict(kind="lab", status=l.get("status"), hypothesis=f.get("hypothesis"), params=l.get("params"),
                               reasons=[rf.get("diagnosis") or ""], lesson=rf.get("lesson"), next=rf.get("next"),
                               why_alive=[f"{c['name']} {c['value']} (기준 {c['need']})" for c in ck if c["ok"]],
                               why_out=[f"{c['name']} {c['value']} (기준 {c['need']})" for c in ck if not c["ok"]] or ([l.get("why")] if l.get("status") == "fail" else []),
                               wins=l.get("attribution") or dict(n=0), cum=l.get("cum") or [], story=_story(l.get("attribution") or dict(n=0)) if l.get("attribution") else (rf.get("lesson") or ""))
    return out


KEYS = ("status", "exit_rule", "entry_filter", "holdout", "decay", "next", "tilt")


def record(new: dict, path_json: str, path_hist: str, at: str) -> int:
    """Write the dossier and append one history row per changed field (first sight counts as a change)."""
    try: old = (json.load(open(path_json)) or {}).get("strategies") or {}
    except Exception: old = {}   # noqa: BLE001
    rows = []
    for k, v in new.items():
        o = old.get(k) or {}
        for f in KEYS:
            if f not in v and f not in o: continue
            if json.dumps(o.get(f), sort_keys=True, default=str) != json.dumps(v.get(f), sort_keys=True, default=str):
                rows.append(dict(at=at, strategy=k, field=f, frm=o.get(f), to=v.get(f), first=not o,
                                 why_alive=v.get("why_alive", [])[:6], why_out=v.get("why_out", [])[:6], story=v.get("story")))
    if rows:
        with open(path_hist, "a") as fh:
            for r in rows: fh.write(json.dumps(r, ensure_ascii=False, default=str) + "\n")
    t = path_json + ".tmp"; json.dump(dict(at=at, rule=__doc__, strategies=new), open(t, "w"), ensure_ascii=False, default=str); os.replace(t, path_json)
    return len(rows)
