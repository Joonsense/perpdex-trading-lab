import sys, numpy as np, pandas as pd
src = open(sys.argv[1] + '/xsec.py').read().split('rows = []')[0]
g = {}; exec(compile(src, 'xsec', 'exec'), g)
P, V, S, F, zf, idx, RT, MINVOL, FACT, tstat, SPLIT = (g[k] for k in ['P','V','S','F','zero_frac','idx','RT','MINVOL','FACT','tstat','SPLIT'])
def runoff(fac, H, off):
    out = []; w_old = pd.Series(dtype=float)
    for i in range(80 + off, len(idx) - H, H):
        sig = fac.iloc[i]
        ok = (V.iloc[i] >= MINVOL) & (zf.iloc[i] < 0.3) & P.iloc[i].notna() & P.iloc[i + H].notna() & sig.notna()
        sp = S.iloc[i]; ok &= (sp.isna() | (sp <= 10)); sig = sig[ok]
        if len(sig) < 15: continue
        q = max(3, int(len(sig) * 0.2)); rk = sig.sort_values(); lo, hi = rk.index[:q], rk.index[-q:]
        w = pd.Series(0.0, index=sig.index); w[hi] = 0.5 / q; w[lo] = -0.5 / q
        pr = P.iloc[i + H][w.index] / P.iloc[i][w.index] - 1; fu = F.iloc[i + 1:i + H + 1][w.index].sum()
        gr = float((w * (pr - fu)).sum()); allc = w.index.union(w_old.index)
        tu = float((w.reindex(allc, fill_value=0) - w_old.reindex(allc, fill_value=0)).abs().sum())
        out.append((idx[i], gr * 1e4, gr * 1e4 - tu * RT / 2)); w_old = w
    return pd.DataFrame(out, columns=['t', 'gross', 'net'])
rows = []
for name, fac in FACT.items():
    for H in [4, 8, 24]:
        res = [runoff(fac, H, o) for o in range(H)]
        nets = [r.net.mean() for r in res]
        # phase-averaged series: per period average over phases aligned by calendar day
        allr = pd.concat(res); allr['d'] = (allr.t // 86400)
        day = allr.groupby('d').net.mean() * (24 / H)   # bp per day at gross 1
        a, b = day[day.index * 86400 < SPLIT], day[day.index * 86400 >= SPLIT]
        rows.append(dict(cell=f'{name} H{H}', ph_pos=f'{sum(x > 0 for x in nets)}/{H}', net_ph=round(np.mean(nets), 1),
                         gross_ph=round(np.mean([r.gross.mean() for r in res]), 1), day_bp=round(day.mean(), 1),
                         day_t=round(tstat(day), 2), disc_t=round(tstat(a), 2), hold_t=round(tstat(b), 2), days=len(day)))
pd.set_option('display.width', 200)
print(f'venue={sys.argv[2]} RT={RT}'); print(pd.DataFrame(rows).to_string(index=False))
