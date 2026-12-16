"""Run all experiments -> results/*.csv/json + png/*.png"""
import json, numpy as np, pandas as pd, sim
import matplotlib; matplotlib.use("Agg"); import matplotlib.pyplot as plt
D = sim.Data(); BP = json.load(open("results/best_params.json"))
CAPS = [500, 2_000, 10_000, 50_000]
L6 = pd.Timestamp("2026-04-01", tz="UTC")
PER = {"full_12m": (sim.START, sim.END), "IS_70%": (sim.START, sim.SPLIT), "OOS_30%": (sim.SPLIT, sim.END), "last_6m": (L6, sim.END)}
STATIC = ("BTC", "dydx", "hyperliquid")   # best single pair by IS mean spread (see tune notes)
def go(**kw): r = sim.simulate(D, **dict(BP, **kw)); return r, sim.stats(r)
rows = []; curves = {}
for cap in CAPS:
    for pn, (a, b) in PER.items():
        for name, kw in {"ENGINE (3 sleeves, rotation)": {}, "lending only 5%": dict(use_funding=False, use_liq=False),
                         "funding static pair + lending": dict(use_liq=False, fixed_pair=STATIC),
                         "funding rotation + lending": dict(use_liq=False), "liq fade + lending": dict(use_funding=False)}.items():
            r, s = go(capital=cap, start=a, end=b, **kw)
            rows.append(dict(capital=cap, period=pn, strategy=name, **s))
            if pn in ("full_12m", "OOS_30%") and name.startswith("ENGINE"): curves[(cap, pn)] = r
main = pd.DataFrame(rows); main.to_csv("results/main.csv", index=False)
# reinvest policy (event-count compounding mechanics)
rp = []
for cap in [500, 2_000, 10_000, 50_000]:
    for pol, band in [("every", 0), ("threshold", 0.02), ("threshold", 0.10), ("none", 0)]:
        r, s = go(capital=cap, reinvest=pol, reinvest_band=band, start=sim.SPLIT)
        rp.append(dict(capital=cap, policy=f"{pol}{'' if pol != 'threshold' else f' {band:.0%}'}", **s))
pd.DataFrame(rp).to_csv("results/reinvest_policy.csv", index=False)
# sensitivity (OOS and full)
sens = []
SC = {"base": {}, "fees x2": dict(fee_mult=2), "slippage x2": dict(slip_mult=2), "funding spreads 1/3": dict(fund_scale=1 / 3),
      "all three": dict(fee_mult=2, slip_mult=2, fund_scale=1 / 3)}
for cap in CAPS:
    for pn in ("full_12m", "OOS_30%"):
        a, b = PER[pn]
        for sn, kw in SC.items():
            r, s = go(capital=cap, start=a, end=b, **kw); sens.append(dict(capital=cap, period=pn, scenario=sn, **s))
            r2, s2 = go(capital=cap, start=a, end=b, use_funding=False, use_liq=False, **kw)
            sens[-1]["excess_vs_lending"] = s["ret"] - s2["ret"]
pd.DataFrame(sens).to_csv("results/sensitivity.csv", index=False)
# ---------- PNGs ----------
fig, ax = plt.subplots(2, 1, figsize=(11, 8))
for cap in CAPS:
    for k, pn in enumerate(["full_12m", "OOS_30%"]):
        e = curves[(cap, pn)]["eq"]; ax[k].plot(e.index, e / cap, label=f"${cap:,}")
for k, t in enumerate(["Full 12m (2025-10-01 ~ 2026-09-30 UTC) - red line = OOS start", "OOS only (last 30%, params tuned on first 70%)"]):
    ax[k].set_title(f"Event-count compounding engine: equity / start capital | {t}", fontsize=10); ax[k].grid(alpha=.3); ax[k].legend()
lend = (1.05) ** (np.arange(len(sim.HOURS)) / 8760); ax[0].plot(sim.HOURS, lend, "k--", lw=1, label="lending 5% only"); ax[0].legend()
ax[0].axvline(sim.SPLIT, color="r", ls="--"); fig.tight_layout(); fig.savefig("png/equity_by_capital.png", dpi=110); plt.close(fig)
r = curves[(10_000, "full_12m")]
fig, ax = plt.subplots(2, 1, figsize=(11, 7), sharex=True)
ax[0].stackplot(r["alloc"].index, r["alloc"].T.values, labels=r["alloc"].columns, alpha=.8); ax[0].legend(loc="upper left"); ax[0].set_title("$10k: capital per sleeve (dynamic allocation)")
dd = r["eq"] / r["eq"].cummax() - 1; ax[1].fill_between(dd.index, dd, 0, color="tab:red", alpha=.5); ax[1].set_title("Drawdown"); ax[1].axvline(sim.SPLIT, color="r", ls="--")
for a in ax: a.grid(alpha=.3)
fig.tight_layout(); fig.savefig("png/allocation_drawdown_10k.png", dpi=110); plt.close(fig)
S = pd.DataFrame(sens); s10 = S[(S.capital == 10_000) & (S.period == "OOS_30%")]
fig, ax = plt.subplots(figsize=(9, 4)); ax.bar(s10.scenario, s10.cagr * 100, color=["k", "tab:orange", "tab:orange", "tab:red", "tab:red"])
ax.axhline(5, color="b", ls="--", label="lending 5% APY"); ax.set_ylabel("OOS CAGR %"); ax.set_title("$10k OOS sensitivity"); ax.legend(); ax.grid(alpha=.3, axis="y")
fig.tight_layout(); fig.savefig("png/sensitivity_10k.png", dpi=110); plt.close(fig)
# sleeve curves on $10k full: cumulative pnl by sleeve (re-run per sleeve)
fig, ax = plt.subplots(figsize=(11, 4))
for name, kw in {"engine": {}, "funding rotation + lending": dict(use_liq=False), "funding static pair + lending": dict(use_liq=False, fixed_pair=STATIC),
                 "liq fade + lending": dict(use_funding=False), "lending only": dict(use_funding=False, use_liq=False)}.items():
    e = sim.simulate(D, **dict(BP, capital=10_000, **kw))["eq"]; ax.plot(e.index, e / 1e4, label=name)
ax.axvline(sim.SPLIT, color="r", ls="--"); ax.grid(alpha=.3); ax.legend(fontsize=8); ax.set_title("$10k full 12m: engine vs single sleeves (equity / start)")
fig.tight_layout(); fig.savefig("png/sleeves_10k.png", dpi=110); plt.close(fig)
print(main[main.strategy.str.startswith("ENGINE")][["capital", "period", "final", "ret", "cagr", "mdd", "sharpe", "payout_events", "per_event_bps", "rotations", "pnl_funding", "pnl_liq", "pnl_lending", "pnl_fees_funding", "pnl_fees_liq", "pnl_transfers"]].round(4).to_string())
print(main[(main.capital == 10_000)][["period", "strategy", "ret", "cagr", "mdd", "sharpe"]].round(4).to_string())
print(pd.DataFrame(rp)[["capital", "policy", "ret", "reinvest", "skipped_min", "pnl_fees_funding"]].round(4).to_string())
print(S[["capital", "period", "scenario", "cagr", "mdd", "sharpe", "excess_vs_lending"]].round(4).to_string())
