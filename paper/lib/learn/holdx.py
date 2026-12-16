"""Holdout re-check of the adopted exit rules and entry filters, on data nothing was fitted on (2026-10-01 -> now:
Hyperliquid candles, Binance OI, HL funding; lib/zoo/holdout.py builds the frames). OBSERVATION / PAPER.

For every strategy with a validated exit rule (exits.json) or entry filter (entry_filters.json): the strategy re-run on the
holdout frames, its trades replayed on HL 15m bars exactly like lib/learn/exits.py (same conservative accounting), three ways:
  original   the strategy's own exit
  exit       the exit plans would use (exits.rule_for on the volatility bucket at entry)
  filtered   that exit, minus the trades the validated entry filter skips (cross-venue dimensions are 'na' here: the HL
             frames carry no Binance taker flow, so those rules never skip a holdout trade)
Verdict per strategy (n = holdout trades with a full path):
  insufficient  n < MIN_N: no verdict, the rule stays as validated in sample
  pass          the adopted version (filtered when a filter exists, else exit) makes money (mean > 0), at least as much as the
                original exit, with avg loss <= avg win: the only verdict that lets the score use it (scoring "adopted")
  better_but_losing  better than the original exit with avg loss <= avg win, but the mean is still <= 0: the rule / filter
                stays in use for plans (it loses less than the original), the score does not use it
  fail          otherwise: lib/learn/exits.rule_for and lib/learn/entry.blocked stop using that rule / filter
"""
from __future__ import annotations
import numpy as np, pandas as pd
from learn import exits as X, entry as N
from learn.features import frame_features, FEATURES
from learn.journal import trades_of

LIVE = False
MIN_N = 10


def trades(reg: dict, keys, fr: dict, start) -> pd.DataFrame:
    from zoo import evaluate as E
    rows = []
    for k in keys:
        s = reg.get(k)
        if not s or s["kind"] != "basket" or s["tf"] not in fr: continue
        for c, df in fr[s["tf"]].items():
            p = s["fn"](df, c, **s["params"]); extra = 0.0; d2 = df; price = not isinstance(p, tuple)
            if isinstance(p, tuple): p, (_, extra) = p; d2 = df.assign(ret=0.0)
            if c in E.BL.SLIPPAGE: _, comp = E.BL.run(d2, p, c, slip_mult=E.slip_mult("lighter", c), fee=E.VENUES["lighter"]["fee"], extra_cost=extra)
            else: _, comp = E.BL.run(d2, p, "BTC", slip_mult=0.0, fee=0.0, extra_cost=extra)   # extra coins: only the trade times are used here
            ff = frame_features(df)
            from learn.journal import price_args
            for t in trades_of(comp, df.index, **price_args(df, price)):
                if t["entry"] < start: continue
                snap = ff.loc[t["decided"]].to_dict() if t["decided"] in ff.index else {}
                rows.append(dict(strategy=k, coin=c, tf=s["tf"], entry=t["entry"], exit=t["exit"], decided=t["decided"], side=t["side"],
                                 **{f"f_{x}": snap.get(x, "na") for x in FEATURES}))
    j = pd.DataFrame(rows)
    if len(j):
        j["side_lbl"] = np.where(j.side > 0, "long", "short")
        for x in ("x_ofi15", "x_ofi1h", "x_fgap", "x_agree"): j[x] = "na"
    return j


def check(j: pd.DataFrame, fr15: dict, cost_side_of, exits: dict, filters: dict) -> dict:
    out = {}
    load = lambda c, tf: fr15[c]
    for k, g in j.groupby("strategy"):
        P = X.paths(g, load, 0.0)
        if len(P["e"]) == 0:
            out[k] = dict(status="insufficient", n=0, why="경로가 끝까지 있는 거래 없음"); continue
        rows = g.loc[P["idx"]]; P["cost"] = 2 * np.array([cost_side_of(c) for c in rows.coin.values])
        orig = X.original(P).astype(float); ext = orig.copy()
        rl = [X.rule_for(exits, k, v) for v in rows.f_vol.values]
        kf = lambda r: (r["tp"], r["sl"], r["T"], r["sig"], r.get("be"))
        for key in {kf(r) for r, _ in rl if r}:
            m = np.array([bool(r) and kf(r) == key for r, _ in rl]); ext[m] = X.evaluate(P, *key)[m]
        f = (filters or {}).get(k) or {}
        keep = N.mask(rows, [(r["dim"], r["bucket"]) for r in f.get("rules", [])], f.get("mode", "exclude")) if f.get("status") == "validated" else np.ones(len(rows), bool)
        so, se, sf = X.stats(orig), X.stats(ext), X.stats(ext[keep])
        adopted = sf if f.get("status") == "validated" else se
        n = adopted["n"]
        if n < MIN_N: st, why = "insufficient", f"holdout 거래 {n}건 < {MIN_N}건: 판정 보류"
        else:
            ok = (adopted["mean_bp"] if adopted["mean_bp"] is not None else -1e9) >= (so["mean_bp"] if so["mean_bp"] is not None else 0) and X.loss_ok(adopted)
            st = ("pass" if adopted["mean_bp"] > 0 else "better_but_losing") if ok else "fail"
            why = ("holdout 통과" if st == "pass" else f"원래 청산보다 낫지만 거래당 {adopted['mean_bp']}bp (아직 손실): 점수에는 안 씀") if ok else " · ".join(m for m, bad in (
                (f"거래당 {adopted['mean_bp']}bp < 원래 청산 {so['mean_bp']}bp", (adopted["mean_bp"] or -1e9) < (so["mean_bp"] or 0)),
                (f"평균 손실 {adopted['avg_loss_bp']} > 평균 이익 {adopted['avg_win_bp']}bp", not X.loss_ok(adopted))) if bad)
        out[k] = dict(status=st, n=n, why=why, original=so, exit=se, filtered=sf if f.get("status") == "validated" else None,
                      has_exit=any(r for r, _ in rl), has_filter=f.get("status") == "validated", first=str(rows.entry.min()), last=str(rows.entry.max()))
    return out


def scope(exits: dict, filters: dict) -> list:
    ks = {k for k, v in (exits or {}).items() if v.get("status") == "validated" or any(b.get("status") == "validated" for b in (v.get("by_vol") or {}).values())}
    return sorted(ks | {k for k, v in (filters or {}).items() if v.get("status") == "validated"})
