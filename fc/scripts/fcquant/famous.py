"""fm-1: famous strategies, textbook params, max hold 24h, 30 Binance USDT perps, 3y hourly (pre-registered 2026-12-15).
Each strategy -> per coin position in {-1,0,1}, decided on bar close, earns next bar return minus funding paid.
Portfolio = equal weight across coins live at that hour (gross 1). Cost per unit position change = RT/2.
Years: Y1 = oldest 12 months, Y2 = middle, Y3 = last 12 months (holdout). Pass = Y3 net > 0 with t >= 2 and Y1, Y2 net > 0.
Composite = sign of the mean vote of all base strategies when |mean| >= 0.3, same 24h max hold.
"""
import sys, glob, os, numpy as np, pandas as pd
D = sys.argv[1]; RTS = [float(x) for x in sys.argv[2].split(',')]

def load():
    C, Fd, TB, QV = {}, {}, {}, {}
    for f in sorted(glob.glob(f'{D}/*_1h.csv')):
        c = os.path.basename(f).split('_')[0]
        k = pd.read_csv(f); k.index = pd.to_datetime(k.t, unit='ms', utc=True)
        C[c] = k[['o', 'h', 'l', 'c']]; TB[c] = k.tbqv / k.qv.replace(0, np.nan); QV[c] = k.qv
        fr = pd.read_csv(f'{D}/{c}_fund.csv'); fr.index = pd.to_datetime(fr.fundingTime, unit='ms', utc=True).dt.floor('h')
        Fd[c] = fr.fundingRate.groupby(level=0).sum()
    return C, Fd, TB, QV

def rsi(c, n):
    d = c.diff(); up = d.clip(lower=0).ewm(alpha=1 / n, adjust=False).mean(); dn = (-d.clip(upper=0)).ewm(alpha=1 / n, adjust=False).mean()
    return 100 - 100 / (1 + up / dn.replace(0, np.nan))

def atr(k, n):
    tr = pd.concat([k.h - k.l, (k.h - k.c.shift()).abs(), (k.l - k.c.shift()).abs()], axis=1).max(axis=1)
    return tr.ewm(alpha=1 / n, adjust=False).mean()

def supertrend_dir(k, n=10, m=3.0):
    a = atr(k, n).values; hl2 = ((k.h + k.l) / 2).values; c = k.c.values
    ub = hl2 + m * a; lb = hl2 - m * a; d = np.ones(len(c)); fu, fl = ub.copy(), lb.copy()
    for i in range(1, len(c)):
        fu[i] = ub[i] if (ub[i] < fu[i - 1] or c[i - 1] > fu[i - 1]) else fu[i - 1]
        fl[i] = lb[i] if (lb[i] > fl[i - 1] or c[i - 1] < fl[i - 1]) else fl[i - 1]
        d[i] = 1 if c[i] > fu[i - 1] else (-1 if c[i] < fl[i - 1] else d[i - 1])
    return pd.Series(d, index=k.index)

def machine(entry, exit_long, exit_short, maxh=24):
    """entry: +1/-1/0 per bar. exits: bool per bar. Position held at most maxh bars, then flat until a fresh entry."""
    e = entry.fillna(0).values; xl = exit_long.fillna(False).values; xs = exit_short.fillna(False).values
    pos = np.zeros(len(e)); p = 0; h = 0
    for i in range(len(e)):
        if p != 0:
            h += 1
            if h >= maxh or (p > 0 and xl[i]) or (p < 0 and xs[i]): p = 0; h = 0
        if p == 0 and e[i] != 0 and (i == 0 or e[i - 1] != e[i] or True):
            if not (h == 0 and i > 0 and pos[i - 1] == e[i]):  # no instant re-entry on the bar we time-stopped in same direction
                p = e[i]; h = 0
        pos[i] = p
    return pd.Series(pos, index=entry.index)

