import sys, runpy, numpy as np, pandas as pd
sys.argv = [sys.argv[0]] + sys.argv[1:]
src = open(sys.argv[1] + '/xsec.py').read().split('rows = []')[0]
g = {}; exec(compile(src, 'xsec', 'exec'), g)
run, FACT, idx, tstat = g['run'], g['FACT'], g['idx'], g['tstat']
import types
for name in ['RREV4', 'REV4', 'REV1']:
    res = []
    for off in range(24):
        # shift start by off hours
        g2 = dict(g); 
        def runoff(fac, H, off=off):
            out = []; w_old = pd.Series(dtype=float); P, V, S, F, zf = g['P'], g['V'], g['S'], g['F'], g['zero_frac']
            for i in range(80 + off, len(idx) - H, H):
                sig = fac.iloc[i]
                ok = (V.iloc[i] >= g['MINVOL']) & (zf.iloc[i] < 0.3) & P.iloc[i].notna() & P.iloc[i + H].notna() & sig.notna()
                sp = S.iloc[i]; ok &= (sp.isna() | (sp <= 10)); sig = sig[ok]
                if len(sig) < 15: continue
                q = max(3, int(len(sig) * 0.2)); rk = sig.sort_values(); lo, hi = rk.index[:q], rk.index[-q:]
                w = pd.Series(0.0, index=sig.index); w[hi] = 0.5 / q; w[lo] = -0.5 / q
                pr = P.iloc[i + H][w.index] / P.iloc[i][w.index] - 1; fu = F.iloc[i + 1:i + H + 1][w.index].sum()
                gr = float((w * (pr - fu)).sum()); allc = w.index.union(w_old.index)
                tu = float((w.reindex(allc, fill_value=0) - w_old.reindex(allc, fill_value=0)).abs().sum())
                out.append((idx[i], gr * 1e4, gr * 1e4 - tu * g['RT'] / 2)); w_old = w
            return pd.DataFrame(out, columns=['t', 'gross', 'net'])
        r = runoff(FACT[name], 24)
        res.append((off, round(r.net.mean(), 1), round(tstat(r.net), 2)))
    nets = [x[1] for x in res]
    print(name, 'H24 phases: mean net', round(np.mean(nets), 1), 'pos', sum(1 for x in nets if x > 0), '/24 min', min(nets), 'max', max(nets))
    print('  ', res)
