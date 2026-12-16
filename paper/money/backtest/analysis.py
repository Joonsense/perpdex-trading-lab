"""Robustness: rolling walk-forward (6m train -> 1m test, re-tuned monthly), exposure, HL-vs-Binance data check, equity PNGs."""
import json, numpy as np, pandas as pd
import matplotlib; matplotlib.use("Agg"); import matplotlib.pyplot as plt
from lib import COINS, START, END, SPLIT, load, metrics
from strategies import STRATS
from run_backtest import evaluate, OUT

def sharpe(r):
    d = (1 + r).groupby(r.index.floor("D")).prod() - 1
    return d.mean() / d.std() * np.sqrt(365) if d.std() > 0 else -9

wf_rows = {}; full = {}
for s, (fn, tf, grid) in STRATS.items():
    rets = [evaluate(fn, tf, p)["full_ret"] for p in grid]
    full[s] = rets
    pieces = []
    for m in pd.date_range("2026-04-01", "2026-09-01", freq="MS", tz="UTC"):
        tr0, tr1, te1 = m - pd.DateOffset(months=6), m, m + pd.DateOffset(months=1)
        best = max(range(len(grid)), key=lambda i: sharpe(rets[i][(rets[i].index >= tr0) & (rets[i].index < tr1)]))
        pieces.append(rets[best][(rets[best].index >= m) & (rets[best].index < te1)])
    wf = pd.concat(pieces)
    mt = metrics(wf, np.array([]))
    wf_rows[s] = dict(wf_net=mt["net"], wf_sharpe=mt["sharpe"], wf_mdd=mt["mdd"])
    print(f"{s:38s} WF(Apr-Sep26) net {mt['net']:.1%} sharpe {mt['sharpe']:.2f} mdd {mt['mdd']:.1%}", flush=True)
pd.DataFrame(wf_rows).T.to_csv(OUT + "/walkforward.csv")

# exposure (avg fraction of time with an open position) for chosen params
summ = pd.read_csv(OUT + "/summary.csv")
exp = {}
for _, r in summ.iterrows():
    fn, tf, _ = STRATS[r.strategy]; p = json.loads(r.params); t = p.pop("_tf", tf)
    e = []
    for c in COINS:
        df = load(c, t); pos = fn(df, c, **p); pos = pos[0] if isinstance(pos, tuple) else pos
        pos = pd.Series(pos, index=df.index); e.append((pos[pos.index >= SPLIT] != 0).mean())
    exp[r.strategy] = float(np.mean(e))
json.dump(exp, open(OUT + "/exposure.json", "w"), indent=1)
print("exposure", exp)

# data check: Binance USDT-M vs Hyperliquid 1h close-to-close returns on overlap
chk = {}
for c in COINS:
    hl = pd.read_csv(f"data/hl/{c}_1h.csv", index_col=0, parse_dates=True).close.pct_change()
    bn = load(c, "1h").close.pct_change()
    j = pd.concat([hl, bn], axis=1, keys=["hl", "bn"]).dropna()
    chk[c] = dict(n=len(j), corr=float(j.corr().iloc[0, 1]), mean_abs_diff_bps=float((j.hl - j.bn).abs().mean() * 1e4))
json.dump(chk, open(OUT + "/data_check.json", "w"), indent=1); print(chk)
