"""Tune rotation rule (W, Hh, m) on the first 70% only (IS), funding sleeve alone, $10k. Pick by IS final equity."""
import json, itertools, pandas as pd, sim
D = sim.Data(); rows = []
for W, Hh, m in itertools.product([24, 72, 168, 336, 720], [72, 168, 336, 720], [1.0, 1.5, 2.0, 3.0]):
    r = sim.simulate(D, W=W, Hh=Hh, m=m, use_liq=False, end=sim.SPLIT); s = sim.stats(r)
    o = sim.stats(sim.simulate(D, W=W, Hh=Hh, m=m, use_liq=False, start=sim.SPLIT))
    rows.append(dict(W=W, Hh=Hh, m=m, is_ret=s["ret"], is_sharpe=s["sharpe"], is_rot=s["rotations"], is_fees=s["pnl_fees_funding"],
                     oos_ret=o["ret"], oos_sharpe=o["sharpe"], oos_rot=o["rotations"]))
df = pd.DataFrame(rows).sort_values("is_ret", ascending=False); df.to_csv("results/tune_grid.csv", index=False)
best = df.iloc[0][["W", "Hh", "m"]].to_dict(); best = dict(W=int(best["W"]), Hh=int(best["Hh"]), m=float(best["m"]))
json.dump(best, open("results/best_params.json", "w")); print(df.head(12).to_string()); print("BEST(IS)", best)
print("share of grid with OOS ret > lending-equivalent:", (df.oos_ret > 0).mean())
