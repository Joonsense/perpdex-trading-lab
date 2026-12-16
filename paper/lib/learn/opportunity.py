"""Opportunity board: every candidate is diagnosed, verified against independent evidence, then judged.

  strategy  (directional quant, zoo)  evidence = 1-year backtest out-of-sample (after Lighter costs), October holdout,
            rolling re-runs on the last 14/30 days of live data, live paper trades (signals engine + live journal)
            verdict  기회   OOS mean > +3bp, holdout >= -2%, recent 30 and 14 days both positive, live not contradicting
                     관찰   backtest passes but recent or live evidence is missing or mixed
                     아님   backtest fails, or recent 30 days negative with >= 10 trades
  carry     (funding spread, two venues)  compound_all persistent rule: 7d and 30d net APR > 0 after round-trip costs;
            the live compound_all books are the verification (their PnL is shown next to it). 2026-10-29: 기회 also needs the
            lower of the 7d and 30d net APR above the park yield (state/lab/apr_frontier.json park, the USDC deposit the idle
            cash earns with no price or venue risk): a carry that pays less than parking is 관찰, never 기회.
  basis     (venue price gap vs HL)  needs >= 24 hourly samples; an extreme z (>= 2) is flagged 관찰 only: a gap that
            persists is often paid back in funding, it is not free money
  smart     (HL smart money consensus)  logged hourly with the HL mid; verified by the share of later 24h moves in the
            consensus direction once >= 30 matured snapshots exist. Until then 검증 중.
"""
from __future__ import annotations
import csv, json, os
import numpy as np

LIVE = False
SIG_MAP = {"liq_fade": "liquidation_cascade_fade", "oi_squeeze": "oi_funding_squeeze", "orb": "orb_opening_range_breakout"}


def _j(p, d=None):
    try: return json.load(open(p))
    except Exception: return d   # noqa: BLE001


def _jl(p):
    out = []
    if os.path.exists(p):
        for line in open(p):
            try: out.append(json.loads(line))
            except ValueError: pass
    return out


def strategies(sw):
    pat = (_j(f"{sw}/state/learn/patterns.json", {}) or {}).get("strategies", {})
    bt = (_j(f"{sw}/state/zoo/backtest.json", {}) or {}).get("strategies", {})
    roll = {}
    for r in (_j(f"{sw}/state/learn/rolling.json", {}) or {}).get("rows", []): roll.setdefault(r["strategy"], {})[r["window"]] = r
    live = {}
    for t in _jl(f"{sw}/money/backtest/state/paper_trades_v2.jsonl"):
        k = SIG_MAP.get(t.get("strategy"))
        if k: live.setdefault(k, []).append(float((t.get("net_bps") or {}).get("lighter", t.get("gross_bps", 0))))
    for e in _jl(f"{sw}/state/learn/live_journal.jsonl"):
        if e.get("ev") == "exit" and e.get("pnl") is not None: live.setdefault(e["strategy"], []).append(e["pnl"] * 1e4)
    out = []
    for k, p in pat.items():
        b = p["base_oos"]; h = (((bt.get(k) or {}).get("holdout") or {}).get("lighter") or {}).get("net")
        r30, r14 = (roll.get(k) or {}).get(30) or {}, (roll.get(k) or {}).get(14) or {}
        lv = live.get(k, []); ln = len(lv); lm = float(np.mean(lv)) if lv else None
        chk = dict(backtest=((b["mean_bp"] or 0) > 3 and b["n"] >= 20, f"뒤 구간 {b['n']}건 · 승률 {(b['win'] or 0) * 100:.0f}% · {b['mean_bp']:+.1f}bp"),
                   holdout=(None if h is None else h >= -0.02, "-" if h is None else f"{h * 100:+.1f}%"),
                   recent30=(None if not r30.get("n") else (r30["mean_bp"] or 0) > 0, f"{r30.get('n', 0)}건 · {r30.get('mean_bp') or 0:+.1f}bp" if r30.get("n") else "거래 없음"),
                   recent14=(None if not r14.get("n") else (r14["mean_bp"] or 0) > 0, f"{r14.get('n', 0)}건 · {r14.get('mean_bp') or 0:+.1f}bp" if r14.get("n") else "거래 없음"),
                   live=(None if ln < 3 else lm > 0, f"{ln}건" + (f" · {lm:+.1f}bp" if lm is not None else "")))
        if not chk["backtest"][0] or chk["holdout"][0] is False or (r30.get("n", 0) >= 10 and (r30.get("mean_bp") or 0) < 0): v = "아님"
        elif all(chk[x][0] is True for x in ("recent30", "recent14")) and chk["live"][0] is not False: v = "기회"
        else: v = "관찰"
        out.append(dict(kind="전략", id=k, name=(bt.get(k) or {}).get("name", k), tier=(bt.get(k) or {}).get("tier"), verdict=v,
                        win=b["win"], mean_bp=b["mean_bp"], checks={x: dict(ok=y[0], text=y[1]) for x, y in chk.items()}))
    return out


