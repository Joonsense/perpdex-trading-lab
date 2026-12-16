"""What a late entry costs the fade, and how late live is (2026-10-30, owner "초고도화 · 시장조사 반영"). RESEARCH ONLY: reads the
five-year fade replay (lab.edge_drift.trades), public Binance perp 1m klines around each base-coin trade of the three later years
(fetched once, cached in state/lab/latency_m1.pkl), the decision ledger and the timing records; writes state/lab/latency.json and
a chronicle line. Changes no rule, verdict, schedule, program or order.

Why (market research 2026-10-30, arXiv 2608.03616): 88 % of the forced selling in a cascade is over within 30 minutes, so the
bounce the fade buys starts right at the bar close. The replay enters at the next 15m open, a zero lag no live system has.
  curve   entry at the open of minute L after the signal bar close (L = 0..10), 60-minute hold, today's Lighter cost: per-event mean
          change against L = 0 with a bootstrap 90 % band (independent 1-hour events)
  live    minutes from the signal bar close to the decision ledger row (base coins) and to the timing record (extended coins)
  cost    the curve read at the live median lag (linear between whole minutes): what the lag takes from each event
Measured cause of the base lag (2026-10-30): the zoo cycle starts 80 s after each 5m boundary (bin/zoo.py run_loop) and takes
40~90 s; Binance openInterestHist publishes the bar-close point 2~177 s after the boundary (27 samples, 9 by +80 s). The replay's
15m OI is the 5m archive row at the bar's last open time = OI 5 minutes before the close, published well before the close.
Reading (chronicle decision latency_rule): information; a schedule change is a owner card (the zoo job restarts to apply it)."""
from __future__ import annotations
import json, os, time, urllib.request
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
OUT, CACHE = "state/lab/latency.json", "state/lab/latency_m1.pkl"
LAGS = (0, 1, 2, 3, 4, 5, 7, 10)
HOLD, BOOT, SEED = 60, 2000, 5
KL = "https://fapi.binance.com/fapi/v1/klines?symbol={c}USDT&interval=1m&startTime={t}&limit=80"


def _get(coin: str, t_ms: int):
    for i in range(3):
        try: return json.load(urllib.request.urlopen(KL.format(c=coin, t=t_ms), timeout=10))
        except Exception: time.sleep(2 * (i + 1))   # noqa: BLE001
    return None


def windows(b: pd.DataFrame, sw: str = SW) -> dict:
    """{(coin, entry ms): (opens, closes)} for every trade of b, fetched once (cache keeps what was fetched)."""
    from concurrent.futures import ThreadPoolExecutor
    p = f"{sw}/{CACHE}"
    try: have = pd.read_pickle(p)   # (safe: local cache written by this function from public Binance klines)
    except Exception: have = {}   # noqa: BLE001
    keys = [(c, int(pd.Timestamp(e).timestamp() * 1000)) for c, e in zip(b.coin, b.entry)]
    todo = [k for k in dict.fromkeys(keys) if k not in have]
    if todo:
        with ThreadPoolExecutor(4) as pool:
            for k, r in zip(todo, pool.map(lambda k: _get(*k), todo)):
                if r and len(r) >= HOLD + max(LAGS) + 1 and int(r[0][0]) == k[1]:
                    have[k] = (np.array([float(x[1]) for x in r]), np.array([float(x[4]) for x in r]))
        tmp = p + ".tmp"; pd.to_pickle(have, tmp); os.replace(tmp, p)
    return have


def curve(b: pd.DataFrame, w: dict) -> dict:
    t = b.copy(); keys = [(c, int(pd.Timestamp(e).timestamp() * 1000)) for c, e in zip(t.coin, t.entry)]
    for L in LAGS:
        t[f"L{L}"] = [t.side.iloc[i] * (w[k][1][L + HOLD - 1] / w[k][0][L] - 1) * 1e4 - t.cost_bp.iloc[i] if k in w else np.nan for i, k in enumerate(keys)]
    t = t.dropna(subset=[f"L{L}" for L in LAGS]); ev = t.groupby("event")[[f"L{L}" for L in LAGS]].mean(); rng = np.random.default_rng(SEED); rows = []
    for L in LAGS:
        d = (ev[f"L{L}"] - ev["L0"]).values; bs = np.array([d[rng.integers(0, len(d), len(d))].mean() for _ in range(BOOT)]) if L else np.zeros(1)
        rows.append(dict(lag_min=L, trade_bp=round(float(t[f"L{L}"].mean()), 1), event_bp=round(float(ev[f"L{L}"].mean()), 1),
                         event_change_bp=round(float(d.mean()), 1), band90=[round(float(x), 1) for x in np.percentile(bs, [5, 95])]))
    return dict(trades=int(len(t)), events=int(len(ev)), rows=rows)


