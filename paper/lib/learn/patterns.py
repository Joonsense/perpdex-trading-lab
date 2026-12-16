"""Which market states a strategy loses in, learned on the in-sample part and kept only if it also helps out of sample.

For each strategy:
  base       win rate and mean PnL per trade (after costs) in-sample (IS) and out-of-sample (OOS)
  buckets    win rate per (feature, bucket) and per side, shrunk toward the strategy's base rate (k = 20 pseudo trades)
  filter     greedy, at most 3 excluded (feature, bucket) pairs, each must raise IS win rate without lowering IS total PnL;
             a bucket needs >= 30 IS trades, shrunk win rate >= 3pp under base and negative mean PnL
  validated  OOS: win rate up >= 1pp, OOS total PnL not lower, >= 40% of OOS trades kept. Only validated filters are used.
Win rate is the first goal, but never alone: a filter that wins more often while making less money is rejected.
"""
from __future__ import annotations
import numpy as np, pandas as pd
from learn.features import FEATURES

LIVE = False
K = 20; MIN_N = 30; MARGIN = 0.03; MAX_RULES = 3
DIMS = tuple(f"f_{k}" for k in FEATURES) + ("side_lbl",)


def stats(d: pd.DataFrame) -> dict:
    n = len(d)
    if not n: return dict(n=0, win=None, mean_bp=None, total=0.0, pf=None)
    g = d.pnl[d.pnl > 0].sum(); l = -d.pnl[d.pnl <= 0].sum()
    return dict(n=n, win=round(float(d.win.mean()), 4), mean_bp=round(float(d.pnl.mean()) * 1e4, 3), total=round(float(d.pnl.sum()), 5),
                pf=round(float(g / l), 3) if l > 0 else None)


def wilson_lo(w, n, z=1.64):
    if not n: return None
    p = w / n; d = 1 + z * z / n
    return (p + z * z / (2 * n) - z * np.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d


def mask(d, rules):
    m = np.ones(len(d), bool)
    for dim, b in rules: m &= (d[dim] != b).values
    return m


def fit_one(is_: pd.DataFrame, oos: pd.DataFrame) -> dict:
    base = float(is_.win.mean()) if len(is_) else 0.0
    table = []
    for dim in DIMS:
        for b, g in is_.groupby(dim):
            n = len(g); w = int(g.win.sum()); shr = (w + K * base) / (n + K)
            table.append(dict(dim=dim, bucket=b, n=n, win=round(w / n, 4), shrunk=round(shr, 4), mean_bp=round(float(g.pnl.mean()) * 1e4, 2)))
    cands = sorted([t for t in table if t["n"] >= MIN_N and t["shrunk"] <= base - MARGIN and t["mean_bp"] < 0], key=lambda t: t["shrunk"])
    rules = []; cur = stats(is_)
    for c in cands:
        if len(rules) >= MAX_RULES: break
        trial = rules + [(c["dim"], c["bucket"])]
        s = stats(is_[mask(is_, trial)])
        if s["n"] and s["win"] > (cur["win"] or 0) and s["total"] >= cur["total"]: rules, cur = trial, s
    o0 = stats(oos); o1 = stats(oos[mask(oos, rules)]) if rules else o0
    ok = bool(rules) and o0["n"] > 0 and o1["n"] >= 0.4 * o0["n"] and (o1["win"] or 0) >= (o0["win"] or 0) + 0.01 and o1["total"] >= o0["total"]
    return dict(base_is=stats(is_), base_oos=o0, filt_is=cur, filt_oos=o1, rules=[dict(dim=a, bucket=b) for a, b in rules], validated=ok,
                buckets=sorted(table, key=lambda t: (t["dim"], t["bucket"])),
                wilson_oos=round(wilson_lo(int(oos.win.sum()), len(oos)) or 0, 4) if len(oos) else None)


def fit(journal: pd.DataFrame, split) -> dict:
    out = {}
    for s, d in journal.groupby("strategy"):
        out[s] = fit_one(d[d.entry < split], d[d.entry >= split])
    return out
