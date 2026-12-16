"""xs-1: cross-sectional market-neutral factor test (pre-registered 2026-12-15, before first run).
Cells fixed here: 7 factors x 3 holds = 21. Long top 20% / short bottom 20%, gross 1, dollar neutral.
Pnl includes price + funding (pay when long positive funding). Cost = turnover x RT/2 (taker, measured).
Split: discovery = before 2026-11-20, holdout = from 2026-11-20. Pass = both halves net > 0,
holdout t >= 2, discovery t >= 2, holdout still > 0 without top 3 periods. No tuning after run.
"""
import sys, numpy as np, pandas as pd
SP = sys.argv[1]; VENUE = sys.argv[2]; RT = float(sys.argv[3])
MINVOL = float(sys.argv[4]) if len(sys.argv) > 4 else 2e6
SPLIT = pd.Timestamp('2026-11-20', tz='UTC').timestamp()
d = pd.read_csv(f'{SP}/vmh_{VENUE}.csv')
d = d.drop_duplicates(['t', 'c'])
P = d.pivot(index='t', columns='c', values='p').sort_index()
F = d.pivot(index='t', columns='c', values='f').reindex(P.index).fillna(0)
OI = d.pivot(index='t', columns='c', values='oi').reindex(P.index)
V = d.pivot(index='t', columns='c', values='v').reindex(P.index)
S = d.pivot(index='t', columns='c', values='s').reindex(P.index)
full = np.arange(P.index.min(), P.index.max() + 1, 3600)
P = P.reindex(full); F = F.reindex(full).fillna(0); OI = OI.reindex(full); V = V.reindex(full); S = S.reindex(full)
R = P.pct_change(fill_method=None)
# drop dead/closed-market coins: too many exact-zero hourly returns over past 72h
zero_frac = (R == 0).astype(float).rolling(72, min_periods=48).mean()
btc = R['BTC'] if 'BTC' in R else R.mean(axis=1)

def lagret(L): return P / P.shift(L) - 1
beta = R.rolling(72, min_periods=48).cov(btc).div(btc.rolling(72, min_periods=48).var(), axis=0)
resid4 = lagret(4) - beta.mul(P['BTC'] / P['BTC'].shift(4) - 1, axis=0)
FACT = {
    'REV1': -lagret(1), 'REV4': -lagret(4), 'REV24': -lagret(24), 'MOM72': lagret(72),
    'FUND': -F.rolling(8, min_periods=4).mean(),
    'OIFLOW': -(OI / OI.shift(24) - 1),
    'RREV4': -resid4,
}
HOLDS = [4, 8, 24]
idx = P.index.values

def run(fac, H):
    out = []; w_old = pd.Series(dtype=float)
    for i in range(80, len(idx) - H, H):
        t = idx[i]
        sig = fac.iloc[i]
        ok = (V.iloc[i] >= MINVOL) & (zero_frac.iloc[i] < 0.3) & P.iloc[i].notna() & P.iloc[i + H].notna() & sig.notna()
        sp = S.iloc[i]; ok &= (sp.isna() | (sp <= 10))
        sig = sig[ok]
        if len(sig) < 15: continue
        q = max(3, int(len(sig) * 0.2))
        rk = sig.sort_values()
        lo, hi = rk.index[:q], rk.index[-q:]
        w = pd.Series(0.0, index=sig.index); w[hi] = 0.5 / q; w[lo] = -0.5 / q
        px_ret = P.iloc[i + H][w.index] / P.iloc[i][w.index] - 1
        fund = F.iloc[i + 1:i + H + 1][w.index].sum()  # funding accrued over hold (per 1h rate)
        gross = float((w * (px_ret - fund)).sum())
        allc = w.index.union(w_old.index)
        turn = float((w.reindex(allc, fill_value=0) - w_old.reindex(allc, fill_value=0)).abs().sum())
        net = gross - turn * RT / 2 / 1e4
        out.append((t, gross * 1e4, net * 1e4, turn, len(sig)))
        w_old = w
    return pd.DataFrame(out, columns=['t', 'gross', 'net', 'turn', 'n'])

def tstat(x):
    x = np.asarray(x); return x.mean() / x.std(ddof=1) * np.sqrt(len(x)) if len(x) > 2 and x.std() > 0 else 0

rows = []
for name, fac in FACT.items():
    for H in HOLDS:
        r = run(fac, H)
        if r.empty: continue
        a, b = r[r.t < SPLIT], r[r.t >= SPLIT]
        bt = b.net.sort_values().values[:-3] if len(b) > 5 else b.net.values
        mon = r.assign(m=pd.to_datetime(r.t, unit='s').dt.strftime('%m')).groupby('m').net.sum().round(0).to_dict()
        rows.append(dict(cell=f'{name} H{H}', n=len(r), uni=int(r.n.median()), turn=round(r.turn.mean(), 2),
                         gross=round(r.gross.mean(), 1), net=round(r.net.mean(), 1), t_all=round(tstat(r.net), 2),
                         disc=round(a.net.mean(), 1), t_disc=round(tstat(a.net), 2),
                         hold=round(b.net.mean(), 1), t_hold=round(tstat(b.net), 2), hold_x3=round(bt.mean(), 1),
                         cum_pct=round(r.net.sum() / 100, 1), months=mon))
out = pd.DataFrame(rows)
out['PASS'] = (out.disc > 0) & (out.hold > 0) & (out.t_disc >= 2) & (out.t_hold >= 2) & (out.hold_x3 > 0)
pd.set_option('display.width', 250); pd.set_option('display.max_columns', 30); pd.set_option('display.max_colwidth', 60)
print(f'venue={VENUE} RT={RT}bp minvol={MINVOL:.0f} hours={len(idx)}')
print(out.to_string(index=False))
