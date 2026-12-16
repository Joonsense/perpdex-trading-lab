import json, pandas as pd, numpy as np, sim
D = sim.Data(); BP = json.load(open("results/best_params.json")); rows = []
for name, kw in {"base": {}, "lev 3 per leg": dict(lev=3.0), "liq_frac 0.10": dict(liq_frac=0.10), "liq_frac 0.50": dict(liq_frac=0.50),
                 "lending 4%": dict(lend_apy=0.04), "transfer $3": dict(transfer_usd=3.0), "fast rotation W24/H72/m1 (not IS-best)": dict(W=24, Hh=72, m=1.0)}.items():
    for pn, (a, b) in {"full_12m": (sim.START, sim.END), "OOS_30%": (sim.SPLIT, sim.END)}.items():
        for cap in (2000, 10000):
            s = sim.stats(sim.simulate(D, **dict(BP, capital=cap, start=a, end=b, **{k: v for k, v in kw.items()})))
            rows.append(dict(variant=name, period=pn, capital=cap, **s))
df = pd.DataFrame(rows); df.to_csv("results/extras.csv", index=False)
print(df[["variant", "period", "capital", "ret", "cagr", "mdd", "sharpe", "payout_events", "rotations", "pnl_fees_funding", "pnl_fees_liq"]].round(4).to_string())
for apr in (0.05, 0.10, 0.20):
    print(apr, {n: round((1 + apr / n) ** n - 1, 5) for n in (1, 12, 365, 8760)})
