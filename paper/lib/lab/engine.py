"""Strategy lab engine. RESEARCH / PAPER ONLY: results go to state/lab/, never to the zoo, a plan or an order.

One run = one family (lib/lab/families.py), its grid (or its refinement grid after a reflection asked for it):
  discovery   base 6 coins, in sample (entries before BL.SPLIT), Lighter costs (the backtest's own per-coin cost)
  choose      among combos with IS n >= 30, mean >= 5 bp, avg loss <= avg win, PF >= 1.2: highest Wilson lower bound of the
              win rate, and among those within 2pp of it the highest cumulative profit (sum), then ev_per_risk (owner 2026-10-21:
              cumulative over one-off). cum = monthly cumulative profit of the chosen combo over the whole year (for the chart)
  validate    every check stored with value, threshold, pass / fail:
                OOS base coins   n >= 15, mean >= 5 bp, avg loss <= avg win, PF >= 1.1, win rate not more than 5pp under IS,
                                 mean > 0 with p < 0.05 / grid size (one-sided t, Bonferroni over the combos tried)
                monthly          mean > 0 in >= 60 % of the months with >= 5 trades (whole year)
                other coins      the 15 extra coins (state/xcoins), never used to choose: mean > 0 and avg loss <= avg win
                holdout          Oct 2026 HL frames of the base coins: mean > 0 and avg loss <= avg win when n >= 10
                                 (fewer trades, or a family needing data the HL frames lack: "보류", not a pass)
  verdict     candidate (all pass) | hold (only the holdout could not be judged) | fail
Every combo tried is appended to state/lab/trials.jsonl (the multiple-testing record).
Stops (2026-10-22): a combo may carry sl = an ATR14 stop multiple; lab.families.positions applies stop_overlay on top of the
family's positions (stop checked on each held bar's low / high, filled at the stop or the worse open), same costs and checks.
Conditioned runs (reflection "condition", 2026-10-21): the family's trades kept only when the market bucket at the decision bar
equals the condition (lib/learn/features buckets or side), the condition proposed from IN-SAMPLE trades only (shrunk win rate
>= base + 3pp, >= 30 trades). Trades are filtered after the fact (a skipped trade does not free the position for a later
entry: a small approximation). The chance bar divides by grid size x the buckets considered.
"""
from __future__ import annotations
import json, math, os, time
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
OUT = f"{SW}/state/lab"
MIN_IS, MIN_OOS, MIN_EDGE, PF_IS, PF_OOS, WIN_DROP, STABLE = 30, 15, 5.0, 1.2, 1.1, 0.05, 0.6


def _attach(df, coin, needs, clean_dir):
    if "bnfund_h" in needs:
        try:
            b = pd.read_pickle(f"{clean_dir}/{coin}_bnfund.pkl") / 8
            idx = df.index + (df.index[1] - df.index[0])
            df = df.assign(bnfund_h=b.reindex(b.index.union(idx)).ffill().reindex(idx).values)
        except Exception:   # noqa: BLE001
            df = df.assign(bnfund_h=np.nan)
    return df


def trades(fn, tf, p, frames: dict, cost_of) -> pd.DataFrame:
    """Per-trade pnl after costs for one combo on a set of coin frames. cost_of(coin) -> (coin_key_for_run, slip_mult, extra)."""
    from zoo import evaluate as E
    from learn.journal import trades_of, price_args
    rows = []
    from lab.families import positions
    for c, df in frames.items():
        pos, df, _ = positions(fn, df, c, p); key, sm, ex = cost_of(c)          # p may carry sl: an ATR stop on top
        _, comp = E.BL.run(df, pos, key, slip_mult=sm, fee=0.0, extra_cost=ex)
        for t in trades_of(comp, df.index, **price_args(df)):                   # exact entry-to-exit ratio (a stopped bar's ret is the fill)
            rows.append(dict(coin=c, entry=t["entry"], decided=t["decided"], side=t["side"], pnl=t["pnl"], bars=t["bars"]))
    return pd.DataFrame(rows)


