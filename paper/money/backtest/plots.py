"""Equity curve PNGs + trade-level stats for shortlist/watchlist."""
import json, numpy as np, pandas as pd
import matplotlib; matplotlib.use("Agg"); import matplotlib.pyplot as plt
from lib import COINS, START, END, SPLIT, load, run, trades_from
from strategies import STRATS
from run_backtest import OUT
summ = pd.read_csv(OUT + "/summary.csv").set_index("strategy")
curves = pd.read_pickle(OUT + "/curves.pkl")
PLOT = {"Liquidation-cascade fade": "liq_fade", "OI+funding squeeze": "oi_squeeze", "Session breakout (Asia range)": "session_breakout"}
stats = {}
for s, fn_name in PLOT.items():
    fn, tf, _ = STRATS[s]; p = json.loads(summ.loc[s, "params"]); t = p.pop("_tf", tf)
    fig, ax = plt.subplots(2, 1, figsize=(11, 7), sharex=True, gridspec_kw=dict(height_ratios=[2, 1]))
    port = (1 + curves[s].dropna()).cumprod(); ax[0].plot(port.index, port.values, color="k", lw=2, label="Basket (1/6 each, 1x)")
    alltr = {"is": [], "oos": []}
    for c in COINS:
        df = load(c, t); pos = fn(df, c, **p); net, comp = run(df, pos, c)
        ax[0].plot(net.index, (1 + net).cumprod().values, lw=0.8, alpha=0.6, label=c)
        alltr["is"].append(trades_from(comp[comp.index < SPLIT])); alltr["oos"].append(trades_from(comp[comp.index >= SPLIT]))
    for a in ax: a.axvline(SPLIT, color="r", ls="--")
    ax[0].set_title(f"{s} {p} tf={t} | net of HL taker 4.5bp + slip + funding | red = OOS start"); ax[0].legend(ncol=4, fontsize=8); ax[0].grid(alpha=.3)
    dd = port / port.cummax() - 1; ax[1].fill_between(dd.index, dd.values, 0, color="tab:red", alpha=.4); ax[1].set_ylabel("Basket DD"); ax[1].grid(alpha=.3)
    fig.tight_layout(); fig.savefig(f"{OUT}/png/equity_{fn_name}.png", dpi=110); plt.close(fig)
    st = {}
    for k, v in alltr.items():
        v = np.concatenate(v)
        srt = np.sort(v)[::-1]
        st[k] = dict(n=len(v), mean_bps=float(v.mean() * 1e4), t_stat=float(v.mean() / (v.std(ddof=1) / np.sqrt(len(v)))) if len(v) > 2 else None,
                     top3_share=float(srt[:3].sum() / v.sum()) if v.sum() > 0 else None)
    stats[s] = st
json.dump(stats, open(OUT + "/trade_stats.json", "w"), indent=1); print(json.dumps(stats, indent=1))
# overview: all strategies, chosen params, full period
fig, ax = plt.subplots(figsize=(12, 7)); ax.set_prop_cycle(color=plt.cm.tab20.colors[:14])
for s in curves: cs = curves[s].dropna(); ax.plot(cs.index, (1 + cs).cumprod().values, lw=1.2 if s in PLOT else 0.7, label=s)
ax.axvline(SPLIT, color="r", ls="--"); ax.set_yscale("log"); ax.grid(alpha=.3); ax.legend(fontsize=7, ncol=2)
ax.set_title("All 14 strategies (IS-tuned params), net of costs, equal-weight 6 coins; red = OOS start")
fig.tight_layout(); fig.savefig(f"{OUT}/png/all_strategies.png", dpi=110)
