"""Other 4-hour extremes besides the market dump (2026-11-02, owner "기회를 찾아라, 계속해서"). RESEARCH ONLY: changes no rule,
verdict, book or order; writes state/lab/move_horizons.json and a chronicle line.

The 4-hour market dump long (lab.crash_horizons, book lighter_crash4h) worked. Its mirror images and its single-coin cousin:

PRE-REGISTERED (this file is committed before any result is read):
  cells     4h horizon (16 x 15m bars), z4h = 16-bar return / (sd of 15m returns over 2880 bars x 4), K = 5.4
            pump_fade      z4h > +K and BTC 4h > +5 %   -> short
            pump_follow    z4h > +K and BTC 4h > +5 %   -> long
            solo_dump      z4h < -K and |BTC 4h| < 1 %   -> long   (the coin alone fell: no market dump)
            solo_pump      z4h > +K and |BTC 4h| < 1 %   -> short
            hold in {1h, 2h, 4h}; one position per coin, no re-entry inside the hold
  universe  the 21 crash-book coins, 15m bars from the 5m clean archives (lab.crash_horizons.periods / coins / cost_side)
  cost      2 x per-side cost, entry at the signal bar close (lab.crash_horizons showed a 15-min delay halves the dump edge: the
            pass bar is therefore also read at a 15-minute delay, see below)
  split     TRAIN 2021-10..2023-09 picks one hold per cell (best train mean with n >= 20); TEST 2023-10..2026-09 read once
  pass      on TEST with the picked hold: mean >= +30 bp in each of the 3 years with n >= 10 per year, t >= 2.0 over the 3 years,
            AND the same holds with entry 15 minutes late (mean >= +15 bp each year)
  then      a pass is reported to owner as a proposal; nothing changes without him."""
from __future__ import annotations
import json, os, time
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
N, K = 16, 5.4
CELLS = {"pump_fade": (+1, "pump", -1), "pump_follow": (+1, "pump", +1), "solo_dump": (-1, "flat", +1), "solo_pump": (+1, "flat", -1)}
HOLDS = (4, 8, 16)
PASS = dict(mean_bp=30.0, late_mean_bp=15.0, n_year=10, t=2.0, train_n=20)


def trades(sw: str, cell: str, H: int, delay: int = 0) -> pd.DataFrame:
    from lab import crash_horizons as CH
    zdir, btc, side = CELLS[cell]; rows = []
    # local 5m archives written by this repo's own collectors (same files lab.crash_ev reads), not outside input
    k15 = lambda p: pd.read_pickle(p).close.astype(float).resample("15min").last().dropna()
    for nm, bd, xd, a, b in CH.periods(sw):
        st, en = pd.Timestamp(a, tz="UTC"), pd.Timestamp(b, tz="UTC"); br = k15(f"{bd}/BTC_5m.pkl").pct_change(N)
        for c in CH.coins():
            if c == "BTC" and btc == "flat": continue
            p = f"{bd if c in CH.BASE else xd}/{c}_5m.pkl"
            if not os.path.exists(p): continue
            cl = k15(p); z = cl.pct_change(N) / (cl.pct_change().rolling(2880, min_periods=500).std() * np.sqrt(N)); bb = br.reindex(cl.index)
            m = (z * zdir > K) & ((bb > 0.05) if btc == "pump" else (bb.abs() < 0.01))
            last = -10 ** 9; cs = CH.cost_side(c)
            for j in np.where(m.values)[0]:
                if j <= last + H or j + H + delay >= len(cl) or not (st <= cl.index[j] < en): continue
                e, x = cl.iloc[j + delay], cl.iloc[j + delay + H]
                rows.append(dict(period=nm, coin=c, dec=cl.index[j] + pd.Timedelta("15min"), bp=(side * (x / e - 1) - 2 * cs) * 1e4)); last = j
    return pd.DataFrame(rows, columns=["period", "coin", "dec", "bp"])


def run(sw: str = SW) -> dict:
    from lab import crash_horizons as CH
    out = {}
    for cell in CELLS:
        tr = {H: CH._st((lambda t: t[t.period.isin(CH.TRAIN)])(trades(sw, cell, H)).bp) for H in HOLDS}
        ok = {H: s for H, s in tr.items() if s["n"] >= PASS["train_n"]}
        pick = max(ok, key=lambda H: ok[H]["mean_bp"]) if ok else None
        res = dict(train={str(H): s for H, s in tr.items()}, pick_bars=pick)
        if pick:
            t0, t1 = trades(sw, cell, pick), trades(sw, cell, pick, delay=1)
            te0, te1 = t0[t0.period.isin(CH.TEST)], t1[t1.period.isin(CH.TEST)]
            y0 = {p: CH._st(te0[te0.period == p].bp) for p in CH.TEST}; y1 = {p: CH._st(te1[te1.period == p].bp) for p in CH.TEST}
            a0 = CH._st(te0.bp)
            passed = bool(all(y["n"] >= PASS["n_year"] and y["mean_bp"] >= PASS["mean_bp"] for y in y0.values()) and (a0.get("t") or 0) >= PASS["t"]
                          and all(y.get("n", 0) and y["mean_bp"] >= PASS["late_mean_bp"] for y in y1.values()))
            res.update(test=a0, test_years=y0, test_late=CH._st(te1.bp), test_late_years=y1, status="pass" if passed else "fail")
        else: res["status"] = "no_cell"
        out[cell] = res
    r = dict(at=time.time(), rule=__doc__.split("PRE-REGISTERED")[1].split("then")[0].strip(), result=out)
    os.makedirs(f"{sw}/state/lab", exist_ok=True); p = f"{sw}/state/lab/move_horizons.json"; tmp = p + ".tmp"
    json.dump(r, open(tmp, "w"), ensure_ascii=False, indent=1, default=str); os.replace(tmp, p)
    try:
        from lab import chronicle as CHR
        CHR.append(sw, "study", "move_horizons", {c: {k: v for k, v in x.items() if k not in ("train",)} for c, x in out.items()})
    except Exception: pass   # noqa: BLE001
    return r