def park_apy(sw):
    p = (_j(f"{sw}/state/lab/apr_frontier.json", {}) or {}).get("park") or {}
    return (float(p["apy_pct"]), p.get("label")) if p.get("apy_pct") is not None else (None, None)


CARRY_STALE_H = 3


def carry(sw):
    """Rows carry `age_h`; a scan older than CARRY_STALE_H hours never makes 기회 (the scanner loop can stop silently: it did on
    2026-10-21 and the board kept calling 8-day-old pairs 기회)."""
    import time
    pk, pl = park_apy(sw)
    p_ = f"{sw}/money/compound_all/state/opps_latest.json"
    age_h = round((time.time() - os.path.getmtime(p_)) / 3600, 1) if os.path.exists(p_) else None
    s = _j(p_, {}) or {}
    books = _j(f"{sw}/money/compound_all/state/books.json", {}) or {}
    since = since_rule_change(sw)
    out = []
    for r in s.get("rows", []):
        b = books.get(r.get("category")) or {}; eq = (b.get("C", 0) + b.get("F", 0)) if b else None
        ok = bool(r.get("p_ok")); be = r.get("breakeven7_h")
        lo = min([x for x in (r.get("p_net7"), r.get("p_net30")) if x is not None], default=None)
        beats = None if pk is None or lo is None else lo > pk
        v = "기회" if ok and be is not None and be <= r.get("hold_hours", 168) and beats is not False else ("관찰" if ok else "아님")
        why = r.get("p_why") if beats is not False or not ok else f"7일·30일 중 낮은 순APR {lo:.1f}% ≤ 예치 {pk:.1f}% ({pl})"
        if age_h is not None and age_h > CARRY_STALE_H:
            v = "자료 오래됨"; why = f"캐리 스캐너 마지막 실행 {age_h:.0f}시간 전 (기준 {CARRY_STALE_H}시간): 판정 안 함"
        out.append(dict(kind="캐리", id=f"{r['symbol']}|{r['long_venue']}|{r['short_venue']}", name=f"{r['symbol']} 롱 {r['long_venue']} / 숏 {r['short_venue']}",
                        category=r.get("category"), verdict=v, park_apy=pk, beats_park=beats, age_h=age_h,
                        net7=r.get("p_net7"), net30=r.get("p_net30"), now_apr=r.get("net_apr"), breakeven_h=be, flags=r.get("flags") or [], why=why,
                        book_ret=None if eq is None else round((eq / 10000 - 1) * 100, 3),
                        book_ret_fix=None if eq is None or not since.get(r.get("category")) else round((eq / since[r["category"]] - 1) * 100, 3)))
    return out


def since_rule_change(sw) -> dict:
    """compound_all equity per book at its last rule_change event (events.csv). Before 2026-11-01 23:00 KST most exits were
    measurement churn (19 of 26), so the book's return since start is mostly that cost, not the carry rule."""
    import csv as _csv, pandas as pd
    t0 = None
    try:
        for r in _csv.reader(open(f"{sw}/money/compound_all/state/events.csv")):
            if len(r) > 2 and r[2] == "rule_change" and r[0].isdigit(): t0 = int(r[0])
        if t0 is None: return {}
        out = {}
        for r in _csv.DictReader(open(f"{sw}/money/compound_all/state/equity_log.csv")):
            if pd.Timestamp(r["time"]).timestamp() <= t0: out[r["book"]] = float(r["equity"])
        return out
    except (OSError, ValueError, KeyError): return {}


def basis(sw):
    p = f"{sw}/state/onchain/depth.csv"; h = {}
    if os.path.exists(p):
        for r in csv.DictReader(open(p)):
            if r["venue"] == "hyperliquid" or r["basis_bp"] in ("", "None"): continue
            h.setdefault((r["venue"], r["coin"]), []).append(float(r["basis_bp"]))
    out = []
    for (v, c), xs in h.items():
        n = len(xs); m = float(np.mean(xs)); sd = float(np.std(xs)) if n > 1 else None; z = (xs[-1] - m) / sd if sd else None
        out.append(dict(kind="베이시스", id=f"{v}|{c}", name=f"{c} {v} − HL", now_bp=round(xs[-1], 2), mean_bp=round(m, 2), sd_bp=None if sd is None else round(sd, 2),
                        z=None if z is None else round(z, 2), n=n, verdict="관찰" if (n >= 24 and z is not None and abs(z) >= 2) else "아님" if n >= 24 else "검증 중"))
    return sorted(out, key=lambda x: -abs(x["z"] or 0))