def live_lags(sw: str = SW) -> dict:
    led = ((_j(f"{sw}/state/learn/ledger.json") or {}).get("rows") or {}).values()
    at = pd.DatetimeIndex([pd.Timestamp(x["at"]) for x in led if "liquidation_cascade_fade" in (x.get("strategies") or [])])
    base = ((at - at.floor("15min")).total_seconds() / 60).tolist() if len(at) else []
    x = []
    tp = f"{sw}/state/learn/timing.jsonl"
    if os.path.exists(tp):
        for line in open(tp):
            try: r = json.loads(line)
            except Exception: continue   # noqa: BLE001
            if str(r.get("strategy", "")).endswith("@x") and r.get("lag_s") is not None: x.append(r["lag_s"] / 60)
    st = lambda v: dict(n=len(v), median_min=round(float(np.median(v)), 2), max_min=round(float(np.max(v)), 2)) if v else dict(n=0)
    return dict(base=st(base), extended=st(x))


def _at(rows: list, m: float | None) -> float | None:
    if m is None: return None
    xs = [r["lag_min"] for r in rows]; ys = [r["event_change_bp"] for r in rows]
    return round(float(np.interp(m, xs, ys)), 1)


def _j(p, d=None):
    try: return json.load(open(p))
    except Exception: return d   # noqa: BLE001


def run(sw: str = SW) -> dict:
    from lab import edge_drift as ED
    a = ED.trades(sw); b = a[(a.era == "bull") & (a.universe == "base")].reset_index(drop=True)
    cv = curve(b, windows(b, sw)); lv = live_lags(sw); r0 = cv["rows"][0]["event_bp"]
    cb, cx = _at(cv["rows"], lv["base"].get("median_min")), _at(cv["rows"], lv["extended"].get("median_min"))
    one = next(r for r in cv["rows"] if r["lag_min"] == 1)
    why = (f"기본 6코인 상승장 3년 {cv['trades']}건 (사건 {cv['events']}개, 1분봉): 지연 0분 사건 평균 {r0:+.1f}bp · 1분 {one['event_change_bp']:+.1f}bp (90% {one['band90'][0]:+.1f}~{one['band90'][1]:+.1f}) · "
           + " · ".join(f"{r['lag_min']}분 {r['event_change_bp']:+.1f}" for r in cv["rows"] if r["lag_min"] in (2, 3, 5, 10))
           + f"bp · 실전 지연 기본 코인 중앙 {lv['base'].get('median_min', '-')}분 ({lv['base'].get('n', 0)}건) → 사건당 약 {cb if cb is not None else '-'}bp (추정, 분 사이 직선) · "
           f"확장 코인 관찰 기록 중앙 {lv['extended'].get('median_min', '-')}분 ({lv['extended'].get('n', 0)}건) → 약 {cx if cx is not None else '-'}bp")
    res = dict(at=time.time(), curve=cv, live=lv, cost_base_bp=cb, cost_extended_bp=cx, edge0_event_bp=r0, why=why,
               cause=dict(zoo_start_s=10, zoo_start_note="2026-10-30 05:42 KST 부터 +10초 (전 +80초), 운영자 카드 zoo_entry_latency 승인", zoo_cycle_s="약 15 (전 40~90)", oi_publish_s="2~177 (27회 측정 2026-10-30, +80초까지 9회)",
                          replay_oi="5분 archive 행의 open 시각 OI = 15분 봉 마감 5분 전 값 (마감 전에 이미 발표됨)",
                          live_oi="2026-10-30 부터 재생과 같은 마감 5분 전 값 (lib/zoo/live.py OI_LAG). 전에는 발표 시각에 따라 마감 값·5분 전 값이 섞임"))
    p = f"{sw}/{OUT}"; tmp = p + ".tmp"; json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1, default=str); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "latency", dict(why=why, curve=cv["rows"], live=lv, cost_base_bp=cb, cost_extended_bp=cx))
    except Exception: pass   # noqa: BLE001
    return res


if __name__ == "__main__":
    import sys; sys.path.insert(0, os.path.join(SW, "lib"))
    print(run(SW)["why"])