COND_DIMS = ("vol", "trend7", "day1", "fund", "oi4", "session", "cascade", "side")
COND_LABEL = {"vol": "변동성", "trend7": "7일 추세", "day1": "24시간 등락", "fund": "펀딩", "oi4": "4시간 OI", "session": "세션", "cascade": "캐스케이드", "side": "방향"}


def buckets_of(t: pd.DataFrame, frames: dict) -> pd.DataFrame:
    """Market buckets at each trade's decision bar (lib/learn/features), plus side."""
    from learn.features import frame_features
    t = t.copy()
    sd = np.where(t.side.values > 0, "long", "short") if len(t) else []
    for d in COND_DIMS: t[d] = "na"
    if not len(t): return t
    t["side"] = sd
    for c, g in t.groupby("coin"):
        ff = frame_features(frames[c])
        sub = ff.reindex(pd.DatetimeIndex(g.decided))
        for d in COND_DIMS[:-1]: t.loc[g.index, d] = sub[d].fillna("na").astype(str).values
    return t


def propose(t: pd.DataFrame, is_m: np.ndarray) -> tuple | None:
    """In-sample only: the bucket with the highest shrunk win rate, >= 3pp over the base, >= 30 trades. (dim, bucket, n_considered)."""
    ti = t[is_m]; w = (ti.pnl > 0).values
    if len(ti) < 60: return None
    base = w.mean(); best, n_c = None, 0
    for d in COND_DIMS:
        for b in pd.unique(ti[d].values):
            if b == "na": continue
            m = (ti[d].values == b); n = int(m.sum())
            if n < 30 or n > 0.9 * len(ti): continue
            n_c += 1; shr = (w[m].sum() + 20 * base) / (n + 20)
            if shr >= base + 0.03 and (best is None or shr > best[0]): best = (shr, d, str(b))
    return None if best is None else (best[1], best[2], max(n_c, 1))


def tstat_p(r: np.ndarray) -> float | None:
    if len(r) < 3 or r.std(ddof=1) == 0: return None
    t = r.mean() / (r.std(ddof=1) / math.sqrt(len(r)))
    return 0.5 * math.erfc(t / math.sqrt(2))          # one-sided, normal approximation