def strategies(k, tb, fund):
    c = k.c; out = {}
    # 1 Turtle/Donchian 20 breakout, exit on 10 bar opposite channel
    hi20, lo20 = k.h.rolling(20).max().shift(), k.l.rolling(20).min().shift()
    hi10, lo10 = k.h.rolling(10).max().shift(), k.l.rolling(10).min().shift()
    out['donchian20'] = machine(pd.Series(np.where(c > hi20, 1, np.where(c < lo20, -1, 0)), c.index), c < lo10, c > hi10)
    # 2 MA cross 20/60: enter on cross, exit on reverse cross
    m20, m60 = c.rolling(20).mean(), c.rolling(60).mean(); up = (m20 > m60)
    cr = pd.Series(np.where(up & ~up.shift(fill_value=False), 1, np.where(~up & up.shift(fill_value=False), -1, 0)), c.index)
    out['ma20_60'] = machine(cr, ~up, up)
    # 3 Connors RSI(2) with 200 MA filter, exit RSI crosses 50
    r2, m200 = rsi(c, 2), c.rolling(200).mean()
    out['rsi2_connors'] = machine(pd.Series(np.where((r2 < 10) & (c > m200), 1, np.where((r2 > 90) & (c < m200), -1, 0)), c.index), r2 > 50, r2 < 50)
    # 4 Bollinger 20,2 reversion to mid
    mid, sd = c.rolling(20).mean(), c.rolling(20).std()
    out['boll_rev'] = machine(pd.Series(np.where(c < mid - 2 * sd, 1, np.where(c > mid + 2 * sd, -1, 0)), c.index), c >= mid, c <= mid)
    # 5 MACD 12/26/9 cross
    macd = c.ewm(span=12, adjust=False).mean() - c.ewm(span=26, adjust=False).mean(); sig = macd.ewm(span=9, adjust=False).mean(); a = macd > sig
    out['macd'] = machine(pd.Series(np.where(a & ~a.shift(fill_value=False), 1, np.where(~a & a.shift(fill_value=False), -1, 0)), c.index), ~a, a)
    # 6 Supertrend 10,3 flips
    st = supertrend_dir(k); fl = st != st.shift()
    out['supertrend'] = machine(pd.Series(np.where(fl, st, 0), c.index), st < 0, st > 0)
    # 7 Time series momentum: sign of 24h return, re-decided every bar, 24h max hold
    r24 = c / c.shift(24) - 1
    out['tsmom24'] = machine(np.sign(r24), r24 < 0, r24 > 0)
    # 8 Taker flow breakout: taker buy share z > 2 with up bar -> long, z < -2 with down bar -> short, exit after hold
    z = (tb - tb.rolling(168).mean()) / tb.rolling(168).std(); bar = c.diff()
    out['flow_brk'] = machine(pd.Series(np.where((z > 2) & (bar > 0), 1, np.where((z < -2) & (bar < 0), -1, 0)), c.index), z < 0, z > 0)
    # 9 Funding extreme contrarian: 8h funding above trailing 30d 95th pct -> short, below 5th -> long
    f = fund.reindex(c.index).ffill(limit=8).fillna(0)
    p95, p05 = f.rolling(720).quantile(0.95), f.rolling(720).quantile(0.05)
    out['fund_contra'] = machine(pd.Series(np.where((f > p95) & (f > 0), -1, np.where((f < p05) & (f < 0), 1, 0)), c.index),
                                 pd.Series(False, c.index), pd.Series(False, c.index))
    # 10 Volatility breakout (Larry Williams style on 24h range): close > open24 + 0.5*range24 -> long
    o24 = c.shift(24); rng = (k.h.rolling(24).max() - k.l.rolling(24).min()).shift()
    out['vol_brk'] = machine(pd.Series(np.where(c > o24 + 0.5 * rng, 1, np.where(c < o24 - 0.5 * rng, -1, 0)), c.index), c < o24, c > o24)
    vote = pd.concat(out.values(), axis=1).mean(axis=1)
    out['COMPOSITE'] = machine(pd.Series(np.where(vote >= 0.3, 1, np.where(vote <= -0.3, -1, 0)), c.index), vote < 0, vote > 0)
    return out

def main():
    C, Fd, TB, QV = load()
    ret, pos_all, fund_all = {}, {}, {}
    for c, k in C.items():
        r = k.c.pct_change()
        f = Fd[c].reindex(k.index).fillna(0)          # funding charged at settlement hour
        s = strategies(k, TB[c], Fd[c])
        for name, p in s.items():
            pos_all.setdefault(name, {})[c] = p
        ret[c] = r; fund_all[c] = f
    R = pd.DataFrame(ret); Fu = pd.DataFrame(fund_all)
    end = R.index.max(); y3 = end - pd.Timedelta(days=365); y2 = y3 - pd.Timedelta(days=365)
    rows = []
    for name, pd_ in pos_all.items():
        Pm = pd.DataFrame(pd_).reindex(R.index)
        live = R.notna() & Pm.notna()
        n_live = live.sum(axis=1).replace(0, np.nan)
        w = Pm.where(live, 0).div(n_live, axis=0)                 # weight per coin at decision time
        pnl_g = (w.shift() * (R - Fu)).sum(axis=1)                # next bar return minus funding (long pays positive)
        turn = w.diff().abs().sum(axis=1)
        trades = int((Pm.diff().abs() > 0).sum().sum() / 2)
        for RT in RTS:
            pnl = pnl_g - turn * RT / 2 / 1e4
            day = pnl.resample('1D').sum()
            row = dict(strat=name, RT=RT, trades=trades, expo=round(float(w.abs().sum(axis=1).mean()), 2))
            for lab, a, b in [('Y1', None, y2), ('Y2', y2, y3), ('Y3', y3, None)]:
                d = day[(day.index >= a) if a is not None else slice(None)] if a is not None else day
                d = d[d.index < b] if b is not None else d
                if a is not None: d = d[d.index >= a]
                row[lab + '%'] = round(d.sum() * 100, 1)
                row[lab + '_t'] = round(d.mean() / d.std() * np.sqrt(len(d)), 2) if d.std() > 0 else 0
            row['PASS'] = row['Y3%'] > 0 and row['Y3_t'] >= 2 and row['Y1%'] > 0 and row['Y2%'] > 0
            rows.append(row)
    out = pd.DataFrame(rows)
    pd.set_option('display.width', 220)
    print('period', R.index.min().date(), '->', end.date(), 'coins', R.shape[1])
    print(out.sort_values(['RT', 'Y3%'], ascending=[True, False]).to_string(index=False))
    pd.to_pickle(dict(pos=pos_all, R=R, Fu=Fu), D + '/../fm1_cache.pkl')

main()
