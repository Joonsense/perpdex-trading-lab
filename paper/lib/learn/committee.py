"""Strategy-bot committee (owner 2026-10-22: "다양한 봇들이 현재 포지션에 의견을 제안하고 논의하면서 승률 극대화").
OBSERVATION / RESEARCH: deterministic, no LLM (CLAUDE.md lock 2026-10-16: no new AI panels / agent loops). It changes no
plan, gate or order; a rule it finds is a proposal until the observation freeze lifts.

Members: the backtest strategies (zoo registry, the journal's strategies). At a moment t on a coin, a member that holds a
position there gives an opinion on a trade of side s: +1 agree (same side), -1 oppose (other side); flat members say nothing.
Voice (weight): the member's own record IN SAMPLE only (entries before BL.SPLIT, never the period it is judged on):
  w = clip(mean / average loss, 0, 1) when the member keeps the money (mean > 0) and average loss <= average win, n >= 30;
  else 0 - it still speaks (shown with its reason) but its vote does not count.
Score = sum(w x opinion) / sum(w over members that hold a position) in -1..1; no weighted voter = 0 (no opinion).
Buckets: agree (score >= +BAND), oppose (<= -BAND), split (in between with voters), none (no weighted voter).

Study (study()): for every strategy, its trades bucketed by the committee score at entry (members' trades entered strictly
before, still open). Candidate rules, chosen in sample by the owner's order (win rate lower bound, then cumulative):
  skip_oppose   drop trades the committee opposes        keep_agree   keep only trades the committee backs
Adopted (as a proposal) only if out of sample: win rate up, average loss <= average win, cumulative >= KEEP_SUM x unfiltered,
>= MIN_OOS trades kept, and the kept win count beats the unfiltered rate by chance with p < 0.05 / rules tried (binomial).
Live (opinions()): for each live signal / open position, every member's opinion with its voice and reason, and the score.
"""
from __future__ import annotations
import math
import numpy as np, pandas as pd

LIVE = False
BAND, MIN_N, MIN_OOS, KEEP_SUM, ALPHA = 0.34, 30, 15, 0.9, 0.05


def voices(j: pd.DataFrame, split) -> dict:
    """Member -> dict(w, n, win, mean_bp, avg_win_bp, avg_loss_bp, why) from its in-sample trades."""
    out = {}
    for k, g in j[pd.DatetimeIndex(j.entry) < split].groupby("strategy"):
        r = g.pnl.values; n = len(r); w_, l_ = r[r > 0], -r[r < 0]
        mean = float(r.mean()) if n else 0.0; aw = float(w_.mean()) if len(w_) else 0.0; al = float(l_.mean()) if len(l_) else 0.0
        ok = n >= MIN_N and mean > 0 and (al == 0 or al <= aw)
        w = 0.0 if not ok else (1.0 if al == 0 else float(min(1.0, mean / al)))
        why = (f"앞 구간 {n}건 승률 {(r > 0).mean():.0%} 거래당 {mean * 1e4:+.1f}bp" +
               ("" if ok else (" · 표본 부족" if n < MIN_N else " · 손실" if mean <= 0 else " · 평균 손실 > 평균 이익") + " → 발언권 0"))
        out[k] = dict(w=round(w, 4), n=n, win=round(float((r > 0).mean()), 4) if n else None, mean_bp=round(mean * 1e4, 2),
                      avg_win_bp=round(aw * 1e4, 2), avg_loss_bp=round(al * 1e4, 2), why=why)
    return out


def scores(j: pd.DataFrame, V: dict) -> pd.DataFrame:
    """Committee score at each trade's entry: members' trades on the same coin entered strictly before and still open."""
    j = j.copy(); j["cm_score"] = 0.0; j["cm_for"] = 0; j["cm_against"] = 0; j["cm_bucket"] = "none"
    for coin, g in j.groupby("coin"):
        e = pd.DatetimeIndex(g.entry).asi8; x = pd.DatetimeIndex(g.exit).asi8; sd = g.side.values.astype(int); st = g.strategy.values
        w = np.array([(V.get(k) or {}).get("w", 0.0) for k in st])
        sc = np.zeros(len(g)); nf = np.zeros(len(g), int); na = np.zeros(len(g), int)
        for i in range(len(g)):
            m = (e < e[i]) & (x > e[i]) & (st != st[i])
            if not m.any(): continue
            # one opinion per member (its latest open trade), so a member with overlapping trades votes once
            idx = np.where(m)[0]; seen = {}
            for t in idx[np.argsort(e[idx])]: seen[st[t]] = t
            op = np.array([sd[t] * sd[i] for t in seen.values()]); ww = np.array([w[t] for t in seen.values()])
            nf[i], na[i] = int((op > 0).sum()), int((op < 0).sum())
            sc[i] = float((ww * op).sum() / ww.sum()) if ww.sum() > 0 else 0.0
        j.loc[g.index, "cm_score"] = sc; j.loc[g.index, "cm_for"] = nf; j.loc[g.index, "cm_against"] = na
    has = j.cm_for + j.cm_against > 0
    j["cm_bucket"] = np.where(j.cm_score >= BAND, "agree", np.where(j.cm_score <= -BAND, "oppose", np.where(has & (j.cm_score != 0), "split", "none")))
    return j


