"""Conditional sizing ("조건부 비중", owner 2026-10-21: cumulative profit over one-off). OBSERVATION / PAPER: it only changes the
paper plan's risk per trade; no order.

Instead of skipping trades (which cuts the cumulative profit), keep every trade and size up by WEIGHT when the market
bucket at the signal is one where the strategy did clearly better. Candidates: buckets with >= MIN_N in-sample trades and an
in-sample mean above the strategy's in-sample mean. A tilt is adopted only if, in ALL three samples - in sample, out of
sample (base coins) and the 15 extra coins (state/xcoins, never used to choose) -
  the strategy itself makes money unweighted (a size-up is for a strategy that earns, never to lose less in one that doesn't),
  the weighted cumulative profit (sum of weight x return) is higher than unweighted,
  the bucket's mean per trade is above the strategy's mean, and
  the weighted trades still have average loss <= average win (the owner's hard rule, applied to the weighted results).
One tilt per strategy (the passing bucket with the highest in-sample mean). Only strategies with an extra-coin journal are
eligible (today the liquidation-cascade fade): two samples are not enough to trust a size-up.
The plan's risk per trade = the ladder's risk x WEIGHT when the coin's bucket now matches; the sizing caps still apply.
Multiplier ladder (owner 2026-10-21 "배율을 올리게도"): each tilt is validated at every weight in WEIGHTS; the highest weight
that passes all checks is the validated cap. A weight also has to keep the weighted cumulative curve's worst drawdown within
DD_LIMIT x the unweighted one, in every sample (no "무리한" size-up). Up to MAX_TILTS buckets of different dimensions can
stack (weights multiply, total capped at MAX_TOTAL); a second bucket is kept only if the stacked weights pass the same
checks and add cumulative profit in all three samples.
Applied weight (forward ladder, state kept in tilts.json "applied"): starts at START_WEIGHT (or the cap if lower); moves one
step up when >= STEP_N forward trades of that strategy in the tilted bucket (decision ledger, validated exit) settled since
the last step with a win rate >= 50 % and a positive sum; back to 1.0 when those STEP_N trades lose money or win < 50 %.
Never above the validated cap.
"""
from __future__ import annotations
import numpy as np

LIVE = False
WEIGHTS = (1.25, 1.5, 2.0, 2.5)
WEIGHT, MIN_N = 1.5, 30
START_WEIGHT, STEP_N, DD_LIMIT, MAX_TILTS, MAX_TOTAL = 1.5, 10, 1.5, 2, 2.5
DIMS = (("f_fund", "fund", "펀딩"), ("f_vol", "vol", "변동성"), ("f_trend7", "trend7", "7일 추세"), ("f_day1", "day1", "24시간 등락"),
        ("f_oi4", "oi4", "4시간 OI"), ("f_session", "session", "세션"), ("f_cascade", "cascade", "캐스케이드"))


def _w_stats(r, w):
    from learn.exits import loss_ok
    x = r * w; win = x[x > 0]; loss = -x[x < 0]
    s = dict(n=int(len(x)), sum_bp=round(float(x.sum()) * 1e4, 1), avg_win_bp=round(float(win.mean()) * 1e4, 2) if len(win) else None,
             avg_loss_bp=round(float(loss.mean()) * 1e4, 2) if len(loss) else None)
    s["loss_ok"] = loss_ok(dict(n=s["n"], avg_win_bp=s["avg_win_bp"], avg_loss_bp=s["avg_loss_bp"]))
    return s


def _dd(x: np.ndarray, order: np.ndarray | None) -> float:
    """Worst drawdown of the cumulative curve (bp), trades in time order."""
    if not len(x): return 0.0
    c = np.cumsum(x[order] if order is not None else x); peak = np.maximum.accumulate(np.r_[0.0, c])[1:]
    return float((peak - c).max()) * 1e4


def _check(samples: dict, masks: dict, weights: dict) -> tuple[bool, list]:
    """masks / weights per sample name: per trade weight vector. All three samples must agree."""
    ck, ok = [], True
    for name in ("is", "oos", "other"):
        r, rows = samples[name]; w = weights[name]; m = masks[name]
        order = np.argsort(rows["entry"].values) if "entry" in rows else None
        plain, wt = _w_stats(r, np.ones(len(r))), _w_stats(r, w)
        d0, d1 = _dd(r, order), _dd(r * w, order)
        c = dict(sample=name, n=int(len(r)), n_bucket=int(m.sum()), sum_plain_bp=plain["sum_bp"], sum_weighted_bp=wt["sum_bp"],
                 bucket_mean_bp=round(float(r[m].mean()) * 1e4, 2) if m.any() else None, mean_bp=round(float(r.mean()) * 1e4, 2),
                 weighted_win_bp=wt["avg_win_bp"], weighted_loss_bp=wt["avg_loss_bp"], dd_plain_bp=round(d0, 1), dd_weighted_bp=round(d1, 1),
                 ok=bool(m.any()) and plain["sum_bp"] > 0 and wt["sum_bp"] > plain["sum_bp"] and r[m].mean() > r.mean() and wt["loss_ok"]
                    and d1 <= DD_LIMIT * max(d0, 1.0))
        ck.append(c); ok &= c["ok"]
    return ok, ck


