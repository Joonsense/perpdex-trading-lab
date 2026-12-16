"""mc-1: HL 10 s bars (scalp/b10), does taker flow / big prints / short return predict the next 1, 5, 15 min mid move
by more than the quoted spread? Event = signal in the top or bottom 2% per coin (trailing quantile, no lookahead).
Gross = side * forward mid return. Cost to beat = full quoted spread (taker in and out, zero fee account)."""
import sys, glob, gzip, json, numpy as np, pandas as pd
D = sys.argv[1]
files = sorted(glob.glob(f'{D}/b10/*.jsonl.gz')) + sorted(glob.glob(f'{D}/b10/*.jsonl'))
rec = {}
for f in files:
    op = gzip.open if f.endswith('.gz') else open
    with op(f, 'rt') as fh:
        for l in fh:
            try: r = json.loads(l)
            except: continue
            t = r['t']
            for c, b in r['c'].items():
                rec.setdefault(c, []).append((t, b[3], b[4], b[5], b[6], b[8]))
rows = []
for c, a in rec.items():
    df = pd.DataFrame(a, columns=['t', 'mid', 'spr', 'buy', 'sell', 'big']).drop_duplicates('t').set_index('t').sort_index()
    if len(df) < 50000: continue
    df = df.reindex(np.arange(df.index[0], df.index[-1] + 10, 10)).ffill(limit=6)
    m = df.mid
    for W in [6, 30]:                         # 1 min, 5 min windows
        b = df.buy.rolling(W).sum(); s = df.sell.rolling(W).sum()
        imb = (b - s) / (b + s).replace(0, np.nan)
        rr = m / m.shift(W) - 1
        sigs = {f'imb{W}': imb, f'rev{W}': -rr, f'bigflow{W}': np.sign(b - s) * df.big.rolling(W).sum()}
        for name, sg in sigs.items():
            hi = sg.rolling(8640 * 2, min_periods=8640).quantile(0.98).shift(1)
            lo = sg.rolling(8640 * 2, min_periods=8640).quantile(0.02).shift(1)
            side = pd.Series(np.where(sg > hi, 1, np.where(sg < lo, -1, 0)), sg.index)
            ev = side[(side != 0) & (side.shift(1) == 0)]           # first bar of each episode
            for Hm, H in [(1, 6), (5, 30), (15, 90)]:
                fw = (m.shift(-H) / m - 1).reindex(ev.index)
                g = (ev * fw * 1e4).dropna()
                if len(g) < 30: continue
                rows.append(dict(coin=c, sig=name, H=Hm, n=len(g), gross=g.mean(), spr=df.spr.reindex(g.index).median(),
                                 days=len(set((g.index // 86400).tolist()))))
r = pd.DataFrame(rows)
r['net'] = r.gross - r.spr
agg = r.groupby(['sig', 'H']).apply(lambda x: pd.Series(dict(coins=len(x), n=int(x.n.sum()), gross=round(np.average(x.gross, weights=x.n), 2),
      spr=round(np.average(x.spr, weights=x.n), 2), net=round(np.average(x.net, weights=x.n), 2), coins_pos=int((x.net > 0).sum()))), include_groups=False)
pd.set_option('display.width', 200)
print('days', len(files)); print(agg.to_string())
top = r[r.n >= 100].sort_values('net', ascending=False).head(12)
print(top.round(2).to_string(index=False))