def _st(r: np.ndarray) -> dict:
    n = len(r)
    if not n: return dict(n=0, win=None, mean_bp=None, sum_bp=0.0, avg_win_bp=None, avg_loss_bp=None, loss_ok=False)
    w, l = r[r > 0], -r[r < 0]
    return dict(n=n, win=round(float((r > 0).mean()), 4), mean_bp=round(float(r.mean()) * 1e4, 2), sum_bp=round(float(r.sum()) * 1e4, 1),
                avg_win_bp=round(float(w.mean()) * 1e4, 2) if len(w) else None, avg_loss_bp=round(float(l.mean()) * 1e4, 2) if len(l) else None,
                loss_ok=bool(len(w)) and (not len(l) or l.mean() <= w.mean()))


def _wlo(k, n, z=1.96):
    if not n: return 0.0
    p = k / n; d = 1 + z * z / n
    return (p + z * z / (2 * n) - z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d


def _binom_p(k: int, n: int, p0: float) -> float | None:
    """One-sided P(X >= k) for X ~ Bin(n, p0)."""
    if n == 0 or p0 is None: return None
    return float(sum(math.comb(n, i) * p0 ** i * (1 - p0) ** (n - i) for i in range(k, n + 1)))


RULES = {"skip_oppose": lambda b: b != "oppose", "keep_agree": lambda b: b == "agree"}


def study(js: pd.DataFrame, split, ret_col: str = "pnl") -> dict:
    """Per strategy: bucket stats in / out of sample, the chosen rule and its verdict (checks with value / need / ok)."""
    out = {}
    for k, g in js.groupby("strategy"):
        r = g[ret_col].values; b = g.cm_bucket.values; im = np.asarray(pd.DatetimeIndex(g.entry) < split)
        row = dict(buckets={s: dict(is_=_st(r[im & (b == s)]), oos=_st(r[~im & (b == s)])) for s in ("agree", "split", "oppose", "none")},
                   base=dict(is_=_st(r[im]), oos=_st(r[~im])))
        cands = []
        for name, f in RULES.items():
            keep = np.array([f(x) for x in b])
            si = _st(r[im & keep])
            if si["n"] < MIN_N or keep[im].all(): continue
            if si["sum_bp"] < KEEP_SUM * row["base"]["is_"]["sum_bp"] or not si["loss_ok"]: continue
            cands.append((name, keep, si, _wlo(int((r[im & keep] > 0).sum()), si["n"])))
        if not cands: out[k] = dict(row, status="none", why="앞 구간에서 승률을 올리면서 누적 90%·손실 ≤ 이익을 지키는 규칙 없음"); continue
        name, keep, si, lo = max(cands, key=lambda c: (round(c[3], 2), c[2]["sum_bp"]))
        base_lo = _wlo(int((r[im] > 0).sum()), int(im.sum()))
        if lo <= base_lo: out[k] = dict(row, status="none", rule=name, is_=si, why="앞 구간 승률 하한이 그대로거나 낮아짐"); continue
        so, bo = _st(r[~im & keep]), row["base"]["oos"]
        p = _binom_p(int((r[~im & keep] > 0).sum()), so["n"], bo["win"]) if so["n"] and bo["win"] is not None else None
        ck = [dict(name="뒤 구간 표본", value=so["n"], need=f">= {MIN_OOS}", ok=so["n"] >= MIN_OOS),
              dict(name="뒤 구간 승률", value=f"{so['win']} vs 전체 {bo['win']}", need="전체보다 높음", ok=so["n"] > 0 and bo["win"] is not None and so["win"] > bo["win"]),
              dict(name="뒤 구간 손실 ≤ 이익", value=f"{so['avg_loss_bp']} / {so['avg_win_bp']}", need="손실 ≤ 이익", ok=so["loss_ok"]),
              dict(name="뒤 구간 누적", value=f"{so['sum_bp']} vs 전체 {bo['sum_bp']}bp", need=f">= 전체의 {KEEP_SUM:.0%}", ok=so["sum_bp"] >= KEEP_SUM * bo["sum_bp"]),
              dict(name="우연 아님", value=None if p is None else round(p, 4), need=f"p < {ALPHA / len(RULES):.3f} (규칙 {len(RULES)}개 보정)", ok=p is not None and p < ALPHA / len(RULES))]
        good = all(c["ok"] for c in ck)
        out[k] = dict(row, status="proposal" if good else "not_validated", rule=name, is_=si, oos=so, checks=ck,
                      why=" · ".join(f"{c['name']} {c['value']} (기준 {c['need']})" for c in ck if not c["ok"]) or "앞·뒤 구간 통과 (관찰 동결 중이라 제안만)")
    return out


# ---------------- learned trust (variant 2): who has been right about THIS strategy ----------------
TRUST_K, TRUST_MIN = 20, 30


def members_at(j: pd.DataFrame) -> list:
    """Per trade: {member: opinion} of members holding the coin at entry (entered strictly before, still open)."""
    out = [None] * len(j); pos = {ix: i for i, ix in enumerate(j.index)}
    for coin, g in j.groupby("coin"):
        e = pd.DatetimeIndex(g.entry).asi8; x = pd.DatetimeIndex(g.exit).asi8; sd = g.side.values.astype(int); st = g.strategy.values
        for i, ix in enumerate(g.index):
            m = np.where((e < e[i]) & (x > e[i]) & (st != st[i]))[0]
            d = {}
            for t in m[np.argsort(e[m])]: d[st[t]] = int(sd[t] * sd[i])
            out[pos[ix]] = d
    return out


def trust(g: pd.DataFrame, ops: list, im: np.ndarray) -> dict:
    """For one target strategy, in sample: per member, shrunk win rate when it agrees minus when it opposes (k = TRUST_K
    toward the target's base rate), only members with >= TRUST_MIN trades on each side. Positive = its agreement helped."""
    r = g.pnl.values; base = float((r[im] > 0).mean()) if im.any() else 0.5; out = {}
    members = {m for d, ok in zip(ops, im) if ok for m in d}
    for m in members:
        a = np.array([ok and d.get(m) == 1 for d, ok in zip(ops, im)]); o = np.array([ok and d.get(m) == -1 for d, ok in zip(ops, im)])
        if a.sum() < TRUST_MIN or o.sum() < TRUST_MIN: continue
        sw = lambda mk: (float((r[mk] > 0).sum()) + TRUST_K * base) / (mk.sum() + TRUST_K)
        out[m] = round(sw(a) - sw(o), 4)
    return out


def trust_study(j: pd.DataFrame, split) -> dict:
    """Variant 2: score = sum(trust x opinion). Rule chosen in sample (threshold on the score, keep trades at or above it,
    thresholds 0 / 0.02 / 0.05), validated out of sample with the same checks as study(); the chance bar counts every
    threshold x strategy tried."""
    ops_all = members_at(j); j = j.assign(_ops=ops_all); out = {}; TH = (0.0, 0.02, 0.05)
    n_strat = j.strategy.nunique()
    for k, g in j.groupby("strategy"):
        im = np.asarray(pd.DatetimeIndex(g.entry) < split); r = g.pnl.values; ops = list(g._ops)
        T = trust(g, ops, im)
        sc = np.array([sum(T.get(m, 0.0) * o for m, o in d.items()) for d in ops])
        base_is, base_oos = _st(r[im]), _st(r[~im])
        row = dict(trust=dict(sorted(T.items(), key=lambda kv: -abs(kv[1]))), base=dict(is_=base_is, oos=base_oos))
        if not T: out[k] = dict(row, status="none", why=f"찬성·반대 양쪽 {TRUST_MIN}건 이상인 봇 없음"); continue
        cands = []
        for th in TH:
            keep = sc >= th; si = _st(r[im & keep])
            if si["n"] < MIN_N or keep[im].all() or si["sum_bp"] < KEEP_SUM * base_is["sum_bp"] or not si["loss_ok"]: continue
            cands.append((th, keep, si, _wlo(int((r[im & keep] > 0).sum()), si["n"])))
        base_lo = _wlo(int((r[im] > 0).sum()), int(im.sum()))
        cands = [c for c in cands if c[3] > base_lo]
        if not cands: out[k] = dict(row, status="none", why="앞 구간에서 승률 하한을 올리면서 누적 90%·손실 ≤ 이익을 지키는 문턱 없음"); continue
        th, keep, si, _ = max(cands, key=lambda c: (round(c[3], 2), c[2]["sum_bp"]))
        so = _st(r[~im & keep]); bo = base_oos; alpha = ALPHA / (len(TH) * n_strat)
        p = _binom_p(int((r[~im & keep] > 0).sum()), so["n"], bo["win"]) if so["n"] and bo["win"] is not None else None
        ck = [dict(name="뒤 구간 표본", value=so["n"], need=f">= {MIN_OOS}", ok=so["n"] >= MIN_OOS),
              dict(name="뒤 구간 승률", value=f"{so['win']} vs 전체 {bo['win']}", need="전체보다 높음", ok=so["n"] > 0 and bo["win"] is not None and so["win"] > bo["win"]),
              dict(name="뒤 구간 손실 ≤ 이익", value=f"{so['avg_loss_bp']} / {so['avg_win_bp']}", need="손실 ≤ 이익", ok=so["loss_ok"]),
              dict(name="뒤 구간 누적", value=f"{so['sum_bp']} vs 전체 {bo['sum_bp']}bp", need=f">= 전체의 {KEEP_SUM:.0%}", ok=so["sum_bp"] >= KEEP_SUM * bo["sum_bp"]),
              dict(name="우연 아님", value=None if p is None else round(p, 5), need=f"p < {alpha:.5f} (문턱 {len(TH)}개 x 전략 {n_strat}개 보정)", ok=p is not None and p < alpha)]
        good = all(c["ok"] for c in ck)
        out[k] = dict(row, status="proposal" if good else "not_validated", threshold=th, is_=si, oos=so, checks=ck,
                      why=" · ".join(f"{c['name']} {c['value']} (기준 {c['need']})" for c in ck if not c["ok"]) or "앞·뒤 구간 통과 (관찰 동결 중이라 제안만)")
    return out


def opinions(pos: dict, coin: str, side: int, V: dict, exclude: set | None = None) -> dict:
    """Live: pos = {strategy: {coin: -1..1}} (zoo positions now). Every member holding the coin gives its opinion."""
    ex = exclude or set(); rows = []
    for k, z in (pos or {}).items():
        if k in ex: continue
        p = ((z or {}).get(coin) if isinstance(z, dict) else None) or 0
        if not p: continue
        v = V.get(k) or {}; op = 1 if (p > 0) == (side > 0) else -1
        rows.append(dict(member=k, opinion="찬성" if op > 0 else "반대", side="롱" if p > 0 else "숏", w=v.get("w", 0.0), why=v.get("why", "기록 없음")))
    ww = sum(r["w"] for r in rows)
    sc = (sum(r["w"] * (1 if r["opinion"] == "찬성" else -1) for r in rows) / ww) if ww > 0 else 0.0
    bucket = "agree" if sc >= BAND else "oppose" if sc <= -BAND else ("split" if rows and sc != 0 else "none")
    rows.sort(key=lambda r: -r["w"])
    return dict(score=round(sc, 3), bucket=bucket, n_for=sum(r["opinion"] == "찬성" for r in rows), n_against=sum(r["opinion"] == "반대" for r in rows), members=rows)


def research(sw: str) -> dict:
    """Daily (bin/lab.py): voices, the voice-weighted study and the learned-trust study on the 1-year journal ->
    state/learn/committee.json (voices are what the live opinions read)."""
    import json, os, sys, time
    sys.path.insert(0, f"{sw}/money/backtest")
    import lib as BL
    j = pd.read_pickle(f"{sw}/state/learn/journal_bt.pkl")
    V = voices(j, BL.SPLIT); S = study(scores(j, V), BL.SPLIT); T = trust_study(j, BL.SPLIT)
    slim = lambda d: {k: {x: v.get(x) for x in ("status", "rule", "threshold", "why", "is_", "oos", "base", "buckets") if x in v} for k, v in d.items()}
    out = dict(at=time.time(), split=str(BL.SPLIT), rule=__doc__.split("\n")[0], voices=V, study=slim(S), trust=slim(T),
               proposals=[k for k, v in {**S, **T}.items() if v.get("status") == "proposal"],
               trust_pairs={k: v.get("trust") for k, v in T.items() if v.get("trust")})
    t = f"{sw}/state/learn/committee.json.tmp"; json.dump(out, open(t, "w"), default=str, ensure_ascii=False); os.replace(t, f"{sw}/state/learn/committee.json")
    return out


_VC = {}


def live_voices(sw: str) -> dict:
    """Voices from state/learn/committee.json, re-read when the file changes."""
    import json, os
    p = f"{sw}/state/learn/committee.json"
    try:
        m = os.path.getmtime(p)
        if _VC.get("m") != m: _VC.update(m=m, v=(json.load(open(p)).get("voices") or {}))
        return _VC["v"]
    except Exception:   # noqa: BLE001
        return {}