def fit_one(samples: dict) -> dict:
    """samples: {"is": (ret, rows), "oos": (ret, rows), "other": (ret, rows)}; rows carry the f_* buckets (and entry)."""
    r_is, w_is = samples["is"]; base_is = r_is.mean()
    tried, singles = [], []
    for col, key, lab in DIMS:
        if col not in w_is: continue
        for b in sorted(set(w_is[col].values) - {"na"}):
            m = w_is[col].values == b
            if m.sum() < MIN_N or r_is[m].mean() <= base_is: continue
            masks = {n: samples[n][1][col].values == b for n in samples}
            cap, ck_cap = None, None
            for wgt in WEIGHTS:                                     # the validated cap = the highest weight passing everything
                ok, ck = _check(samples, masks, {n: np.where(masks[n], wgt, 1.0) for n in samples})
                if ok: cap, ck_cap = wgt, ck
            row = dict(dim=col, key=key, bucket=str(b), label=f"{lab} {b}", is_mean_bp=round(float(r_is[m].mean()) * 1e4, 2),
                       cap=cap, checks=ck_cap or _check(samples, masks, {n: np.where(masks[n], WEIGHTS[0], 1.0) for n in samples})[1], ok=cap is not None)
            tried.append(row)
            if cap: singles.append(row)
    singles.sort(key=lambda x: (-x["is_mean_bp"]))
    chosen = []
    if singles:
        chosen.append(singles[0])
        for x in singles[1:]:                                       # stack a second bucket of another dimension if it still adds
            if len(chosen) >= MAX_TILTS or any(c["dim"] == x["dim"] for c in chosen): continue
            masks = {n: [samples[n][1][c["dim"]].values == c["bucket"] for c in chosen + [x]] for n in samples}
            wts = {n: np.minimum(np.prod([np.where(mm, c["cap"], 1.0) for mm, c in zip(masks[n], chosen + [x])], axis=0), MAX_TOTAL) for n in samples}
            prev = {n: np.minimum(np.prod([np.where(samples[n][1][c["dim"]].values == c["bucket"], c["cap"], 1.0) for c in chosen], axis=0), MAX_TOTAL) for n in samples}
            anym = {n: np.logical_or.reduce(masks[n]) for n in samples}
            ok, ck = _check(samples, anym, wts)
            better = all(float((samples[n][0] * wts[n]).sum()) > float((samples[n][0] * prev[n]).sum()) for n in samples)
            if ok and better: x = dict(x, stacked_checks=ck); chosen.append(x)
    best = chosen[0] if chosen else None
    return dict(status="adopted" if chosen else "none", weight=best["cap"] if best else None, tilt=best, tilts=chosen,
                tried=sorted(tried, key=lambda x: -x["is_mean_bp"])[:10], weights_tested=list(WEIGHTS), dd_limit=DD_LIMIT, max_total=MAX_TOTAL)


def ladder(fit: dict, prev: dict | None, ledger_rows: dict, strategy: str) -> dict:
    """Applied weight per adopted tilt from forward results (decision ledger rows of the strategy, validated exit)."""
    out = {}
    for t in fit.get("tilts") or []:
        k = f"{t['key']}={t['bucket']}"; p = (prev or {}).get(k) or {}
        w = min(p.get("weight", START_WEIGHT), t["cap"]); since = p.get("since")
        rows = sorted([r for r in (ledger_rows or {}).values() if r.get("rule_out") and strategy in (r.get("strategies") or [])
                       and (r.get("buckets") or {}).get(t["key"]) == t["bucket"]], key=lambda r: r["at"])
        new = [r for r in rows if since is None or r["at"] > since]
        why = f"시작 x{w}"
        if len(new) >= STEP_N:
            last = new[-STEP_N:]; wins = sum(r["rule_out"]["win"] for r in last) / STEP_N; tot = sum(r["rule_out"]["ret_bp"] for r in last)
            if tot <= 0 or wins < 0.5: w, why = 1.0, f"최근 {STEP_N}건 승률 {wins:.0%}·합 {tot:+.0f}bp: x1.0 으로 내림"
            else:
                nxt = [x for x in WEIGHTS if x > w and x <= t["cap"]]
                if nxt: w, why = nxt[0], f"최근 {STEP_N}건 승률 {wins:.0%}·합 {tot:+.0f}bp: x{nxt[0]} 로 올림"
                else: why = f"검증 상한 x{t['cap']} 유지"
            since = last[-1]["at"]
        elif p: why = p.get("why", why)
        out[k] = dict(weight=w, cap=t["cap"], label=t["label"], key=t["key"], bucket=t["bucket"], since=since, forward_n=len(rows), why=why)
    return out


def multiplier(tilts: dict | None, strategy: str, buckets: dict | None) -> tuple[float, str | None]:
    """Applied weight now: product of the matching tilts' applied weights (forward ladder), capped at MAX_TOTAL."""
    t = ((tilts or {}).get(strategy) or {})
    if t.get("status") != "adopted" or not buckets: return 1.0, None
    ap = t.get("applied") or {}
    m, parts = 1.0, []
    for x in t.get("tilts") or ([t["tilt"]] if t.get("tilt") else []):
        if buckets.get(x["key"]) == x["bucket"]:
            w = (ap.get(f"{x['key']}={x['bucket']}") or {}).get("weight", min(START_WEIGHT, x.get("cap") or START_WEIGHT))
            m *= w; parts.append(f"{x['label']} x{w}")
    m = min(m, MAX_TOTAL)
    return (round(m, 3), f"조건부 비중 x{round(m, 3)} ({' · '.join(parts)})") if parts and m != 1.0 else (1.0, None)