def smart_log(sw, sm: dict, mids: dict):
    p = f"{sw}/state/learn/smart_hist.csv"; new = not os.path.exists(p)
    with open(p, "a") as f:
        if new: f.write("at,coin,n,n_long,n_short,bias_usd,mid\n")
        for c, x in (sm.get("consensus") or {}).items():
            if c in mids: f.write(f"{sm['at']},{c},{x['n']},{x['n_long']},{x['n_short']},{x['bias']},{mids[c]}\n")


def smart(sw, horizon_h=24, min_wallets=5, min_bias=0.5, min_days=7):
    """Verified against the market, not against zero (2026-10-30, finding smart_consensus_is_market_beta): over 2026-10-21~30
    the consensus was 99.8% short while the market fell, 58.8% hit and +98bp per 24h, yet shorting every coin at the same hour
    made +132bp, so the consensus added -34bp. `excess` = consensus-direction return minus the same direction on the equal
    weight 24h return of every logged coin from the same hour. 기회 needs the per-day mean excess 2 standard errors above 0
    over >= min_days days (hourly snapshots of one 24h move overlap, so days are the honest sample)."""
    import bisect, datetime as dt
    p = f"{sw}/state/learn/smart_hist.csv"; rows = list(csv.DictReader(open(p))) if os.path.exists(p) else []
    ts = lambda s: dt.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    by = {}
    for r in rows: by.setdefault(r["coin"], []).append(r)
    snaps, mkt, last = [], {}, {}
    for c, xs in by.items():
        xs.sort(key=lambda r: r["at"]); t = [ts(r["at"]) for r in xs]
        for i, r in enumerate(xs):
            j = bisect.bisect_left(t, t[i] + horizon_h * 3600)
            if j >= len(xs): break
            fr = float(xs[j]["mid"]) / float(r["mid"]) - 1; h = r["at"][:13]
            mkt.setdefault(h, []).append(fr)
            n = int(r["n"]); cb = (int(r["n_long"]) - int(r["n_short"])) / n if n else 0
            if n >= min_wallets and abs(cb) >= min_bias: snaps.append((h, 1 if cb > 0 else -1, fr))
        if xs: last[c] = xs[-1]
    mk = {h: float(np.mean(v)) for h, v in mkt.items()}
    hits = [int(fr * d > 0) for _, d, fr in snaps]; rets = [fr * d * 1e4 for _, d, fr in snaps]
    exd = {}
    for h, d, fr in snaps: exd.setdefault(h[:10], []).append((fr - mk[h]) * d * 1e4)
    days = [float(np.mean(v)) for v in exd.values()]
    n = len(hits); ex = float(np.mean(days)) if days else None
    se = float(np.std(days, ddof=1) / np.sqrt(len(days))) if len(days) > 1 else None
    proven = n >= 30 and len(days) >= min_days and se is not None and ex - 2 * se > 0 and np.mean(hits) >= 0.55 and np.mean(rets) > 0
    cur = []
    for c, r in last.items():
        nn = int(r["n"]); cb = (int(r["n_long"]) - int(r["n_short"])) / nn if nn else 0
        if nn >= min_wallets and abs(cb) >= min_bias:
            cur.append(dict(kind="스마트머니", id=c, name=f"{c} {'롱' if cb > 0 else '숏'} 합의", wallets=nn, bias_count=round(cb, 2),
                            verdict="기회" if proven else "검증 중" if n < 30 or len(days) < min_days else "아님"))
    return dict(matured=n, hit=round(float(np.mean(hits)), 3) if n else None, mean_bp=round(float(np.mean(rets)), 2) if n else None,
                excess_bp=None if ex is None else round(ex, 2), excess_se=None if se is None else round(se, 2), days=len(days),
                short_share=round(sum(d < 0 for _, d, _ in snaps) / n, 3) if n else None, horizon_h=horizon_h, rows=cur)


def board(sw) -> dict:
    sm = smart(sw)
    return dict(strategies=strategies(sw), carry=carry(sw), basis=basis(sw), smart=sm)