def run(key: str, refine: bool = False, holdout_frames: dict | None = None, condition: tuple | None = None) -> dict:
    """condition: (dim, bucket, buckets_considered) -> keep only those trades (a conditioned child of the family)."""
    from zoo import evaluate as E
    from learn import exits as X, xcoins as XC
    from lab.families import FAMILIES
    fn, tf, grid, grid2, needs, hyp = FAMILIES[key]; G = grid2 if refine else grid
    if condition: hyp = f"{hyp} · 조건: {COND_LABEL.get(condition[0], condition[0])} {condition[1]}일 때만"
    cond = (lambda t, fr: (lambda tb: t[(tb[condition[0]] == condition[1]).values] if len(t) else t)(buckets_of(t, fr))) if condition else (lambda t, fr: t)
    base = {c: _attach(E.BL.load(c, tf), c, needs, E.BL.CLEAN) for c in E.BL.COINS}
    xc = {}
    for c in (json.load(open(f"{SW}/state/xcoins/verdict.json")).get("coins") if os.path.exists(f"{SW}/state/xcoins/verdict.json") else []):
        try: xc[c] = _attach(XC.load(c, tf), c, needs, XC.OUT)
        except Exception: pass   # noqa: BLE001
    base_cost = lambda c: (c, E.slip_mult("lighter", c), 0.0)
    xc_cost = lambda c: ("BTC", 0.0, XC.cost_side(c) or 5e-4)
    tried, at = [], str(pd.Timestamp.now("UTC"))
    os.makedirs(OUT, exist_ok=True)
    with open(f"{OUT}/trials.jsonl", "a") as fh:
        for p in G:
            t = cond(trades(fn, tf, p, base, base_cost), base)
            if not len(t): tried.append(dict(p=p, is_=X.stats(np.array([])), ok=False)); continue
            is_m = (pd.DatetimeIndex(t.entry) < E.BL.SPLIT)
            s = X.stats(t.pnl.values[is_m]); ok = s["n"] >= MIN_IS and (s["mean_bp"] or -1) >= MIN_EDGE and X.loss_ok(s) and X.pf_ok(s, PF_IS)
            tried.append(dict(p=p, is_=s, ok=ok, t=t))
            fh.write(json.dumps(dict(at=at, family=key, refine=refine, params=p, is_=s, ok_is=ok), default=str) + "\n")
    good = [x for x in tried if x["ok"]]
    res = dict(at=at, family=key, hypothesis=hyp, tf=tf, refine=refine, grid_size=len(G),
               tried=[dict(params=x["p"], is_=x["is_"], ok_is=x["ok"]) for x in tried])
    res["condition"] = None if not condition else dict(dim=condition[0], bucket=condition[1], considered=condition[2])
    def _prop(x):
        if condition or x.get("t") is None or not len(x["t"]): return None
        tb = buckets_of(x["t"], base); pr = propose(tb, np.asarray(pd.DatetimeIndex(tb.entry) < E.BL.SPLIT))
        return None if not pr else dict(dim=pr[0], bucket=pr[1], considered=pr[2], label=f"{COND_LABEL.get(pr[0], pr[0])} {pr[1]}")
    if not good:
        best_any = max(tried, key=lambda x: (x["is_"].get("mean_bp") or -1e9))
        cum0 = []
        if best_any.get("t") is not None and len(best_any["t"]):
            ma = pd.Series(best_any["t"].pnl.values, index=pd.DatetimeIndex(best_any["t"].entry).strftime("%Y-%m")).groupby(level=0).agg(["size", "sum"])
            cum0 = [dict(month=m, n=int(x["size"]), cum_bp=round(float(c) * 1e4, 1)) for (m, x), c in zip(ma.iterrows(), ma["sum"].cumsum())]
        return dict(res, status="fail", stage="in_sample", params=best_any["p"], is_=best_any["is_"], proposal=_prop(best_any), cum=cum0, split=str(E.BL.SPLIT)[:7],
                    why="앞 구간에서 거래당 5bp·손실 ≤ 이익·PF 1.2를 함께 지키는 조합 없음")
    top = max(x["is_"]["win_lo"] for x in good)                  # owner: win rate first, then cumulative profit (sum), then per risk
    b = max([x for x in good if x["is_"]["win_lo"] >= top - 0.02], key=lambda x: (x["is_"]["sum_bp"], x["is_"]["ev_per_risk"] or 0))
    t = b["t"]; is_m = np.asarray(pd.DatetimeIndex(t.entry) < E.BL.SPLIT); r = t.pnl.values
    so = X.stats(r[~is_m]); pv = tstat_p(r[~is_m]); alpha = 0.05 / (len(G) * (condition[2] if condition else 1))
    mall = pd.Series(r, index=pd.DatetimeIndex(t.entry).strftime("%Y-%m")).groupby(level=0).agg(["size", "mean", "sum"])
    cum = [dict(month=m, n=int(x["size"]), cum_bp=round(float(c) * 1e4, 1)) for (m, x), c in zip(mall.iterrows(), mall["sum"].cumsum())]
    mon = mall[mall["size"] >= 5]
    share = float((mon["mean"] > 0).mean()) if len(mon) else 0.0
    tx = cond(trades(fn, tf, b["p"], xc, xc_cost), xc) if xc else pd.DataFrame()
    sx = X.stats(tx.pnl.values) if len(tx) else X.stats(np.array([]))
    sh, h_note = None, None
    if holdout_frames is not None:
        hfr = holdout_frames(tf) if callable(holdout_frames) else holdout_frames   # fetched only when a combo got this far
        hf = {c: d for c, d in (hfr.get(tf) or {}).items()}
        miss = [n for n in needs if any(n not in d.columns for d in hf.values())] if hf else ["frames"]
        if miss: h_note = f"holdout 데이터에 {', '.join(miss)} 없음"
        else:
            from zoo import holdout as HO
            from lab import families as FA                         # context families compare with the same dataset's closes
            FA.CONTEXT[tf] = pd.DataFrame({c: d.close for c, d in hf.items()})
            FA.CONTEXT_OI[tf] = pd.DataFrame({c: d.oi for c, d in hf.items() if "oi" in d})
            try: th = cond(trades(fn, tf, b["p"], hf, base_cost), hf)
            finally: FA.CONTEXT.pop(tf, None); FA.CONTEXT_OI.pop(tf, None)
            th = th[pd.DatetimeIndex(th.entry) >= HO.START] if len(th) else th
            sh = X.stats(th.pnl.values) if len(th) else X.stats(np.array([]))
    ck = [dict(name="뒤 구간 표본", value=so["n"], need=f">= {MIN_OOS}", ok=so["n"] >= MIN_OOS),
          dict(name="뒤 구간 거래당", value=so["mean_bp"], need=f">= {MIN_EDGE}bp", ok=(so["mean_bp"] or -1) >= MIN_EDGE),
          dict(name="뒤 구간 손실 ≤ 이익", value=f"{so['avg_loss_bp']} / {so['avg_win_bp']}", need="손실 ≤ 이익", ok=X.loss_ok(so)),
          dict(name="뒤 구간 PF", value=so["pf"], need=f">= {PF_OOS}", ok=X.pf_ok(so, PF_OOS) if so["n"] else False),
          dict(name="승률 유지", value=f"{so['win']} vs 앞 {b['is_']['win']}", need=f"앞보다 {WIN_DROP:.0%}p 이상 안 떨어짐", ok=so["n"] > 0 and so["win"] >= b["is_"]["win"] - WIN_DROP),
          dict(name="우연 아님", value=None if pv is None else round(pv, 4), need=f"p < {alpha:.5f} (조합 {len(G)}개{' x 조건 후보 ' + str(condition[2]) + '개' if condition else ''} 보정)", ok=pv is not None and pv < alpha),
          dict(name="월별 이익", value=f"{share:.0%} ({len(mon)}개월)", need=f">= {STABLE:.0%}", ok=share >= STABLE and len(mon) >= 4),
          dict(name="다른 코인 15개", value=f"{sx['n']}건 {sx['mean_bp']}bp · 손실 {sx['avg_loss_bp']} / 이익 {sx['avg_win_bp']}", need="거래당 > 0, 손실 ≤ 이익",
               ok=sx["n"] >= MIN_OOS and (sx["mean_bp"] or -1) > 0 and X.loss_ok(sx))]
    h_ok = None
    if sh is not None and sh["n"] >= 10:
        h_ok = (sh["mean_bp"] or -1) > 0 and X.loss_ok(sh)
        ck.append(dict(name="10월 holdout", value=f"{sh['n']}건 {sh['mean_bp']}bp · 손실 {sh['avg_loss_bp']} / 이익 {sh['avg_win_bp']}", need="거래당 > 0, 손실 ≤ 이익", ok=h_ok))
    other_ok = all(c["ok"] for c in ck)
    status = "candidate" if other_ok and h_ok else "hold" if other_ok and h_ok is None else "fail"
    att = None
    try:                                                         # where the out-of-sample money came from (coin, side, session, month)
        from learn.dossier import attribution
        d = t[~is_m].copy(); d["win"] = (d.pnl > 0).astype(int); d["side_lbl"] = np.where(d.side > 0, "long", "short")
        h_ = pd.DatetimeIndex(d.entry).hour; d["f_session"] = np.select([h_ < 8, h_ < 13, h_ < 21], ["asia", "europe", "us"], "late")
        att = attribution(d)
    except Exception: pass   # noqa: BLE001
    return dict(res, status=status, stage="validated" if status != "fail" else "out_of_sample", params=b["p"], is_=b["is_"], oos=so, other=sx, holdout=sh, attribution=att,
                cum=cum, split=str(E.BL.SPLIT)[:7],
                proposal=_prop(b) if status == "fail" else None,
                holdout_note=h_note or (None if sh is None or sh["n"] >= 10 else f"holdout {sh['n']}건 < 10건"), checks=ck,
                monthly=mon.round(5).reset_index().to_dict("records"),
                why=" · ".join(f"{c['name']} {c['value']} (기준 {c['need']})" for c in ck if not c["ok"]) or ("검사 모두 통과" if status == "candidate" else "holdout 판정 보류"))
