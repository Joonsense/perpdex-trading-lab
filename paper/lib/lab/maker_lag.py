"""Does the live entry (close-price limit, taker after maker_wait_s) still pay once the order goes out late? (2026-10-30, owner
"계속 초고도화"). RESEARCH ONLY: reads the five-year fade replay (lab.edge_drift.trades), public Binance perp 1m klines with
highs and lows around each base-coin trade of the three later years (fetched once, cached in state/lab/maker_lag_m1.pkl);
writes state/lab/maker_lag.json and a chronicle line. Changes no rule, verdict, schedule, program, config or order.

Why: lib/lab/exec_study.py (2026-10-22) found the close-price limit fills 99.5 % and adds +0.9 bp a trade, on 5m bars with the
order resting AT the close. Live places it L minutes later (lib/lab/latency.py). A long whose bounce has started by then rests
below the market and fills only if the price comes back: the winners go to the taker 15 minutes later, the losers fill.
  taker   enter at the open of minute L after the signal bar close, taker both sides
  maker   the config's path: limit = signal close (minute 0 open); price already through it at L -> taker at once; else
          filled at the limit when a 1m low (long) / high (short) touches it within W minutes (0 entry cost), else taker at the
          open of minute L + W. Exit for all at the close 60 minutes after the signal (taker).
Reading (chronicle decision maker_lag_rule, fixed before the result): the live path (W = 15) against the taker at L = 1."""
from __future__ import annotations
import json, os, time
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
OUT, CACHE = "state/lab/maker_lag.json", "state/lab/maker_lag_m1.pkl"
LAGS, WAITS, HOLD = (0, 1, 2, 3), (15, 5, 2), 60
LIVE_W, READ_L, BOOT, SEED = 15, 1, 2000, 7


def windows(b: pd.DataFrame, sw: str = SW) -> dict:
    """{(coin, entry ms): (open, high, low, close)} 1m arrays from the signal close, fetched once."""
    from concurrent.futures import ThreadPoolExecutor
    from lab import latency as LT
    p = f"{sw}/{CACHE}"
    try: have = pd.read_pickle(p)   # (safe: local cache written by this function from public Binance klines)
    except Exception: have = {}   # noqa: BLE001
    keys = [(c, int(pd.Timestamp(e).timestamp() * 1000)) for c, e in zip(b.coin, b.entry)]
    todo = [k for k in dict.fromkeys(keys) if k not in have]
    if todo:
        with ThreadPoolExecutor(4) as pool:
            for k, r in zip(todo, pool.map(lambda k: LT._get(*k), todo)):
                if r and len(r) >= HOLD + 1 and int(r[0][0]) == k[1]:
                    have[k] = tuple(np.array([float(x[i]) for x in r]) for i in (1, 2, 3, 4))
        tmp = p + ".tmp"; pd.to_pickle(have, tmp); os.replace(tmp, p)
    return have


def entry(o, h, l, side: int, L: int, W: int | None):
    """(entry price, maker filled?) for one trade. W None = taker at minute L."""
    p0, pl = o[0], o[L]
    if W is None or side * (pl - p0) < 0: return pl, False           # taker, or the limit already crosses the market at L
    touch = (l[L:L + W] <= p0) if side > 0 else (h[L:L + W] >= p0)
    return (p0, True) if touch.any() else (o[L + W], False)


def table(b: pd.DataFrame, w: dict) -> pd.DataFrame:
    rows = []
    for c, e, s, cost, ev in zip(b.coin, b.entry, b.side, b.cost_bp, b.event):
        k = (c, int(pd.Timestamp(e).timestamp() * 1000))
        if k not in w: continue
        o, h, l, cl = w[k]; x = cl[HOLD - 1]; r = dict(event=ev, coin=c, side=int(s))
        for L in LAGS:
            for W in (None,) + WAITS:
                px, mk = entry(o, h, l, int(s), L, W); tag = f"L{L}_" + ("taker" if W is None else f"w{W}")
                r[tag] = s * (x / px - 1) * 1e4 - cost / (2 if mk else 1); r[tag + "_fill"] = mk
                if W is not None: r[tag + "_rest"] = s * (o[L] - o[0]) > 0
        rows.append(r)
    return pd.DataFrame(rows)


