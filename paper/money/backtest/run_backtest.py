"""Run all strategies: tune on first 70% (in-sample) by portfolio Sharpe, report last 30% out-of-sample as headline."""
import json, os, time, numpy as np, pandas as pd
import matplotlib; matplotlib.use("Agg"); import matplotlib.pyplot as plt
from lib import COINS, START, END, SPLIT, load, run, trades_from, metrics
from strategies import STRATS
OUT = os.path.dirname(os.path.abspath(__file__)) + "/results"; os.makedirs(OUT + "/png", exist_ok=True)

def evaluate(fn, tf, params, slip_mult=1.0, coins=COINS):
    params = dict(params); tf = params.pop("_tf", tf)
    per = {}
    for c in coins:
        df = load(c, tf); pos = fn(df, c, **params); extra = 0.0
        if isinstance(pos, tuple):
            pos, (_, extra) = pos; df = df.assign(ret=0.0)
        net, comp = run(df, pos, c, slip_mult=slip_mult, extra_cost=extra)
        per[c] = (net, comp)
    out = {}
    for name, (a, b) in {"is": (START, SPLIT), "oos": (SPLIT, END), "full": (START, END)}.items():
        R = pd.concat([per[c][0][(per[c][0].index >= a) & (per[c][0].index < b)].rename(c) for c in coins], axis=1).fillna(0)
        tr = np.concatenate([trades_from(per[c][1][(per[c][1].index >= a) & (per[c][1].index < b)]) for c in coins])
        out[name] = metrics(R.mean(axis=1), tr); out[name + "_ret"] = R.mean(axis=1)
        out[name + "_coin"] = {c: float((1 + R[c]).prod() - 1) for c in coins}
    return out

def main():
    t0 = time.time(); rows = []; curves = {}
    for sname, (fn, tf, grid) in STRATS.items():
        res = []
        for p in grid:
            r = evaluate(fn, tf, p); res.append((p, r))
        best_p, best = max(res, key=lambda x: x[1]["is"]["sharpe"])
        frac_pos = np.mean([r["oos"]["net"] > 0 for _, r in res])
        slip2 = evaluate(fn, tf, best_p, slip_mult=2.0)["oos"]
        rows.append(dict(strategy=sname, params=json.dumps(best_p), grid=len(grid), oos_grid_pos=frac_pos,
                         **{f"is_{k}": v for k, v in best["is"].items()},
                         **{f"oos_{k}": v for k, v in best["oos"].items()},
                         oos_net_2xslip=slip2["net"], oos_sharpe_2xslip=slip2["sharpe"],
                         **{f"oos_coin_{c}": v for c, v in best["oos_coin"].items()}))
        curves[sname] = best["full_ret"]
        print(f"{sname:38s} {best_p}  IS sh {best['is']['sharpe']:.2f} net {best['is']['net']:.1%} | OOS sh {best['oos']['sharpe']:.2f} net {best['oos']['net']:.1%} tr {best['oos']['trades']} | grid+ {frac_pos:.0%}  ({time.time()-t0:.0f}s)", flush=True)
    df = pd.DataFrame(rows); df.to_csv(OUT + "/summary.csv", index=False)
    pd.DataFrame(curves).to_pickle(OUT + "/curves.pkl")
    # benchmark: equal-weight buy & hold, 1x
    bh = {}
    for name, (a, b) in {"is": (START, SPLIT), "oos": (SPLIT, END)}.items():
        R = pd.concat([load(c, "1h").ret[(load(c, "1h").index >= a) & (load(c, "1h").index < b)].rename(c) for c in COINS], axis=1)
        bh[name] = metrics(R.mean(axis=1), np.array([]))
    json.dump({k: {kk: float(vv) for kk, vv in v.items() if not isinstance(vv, float) or np.isfinite(vv)} for k, v in bh.items()}, open(OUT + "/benchmark.json", "w"), indent=1)
    print("B&H", bh)

if __name__ == "__main__":
    main()
