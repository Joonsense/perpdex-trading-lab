"""Event study on HL 1 minute bars (scalp/b1m, 11-01 onward, 32 coins).

Round 3 of the quant work (docs/fc-plan/14-event-round.md). Grid fixed before the run:
  E1 session: enter at a fixed UTC minute (00:00, 08:00, 13:30, 14:30, 20:00), follow or fade the
     move of the 15 min before, hold 15/30/60 min.
  E2 shock: 1 min |return| >= k x the coin's 24h median abs 1m return (k 6/10) with volume
     >= 5x median, follow or fade, hold 5/15/60 min.
  E3 flood: 5 min taker imbalance (buy-sell)/(buy+sell) >= 0.6 with notional >= 5x median,
     follow or fade, hold 5/15/60 min.
Entry at the next bar close (no look-ahead), one event per coin per hold window.
Cost: taker round trip + half spread at entry and exit from the bar's quoted spread.
  cost A = 6.89 bp (Lighter premium taker), cost B = 1.0 bp (Lighter zero-fee standard).
Pass (all must hold, cost A or B named): n >= 60, mean net > 0 in Nov and Dec separately,
  day-clustered t >= 3.0 (stricter than 2 because the grid has 5x2x3 + 2x2x3 + 2x3 = 48 cells).
"""
import json, math, os, sys, collections
import numpy as np

S = os.path.expanduser('~/.perpdex-lab/fcopp/scalp/b1m')
COST = {'A': 6.89, 'B': 1.0}


def load():
    rows = collections.defaultdict(list)
    for f in sorted(os.listdir(S)):
        for l in open(os.path.join(S, f)):
            d = json.loads(l)
            t = d['t']
            for c, v in d['c'].items():
                rows[c].append((t, v[3], v[4] or 0.0, v[5] or 0.0, v[6] or 0.0))
    out = {}
    for c, r in rows.items():
        r.sort()
        a = np.array(r, dtype=float)
        out[c] = a
    return out


def ttest_days(ev):
    by = collections.defaultdict(list)
    for day, x in ev:
        by[day].append(x)
    m = np.array([np.mean(v) for v in by.values()])
    if len(m) < 3 or m.std(ddof=1) == 0:
        return 0.0, len(m)
    return m.mean() / (m.std(ddof=1) / math.sqrt(len(m))), len(m)


def fwd(a, i, h):
    """net-free forward return in bp from close i to close i+h, plus half spreads in and out"""
    j = i + h
    if j >= len(a) or a[j, 0] - a[i, 0] > h * 60 + 120:
        return None
    r = (a[j, 1] / a[i, 1] - 1) * 1e4
    sp = (a[i, 2] + a[j, 2]) / 2
    return r, sp


def cells(data):
    res = collections.defaultdict(list)  # key -> list of (day, month, gross, spread)
    for c, a in data.items():
        if len(a) < 2000:
            continue
        t, px, sp, buy, sell = a.T
        r1 = np.zeros(len(a)); r1[1:] = (px[1:] / px[:-1] - 1) * 1e4
        vol = buy + sell
        absr = np.abs(r1)
        # rolling 24h medians (1440 bars), computed causally on a stride to keep it cheap
        med_r = np.full(len(a), np.nan); med_v = np.full(len(a), np.nan)
        for i in range(1440, len(a), 30):
            med_r[i:i + 30] = np.median(absr[i - 1440:i])
            med_v[i:i + 30] = np.median(vol[i - 1440:i])
        last = collections.defaultdict(lambda: -10**9)

        def add(key, i, side, h):
            if i - last[(key, h)] < h:
                return
            f = fwd(a, i + 1, h)
            if f is None:
                return
            last[(key, h)] = i
            day = int(t[i] // 86400)
            mon = int(np.datetime64(int(t[i]), 's').astype('datetime64[M]').astype(int))
            res[(key, h)].append((day, mon, side * f[0], f[1]))

        mins = ((t % 86400) // 60).astype(int)
        for i in range(1441, len(a) - 61):
            # E1 sessions
            for sm in (0, 480, 810, 870, 1200):
                if mins[i] == sm and i >= 15:
                    m15 = (px[i] / px[i - 15] - 1) * 1e4
                    if m15 == 0:
                        continue
                    s = 1 if m15 > 0 else -1
                    for h in (15, 30, 60):
                        add(f'E1 {sm//60:02d}{sm%60:02d} follow', i, s, h)
                        add(f'E1 {sm//60:02d}{sm%60:02d} fade', i, -s, h)
            if np.isnan(med_r[i]) or med_r[i] == 0 or med_v[i] == 0:
                continue
            # E2 shock
            for k in (6, 10):
                if absr[i] >= k * med_r[i] and vol[i] >= 5 * med_v[i]:
                    s = 1 if r1[i] > 0 else -1
                    for h in (5, 15, 60):
                        add(f'E2 k{k} follow', i, s, h)
                        add(f'E2 k{k} fade', i, -s, h)
            # E3 flood over 5 bars
            b5 = buy[i - 4:i + 1].sum(); s5 = sell[i - 4:i + 1].sum()
            if b5 + s5 >= 5 * 5 * med_v[i]:
                imb = (b5 - s5) / (b5 + s5)
                if abs(imb) >= 0.6:
                    s = 1 if imb > 0 else -1
                    for h in (5, 15, 60):
                        add('E3 flood follow', i, s, h)
                        add('E3 flood fade', i, -s, h)
    return res


def main():
    data = load()
    res = cells(data)
    rows = []
    for (key, h), ev in res.items():
        g = np.array([e[2] for e in ev]); sp = np.array([e[3] for e in ev])
        for cn, cv in COST.items():
            net = g - sp - cv
            months = sorted(set(e[1] for e in ev))
            mm = [net[[e[1] == m for e in ev]].mean() for m in months]
            tt, nd = ttest_days([(e[0], x) for e, x in zip(ev, net)])
            ok = len(ev) >= 60 and len(mm) >= 2 and all(x > 0 for x in mm) and tt >= 3.0
            rows.append((key, h, cn, len(ev), nd, g.mean(), sp.mean(), net.mean(), mm, tt, ok))
    rows.sort(key=lambda r: -r[9])
    print(f"{'cell':22} {'H':>3} c {'n':>5} {'days':>4} {'gross':>7} {'sprd':>5} {'net':>7} {'by month':>18} {'t':>6} pass")
    for r in rows:
        print(f"{r[0]:22} {r[1]:>3} {r[2]} {r[3]:>5} {r[4]:>4} {r[5]:7.2f} {r[6]:5.2f} {r[7]:7.2f} {' '.join(f'{x:+.1f}' for x in r[8]):>18} {r[9]:6.2f} {'PASS' if r[10] else ''}")
    print('passed:', sum(r[10] for r in rows), 'of', len(rows))


if __name__ == '__main__':
    main()
