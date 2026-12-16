"""Position-sizing study for the liq-fade bets (+ profit ratchet). Tune on IS (first 70%) only; report 12m + OOS; sensitivities; MC risk-of-ruin."""
import json, itertools, numpy as np, pandas as pd, sim
import matplotlib; matplotlib.use("Agg"); import matplotlib.pyplot as plt
D = sim.Data(); BP = json.load(open("results/best_params.json"))
def run(**kw): r = sim.simulate(D, **dict(BP, **kw)); return r, sim.stats(r)
def calmar(s): return s["ret"] / max(abs(s["mdd"]), 1e-4)
IS = dict(end=sim.SPLIT); OOS = dict(start=sim.SPLIT)
# ---------- tuning on IS ($10k, cross-checked at $2k) ----------
grid = []
for k, lock, ddc in itertools.product([0.5, 0.6, 0.7, 0.8], [0.0, 0.2, 0.3], [None, 0.05]):
    grid.append(("power", dict(sizing="power", k=k, lock=lock, dd_cut=ddc)))
for up, dn, mx, lock in itertools.product([0.1, 0.2], [0.25, 0.5], [1.5, 2.0], [0.0, 0.25]):
    grid.append(("anti_martingale", dict(sizing="anti_martingale", am_up=up, am_down=dn, am_max=mx, lock=lock)))
rows = []
for mode, kw in grid:
    s10 = run(capital=10_000, **IS, **kw)[1]; s2 = run(capital=2_000, **IS, **kw)[1]
    rows.append(dict(mode=mode, params=json.dumps(kw), is_ret_10k=s10["ret"], is_mdd_10k=s10["mdd"], is_sharpe_10k=s10["sharpe"], is_calmar_10k=calmar(s10),
                     is_ret_2k=s2["ret"], is_mdd_2k=s2["mdd"], is_calmar_2k=calmar(s2), is_pe_10k=s10["per_event_bps"]))
G = pd.DataFrame(rows); G["score"] = (G.is_calmar_10k + G.is_calmar_2k) / 2   # IS objective: mean Calmar at $2k & $10k
G.sort_values("score", ascending=False).to_csv("results/sizing_tune_IS.csv", index=False)
best = {m: json.loads(G[G["mode"] == m].sort_values("score", ascending=False).iloc[0].params) for m in ["power", "anti_martingale"]}
MODES = {"fixed_fraction (current)": dict(sizing="fixed_fraction"), "fixed_amount": dict(sizing="fixed_amount"),
         "power+ratchet (IS-tuned)": best["power"], "anti_martingale (IS-tuned)": best["anti_martingale"]}
json.dump(MODES, open("results/sizing_modes.json", "w"), indent=1)
print(G.sort_values("score", ascending=False).head(10)[["mode", "params", "is_ret_10k", "is_mdd_10k", "is_calmar_10k", "is_calmar_2k", "score"]].to_string())
ffis = [run(capital=c, **IS)[1] for c in (10_000, 2_000)]; print("fixed_fraction IS calmar", [round(calmar(s), 3) for s in ffis])
# ---------- comparison ----------
SC = {"base": {}, "fees x2": dict(fee_mult=2), "slippage x2": dict(slip_mult=2)}
cmp_rows = []; curves = {}
for (mn, kw), cap, (pn, per), (sn, sk) in itertools.product(MODES.items(), [2_000, 10_000], {"12m": {}, "OOS": OOS}.items(), SC.items()):
    r, s = run(capital=cap, **per, **kw, **sk)
    cmp_rows.append(dict(mode=mn, capital=cap, period=pn, scenario=sn, **s))
    if sn == "base": curves[(mn, cap, pn)] = r["eq"]
# ---------- MC risk of ruin: shuffle liq-trade outcomes (200 paths, 12m) ----------
mc = []
for (mn, kw), cap in itertools.product(MODES.items(), [2_000, 10_000]):
    res = [run(capital=cap, perm_seed=sd, **kw)[1] for sd in range(200)]
    f = np.array([x["final"] for x in res]) / cap; dd = np.array([x["mdd"] for x in res])
    mc.append(dict(mode=mn, capital=cap, p_dd_10=(dd < -0.10).mean(), p_dd_15=(dd < -0.15).mean(), p_dd_20=(dd < -0.20).mean(),
                   p_loss=(f < 1).mean(), p_below_lending=(f < 1.05).mean(), final_p5=np.percentile(f, 5), final_med=np.median(f), mdd_p95=np.percentile(dd, 5)))
C = pd.DataFrame(cmp_rows); M = pd.DataFrame(mc); C.to_csv("results/sizing_compare.csv", index=False); M.to_csv("results/sizing_mc_ruin.csv", index=False)
# ---------- PNGs ----------
fig, ax = plt.subplots(2, 2, figsize=(13, 8))
for j, cap in enumerate([2_000, 10_000]):
    for i, pn in enumerate(["12m", "OOS"]):
        for mn in MODES: e = curves[(mn, cap, pn)]; ax[i, j].plot(e.index, e / cap, label=mn, lw=1.2)
        ax[i, j].set_title(f"${cap:,} {pn}: equity / start by sizing mode", fontsize=10); ax[i, j].grid(alpha=.3)
        if pn == "12m": ax[i, j].axvline(sim.SPLIT, color="r", ls="--")
ax[0, 0].legend(fontsize=8); fig.tight_layout(); fig.savefig("png/sizing_equity.png", dpi=110); plt.close(fig)
fig, ax = plt.subplots(figsize=(10, 4))
for mn in MODES:
    e = curves[(mn, 10_000, "12m")]; dd = e / e.cummax() - 1; ax.plot(dd.index, dd * 100, label=mn, lw=1)
ax.set_title("$10k 12m drawdown % by sizing mode"); ax.grid(alpha=.3); ax.legend(fontsize=8); fig.tight_layout(); fig.savefig("png/sizing_drawdown_10k.png", dpi=110); plt.close(fig)
fig, ax = plt.subplots(figsize=(10, 4)); m10 = M[M.capital == 10_000]
x = np.arange(len(m10)); ax.bar(x - 0.2, m10.p_dd_10 * 100, 0.4, label="P(MDD > 10%)"); ax.bar(x + 0.2, m10.p_loss * 100, 0.4, label="P(final < start)")
ax.set_xticks(x); ax.set_xticklabels(m10["mode"], fontsize=8); ax.set_ylabel("%"); ax.set_title("$10k risk-of-ruin proxy (200 shuffled trade orders, 12m)"); ax.legend(); ax.grid(alpha=.3, axis="y")
fig.tight_layout(); fig.savefig("png/sizing_ruin_mc.png", dpi=110); plt.close(fig)
pd.set_option("display.width", 250)
print(C[["mode", "capital", "period", "scenario", "final", "ret", "per_event_bps", "liq_ev_eq_bps", "mdd", "sharpe", "worst_day", "locked", "liq_close", "skipped_min"]].round(4).to_string())
print(M.round(3).to_string())
