"""Market-wide dumps at longer horizons (2026-11-02, owner "기회를 찾아라, 계속해서"). RESEARCH ONLY: changes no rule, verdict,
book or order; writes state/lab/crash_horizons.json and a chronicle line.

Question: the registered crash-day fade buys a coin whose 1-hour drop is extreme while BTC fell > 2.8 % in that hour. Do 4-hour
and 1-day market dumps give a second, separate set of opportunities?

PRE-REGISTERED (this file is committed before any result is read):
  cells     horizon h in {4h, 1d} x hold in {h/4, h/2, h} (15m bars: 4h = 16, 1d = 96), long only, no OI
            coin z_h = h-bar return / (sd of 15m returns over 2880 bars x sqrt(h-bars)) < -K_H[h]
            BTC h-bar return < -BTC_H[h]; one position per coin, no re-entry inside the hold
  universe  the 21 crash-book coins (6 base + learn.xcoins under its cost ceiling), 15m bars from the 5m clean archives
  cost      2 x per-side cost (base: lab Lighter slippage; extended: xcoins.cost_side), entry at the signal bar close
  split     TRAIN 2021-10..2023-09 (pick one hold per horizon: best train mean with n >= 20);
            TEST 2023-10..2026-09, three years, read once, after the pick
  pass      a horizon passes when its picked cell has, on TEST: mean >= +30 bp in each of the 3 years with n >= 10 per year,
            t >= 2.0 over the 3 years, and fewer than half its TEST events within 3 h of a 1h crash-day trade (a new opportunity,
            not the registered one again)
  then      a pass is reported to owner as a proposal (a forward-watch entry and a paper book); nothing changes without him."""
from __future__ import annotations
import json, os, time
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
HORIZONS = {"4h": 16, "1d": 96}
K_H = {"4h": 5.4, "1d": 5.4}
BTC_H = {"4h": 0.05, "1d": 0.08}
HOLDS = (0.25, 0.5, 1.0)
TRAIN = ("2021-10..22-09", "2022-10..23-09")
TEST = ("2023-10..24-09", "2024-10..25-09", "2025-10..26-09")
BASE = ("BTC", "ETH", "SOL", "XRP", "DOGE", "SUI")
PASS = dict(mean_bp=30.0, n_year=10, t=2.0, overlap=0.5, train_n=20)


def periods(sw: str) -> list:
    from zoo import evaluate as E
    return [("2021-10..22-09", f"{sw}/state/lab/deep/clean", f"{sw}/state/lab/deep/clean", "2021-10-01", "2022-10-01"),
            ("2022-10..23-09", f"{sw}/state/lab/deep/clean", f"{sw}/state/lab/deep/clean", "2022-10-01", "2023-10-01"),
            ("2023-10..24-09", f"{sw}/money/backtest/data/pre/clean", f"{sw}/state/xcoins/pre/clean", "2023-10-01", "2024-10-01"),
            ("2024-10..25-09", f"{sw}/money/backtest/data/pre/clean", f"{sw}/state/xcoins/pre/clean", "2024-10-01", "2025-10-01"),
            ("2025-10..26-09", E.BL.CLEAN, f"{sw}/state/xcoins/clean", "2025-10-01", "2026-10-01")]


def coins() -> list:
    from learn import xcoins as XC
    return list(BASE) + [c for c in XC.COINS if c not in BASE and (lambda s: s is not None and 2 * s * 1e4 <= XC.MAX_RT_COST_BP)(XC.cost_side(c))]


def cost_side(c: str) -> float:
    if c in BASE:
        from zoo import evaluate as E
        return E.BL.SLIPPAGE[c] * E.slip_mult("lighter", c)
    from learn import xcoins as XC
    return XC.cost_side(c)


def trades(sw: str, h: str, hold: float) -> pd.DataFrame:
    n = HORIZONS[h]; H = max(int(round(n * hold)), 1); rows = []
    # local 5m archives written by this repo's own collectors (same files lab.crash_ev reads), not outside input
    k15 = lambda p: pd.read_pickle(p).close.astype(float).resample("15min").last().dropna()
    for nm, bd, xd, a, b in periods(sw):
        st, en = pd.Timestamp(a, tz="UTC"), pd.Timestamp(b, tz="UTC")
        bc = k15(f"{bd}/BTC_5m.pkl"); br = bc.pct_change(n)
        for c in coins():
            p = f"{bd if c in BASE else xd}/{c}_5m.pkl"
            if not os.path.exists(p): continue
            cl = k15(p); z = cl.pct_change(n) / (cl.pct_change().rolling(2880, min_periods=500).std() * np.sqrt(n))
            sig = np.where(((z < -K_H[h]) & (br.reindex(cl.index) < -BTC_H[h])).values)[0]; last = -10 ** 9; cs = cost_side(c)
            for j in sig:
                if j <= last + H or j + H >= len(cl) or not (st <= cl.index[j] < en): continue
                rows.append(dict(period=nm, coin=c, dec=cl.index[j] + pd.Timedelta("15min"), z=float(z.iloc[j]),
                                 bp=(cl.iloc[j + H] / cl.iloc[j] - 1 - 2 * cs) * 1e4)); last = j
    return pd.DataFrame(rows, columns=["period", "coin", "dec", "z", "bp"])