def compare(t: pd.DataFrame) -> list:
    ev = t.groupby("event").mean(numeric_only=True); rng = np.random.default_rng(SEED); out = []
    for L in LAGS:
        base = ev[f"L{L}_taker"]
        out.append(dict(lag_min=L, wait_min=None, event_bp=round(float(base.mean()), 1), diff_bp=0.0, band90=[0.0, 0.0], fill=0.0, rest=0.0))
        for W in WAITS:
            tag = f"L{L}_w{W}"; d = (ev[tag] - base).values
            bs = np.array([d[rng.integers(0, len(d), len(d))].mean() for _ in range(BOOT)])
            rest = t[tag + "_rest"].astype(bool); filled = t[tag + "_fill"].astype(bool)
            out.append(dict(lag_min=L, wait_min=W, event_bp=round(float(ev[tag].mean()), 1), diff_bp=round(float(d.mean()), 1),
                            band90=[round(float(x), 1) for x in np.percentile(bs, [5, 95])], fill=round(float(filled.mean()), 3),
                            rest=round(float(rest.mean()), 3),
                            rest_filled_bp=round(float(t.loc[rest & filled, f"L{L}_taker"].mean()), 1) if (rest & filled).any() else None,
                            rest_missed_bp=round(float(t.loc[rest & ~filled, f"L{L}_taker"].mean()), 1) if (rest & ~filled).any() else None))
    return out


def reading(rows: list) -> str:
    r = next(x for x in rows if x["lag_min"] == READ_L and x["wait_min"] == LIVE_W)
    if r["band90"][1] < 0: return "taker_better"
    if r["band90"][0] > 0: return "maker_better"
    return "no_difference"


def run(sw: str = SW) -> dict:
    from lab import edge_drift as ED
    a = ED.trades(sw); b = a[(a.era == "bull") & (a.universe == "base")].reset_index(drop=True)
    t = table(b, windows(b, sw)); rows = compare(t); st = reading(rows)
    g = lambda L, W: next(x for x in rows if x["lag_min"] == L and x["wait_min"] == W)
    live, l0 = g(READ_L, LIVE_W), g(0, LIVE_W)
    why = (f"기본 6코인 상승장 3년 {len(t)}건 (사건 {t.event.nunique()}개, 1분봉 고저): 실전 진입(종가 지정가 · 15분 뒤 테이커)을 같은 시각 즉시 테이커와 비교. "
           f"지연 0분 {l0['diff_bp']:+.1f}bp (90% {l0['band90'][0]:+.1f}~{l0['band90'][1]:+.1f}, 지정가 체결 {l0['fill']:.0%}) · "
           f"지연 1분 {live['diff_bp']:+.1f}bp (90% {live['band90'][0]:+.1f}~{live['band90'][1]:+.1f}, 체결 {live['fill']:.0%}, 걸어둔 비율 {live['rest']:.0%}: "
           f"걸어둔 뒤 체결된 거래의 테이커 기준 {live['rest_filled_bp']:+.1f}bp vs 못 채운 거래 {live['rest_missed_bp']:+.1f}bp) · "
           + " · ".join(f"지연 {L}분 {g(L, 15)['diff_bp']:+.1f}" for L in (2, 3)) + f"bp · 등록 읽기 {st}")
    res = dict(at=time.time(), status=st, rows=rows, trades=int(len(t)), events=int(t.event.nunique()), why=why)
    p = f"{sw}/{OUT}"; tmp = p + ".tmp"; json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1, default=str); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "maker_lag", dict(status=st, why=why, rows=rows))
    except Exception: pass   # noqa: BLE001
    return res


if __name__ == "__main__":
    import sys; sys.path.insert(0, os.path.join(SW, "lib"))
    print(run(SW)["why"])