def _st(s) -> dict:
    s = pd.Series(np.asarray(s, float))
    if not len(s): return dict(n=0)
    return dict(n=int(len(s)), win=round(float((s > 0).mean()), 3), mean_bp=round(float(s.mean()), 1), median_bp=round(float(s.median()), 1),
                t=round(float(s.mean() / (s.std() / np.sqrt(len(s)))), 2) if len(s) > 1 and s.std() > 0 else None)


def run(sw: str = SW) -> dict:
    from lab import crash_ev as CE
    one = pd.concat([CE.trades(sw)[["entry"]].assign(dec=lambda d: pd.to_datetime(d.entry, utc=True)),
                     CE.x_trades(sw)[["entry"]].assign(dec=lambda d: pd.to_datetime(d.entry, utc=True) + pd.Timedelta("15min"))]).dec.sort_values().values
    out = {}
    for h in HORIZONS:
        cells = {}
        for hold in HOLDS:
            t = trades(sw, h, hold); tr = t[t.period.isin(TRAIN)]
            cells[str(hold)] = dict(t=t, train=_st(tr.bp))
        ok = {k: v for k, v in cells.items() if v["train"]["n"] >= PASS["train_n"]}
        pick = max(ok, key=lambda k: ok[k]["train"]["mean_bp"]) if ok else None
        res = dict(train={k: v["train"] for k, v in cells.items()}, pick=pick)
        if pick:
            t = cells[pick]["t"]; te = t[t.period.isin(TEST)]
            yrs = {p: _st(te[te.period == p].bp) for p in TEST}
            ev = te.dec.sort_values().values
            evs = np.r_[0, np.cumsum(np.diff(ev) > np.timedelta64(3 * 3600, "s"))] if len(ev) else np.array([])
            starts = pd.Series(ev).groupby(evs).first().values if len(ev) else []
            near = [bool(len(one) and np.min(np.abs(one - s)) <= np.timedelta64(3 * 3600, "s")) for s in starts]
            overlap = float(np.mean(near)) if near else None
            all_ = _st(te.bp)
            passed = bool(all(y["n"] >= PASS["n_year"] and y["mean_bp"] >= PASS["mean_bp"] for y in yrs.values())
                          and (all_.get("t") or 0) >= PASS["t"] and overlap is not None and overlap < PASS["overlap"])
            res.update(test=all_, test_years=yrs, test_events=len(starts), overlap_with_1h=round(overlap, 3) if overlap is not None else None,
                       status="pass" if passed else "fail")
        else: res["status"] = "no_cell"
        out[h] = res
    r = dict(at=time.time(), rule=__doc__.split("PRE-REGISTERED")[1].split("then")[0].strip(), result=out)
    os.makedirs(f"{sw}/state/lab", exist_ok=True); p = f"{sw}/state/lab/crash_horizons.json"; tmp = p + ".tmp"
    json.dump(r, open(tmp, "w"), ensure_ascii=False, indent=1, default=str); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "crash_horizons", {h: {k: v for k, v in x.items() if k != "train"} for h, x in out.items()})
    except Exception: pass   # noqa: BLE001
    return r


def publish_ev(sw: str = SW) -> dict:
    """The 4h cell's five-year expectation into config/crash_ev.json variants['4h'] (the alerts of book lighter_crash4h)."""
    from lab import crash_ev as CE
    t = trades(sw, "4h", 1.0)
    out = dict(rule=dict(k=K_H["4h"], btc=BTC_H["4h"], horizon="4h", hold="4h", side="long", oi=None, cost="Lighter"), all=CE.stats(t.bp),
               per_year={p: CE.stats(g.bp) for p, g in t.groupby("period")}, by_coin={c: CE.stats(g.bp) for c, g in t.groupby("coin")}, at=time.time())
    p = f"{sw}/config/crash_ev.json"; c = json.load(open(p)); c.setdefault("variants", {})["4h"] = out
    tmp = p + ".tmp"; json.dump(c, open(tmp, "w"), ensure_ascii=False, indent=1); os.replace(tmp, p)
    return out
