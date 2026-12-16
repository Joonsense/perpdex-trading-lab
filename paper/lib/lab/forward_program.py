"""The proposed program design on live signals (2026-10-25, "APR/APY 최적화 ... 초고도화"). RESEARCH ONLY: reads the decision
ledger (state/learn/ledger.json, written by the live job) and public HL 15m candles, writes state/lab/forward_program.json;
changes no row, verdict, program or order.

Why: lab.apr_frontier ranks designs on archives. The live job already follows every liquidation fade signal (base coins and
the extended coins' observe rows) with the validated exit (rule_out). This adds the original exit (close of the 4th HL 15m
bar that opens after the signal, cost both ways, as ledger.outcome's time exit) and runs both designs over the same live
signals with the apr_frontier simulation ($100, 12 % notional, one per coin, daily 1 % stop):
  now       validated exit, base coins, 2 at once            (the live design, owner 2026-10-22)
  proposal  original exit, base + extended coins, 3 at once  (apr_frontier: original·3 + with_x, worth proposing)
Each settled signal's outcomes are kept here (the ledger trims old rows), so the comparison only grows.
Reading (chronicle decision forward_program_rule): no verdict before MIN_EVENTS independent 1-hour events; until then numbers only."""
from __future__ import annotations
import json, os, time
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
STRAT = "liquidation_cascade_fade"
BARS = 4
MIN_EVENTS = 30
DESIGNS = dict(now=("validated", "base", 2), proposal=("original", "none", 3), proposal_cap=("capped", "none", 3),
               fund_neg6=("original", "fund_neg", 6))      # chronicle finding fund_neg_only_family_five_years: the five-year map's first



def _j(p, d=None):
    try: return json.load(open(p))
    except Exception: return d   # noqa: BLE001


def candles(coin: str, start: pd.Timestamp) -> pd.DataFrame:
    from micro_scalp import data as D
    s = int(start.timestamp() * 1000)
    d = D._post({"type": "candleSnapshot", "req": {"coin": coin, "interval": "15m", "startTime": s, "endTime": s + 3 * 3600 * 1000}})
    k = pd.DataFrame(d)
    if not len(k): return k
    k.index = pd.to_datetime(k.t, unit="ms", utc=True)
    return k[["o", "h", "l", "c"]].astype(float).rename(columns=dict(o="open", h="high", l="low", c="close"))


def original_exit(r: dict, bars: pd.DataFrame, now: pd.Timestamp) -> dict | None:
    t0 = pd.Timestamp(r["at"]).ceil("15min")
    b = bars[(bars.index >= t0) & (bars.index + pd.Timedelta("15min") <= now)]
    if len(b) < BARS: return None
    ret = r["side"] * (b.close.iloc[BARS - 1] / r["px"] - 1) - 2 * r["cost"]
    return dict(ret_bp=round(float(ret * 1e4), 2), bars=BARS)


def capped_exit(r: dict, bars: pd.DataFrame, now: pd.Timestamp, stop: float = 0.04) -> dict | None:
    """The original exit plus the live $0.5 cap as a price stop (lab.apr_frontier FIX_STOP): stop on a bar's low / high, filled
    at the stop or the worse open (chronicle decision live_cap_stop_rule)."""
    t0 = pd.Timestamp(r["at"]).ceil("15min")
    b = bars[(bars.index >= t0) & (bars.index + pd.Timedelta("15min") <= now)].iloc[:BARS]
    if len(b) < BARS: return None
    s, e = r["side"], r["px"]; sp = e * (1 - s * stop)
    for i, x in enumerate(b.itertuples()):
        if (x.low <= sp) if s > 0 else (x.high >= sp):
            px = min(sp, x.open) if s > 0 else max(sp, x.open)
            return dict(ret_bp=round(float((s * (px / e - 1) - 2 * r["cost"]) * 1e4), 2), bars=i + 1, stopped=True)
    return dict(ret_bp=round(float((s * (b.close.iloc[-1] / e - 1) - 2 * r["cost"]) * 1e4), 2), bars=BARS, stopped=False)


def collect(sw: str = SW, now: pd.Timestamp | None = None, fetch=candles) -> dict:
    now = now or pd.Timestamp.now("UTC")
    led = (_j(f"{sw}/state/learn/ledger.json", {}) or {}).get("rows") or {}
    keep = (_j(f"{sw}/state/lab/forward_program.json", {}) or {}).get("rows") or {}
    for sid, r in led.items():
        if (sid in keep and "capped" in keep[sid]) or not any(str(s).startswith(STRAT) for s in r.get("strategies") or []): continue
        if not r.get("rule_out") or r.get("stale"): continue
        try: bars = fetch(r["symbol"], pd.Timestamp(r["at"])); o, oc = original_exit(r, bars, now), capped_exit(r, bars, now)
        except Exception: o = oc = None   # noqa: BLE001
        if o is None or oc is None: continue
        keep[sid] = dict(at=r["at"], coin=r["symbol"], side=r["side"], universe="x" if any(str(s).endswith("@x") for s in r["strategies"]) else "base",
                         decision=r.get("decision"), fund=(r.get("buckets") or {}).get("fund"), validated=r["rule_out"], original=o, capped=oc)
    return keep


BAND_MIN_N, BAND_BOOT = 10, 5000
BAND_CACHE_DAYS = 7


def history_events(sw: str = SW, rebuild: bool = False) -> np.ndarray:
    """Dollar pnl ($100 start, take-weighted) of each 1-hour event of the proposal design over the three simulated years
    (lab.apr_frontier: original exit, base + extended coins, 3 at once, 12 %). Cached a week in state/lab/forward_band_events.json."""
    p = f"{sw}/state/lab/forward_band_events.json"
    try:
        c = json.load(open(p))
        if not rebuild and time.time() - c["at"] < BAND_CACHE_DAYS * 86400: return np.asarray(c["events"], float)
    except Exception: pass   # noqa: BLE001
    from lab import apr_frontier as AF
    a = AF.combined(sw, AF.trades(sw))
    r = AF.run_config(a, "original", "none", 3, AF.BASE[3])
    ev = pd.Series(r["_contrib"] * 100).groupby(a.event.values).sum().values
    tmp = p + ".tmp"; json.dump(dict(at=time.time(), events=[round(float(x), 5) for x in ev]), open(tmp, "w")); os.replace(tmp, p)
    return ev


def band(ev: np.ndarray, n: int, seed: int = 3) -> dict:
    """Chronicle decision forward_band_rule: the sum of n resampled historical events, percentiles in dollars."""
    rng = np.random.default_rng(seed); s = ev[rng.integers(0, len(ev), (BAND_BOOT, n))].sum(axis=1)
    return {f"p{q}": round(float(np.percentile(s, q)), 3) for q in (5, 10, 50, 90, 95)}


def run(sw: str = SW, now: pd.Timestamp | None = None, fetch=candles) -> dict:
    from lab import apr_frontier as AF
    rows = collect(sw, now, fetch)
    res = dict(at=time.time(), rows=rows, n=len(rows))
    if rows:
        t = pd.DataFrame(rows.values())
        t["entry"] = pd.DatetimeIndex(pd.to_datetime(t["at"], utc=True, format="mixed")).ceil("15min"); t["decided"] = t.entry
        t = t.sort_values("entry").reset_index(drop=True)
        t["bp_validated"] = [v["ret_bp"] for v in t.validated]; t["bars_validated"] = [v["bars"] for v in t.validated]
        t["bp_original"] = [v["ret_bp"] for v in t.original]; t["bars_original"] = [v["bars"] for v in t.original]
        t["bp_capped"] = [v["ret_bp"] for v in t.capped]; t["bars_capped"] = [v["bars"] for v in t.capped]
        t["f_fund"] = t.fund.fillna("na"); t["coins_1h"] = 0; t["year"] = "y3"
        gap = np.r_[False, np.diff(t.entry.values) > np.timedelta64(3600, "s")]; t["event"] = np.cumsum(gap)
        res["events"] = int(t.event.nunique())
        out = {}
        for k, (e, f, c) in DESIGNS.items():
            sims = [AF.simulate(t, e, f, c, AF.BASE[3], s) for s in range(AF.SEEDS)]
            take = np.mean([s["taken"] for s in sims], axis=0); bp = t[f"bp_{e}"].values
            out[k] = dict(exit=e, universe="base" if f == "base" else "base+x", cap=c, taken=round(float(take.sum()), 1),
                          mean_bp=round(float((take * bp).sum() / max(take.sum(), 1e-9)), 2), end_usd=round(float(np.mean([s["end"] for s in sims])), 4))
        res["designs"] = out
        try:
            n = res["events"]; b = band(history_events(sw), n); got = out["proposal"]["end_usd"] - 100
            read = "표본 부족" if n < BAND_MIN_N else "감쇠 경보" if got < b["p5"] else "기대 이상" if got > b["p95"] else "범위 안"
            res["band"] = dict(n=n, live_usd=round(got, 3), read=read, **b)
        except Exception as e: res["band"] = dict(error=f"{type(e).__name__}: {e}"[:160])   # noqa: BLE001
        res["status"] = "insufficient" if res["events"] < MIN_EVENTS else "ready"
        res["why"] = (f"실전 신호 {len(t)}건 (사건 {res['events']}개, 기준 {MIN_EVENTS}개) · 지금 설계 {out['now']['taken']:.0f}건 ${out['now']['end_usd'] - 100:+.2f} · "
                      f"제안 {out['proposal']['taken']:.0f}건 ${out['proposal']['end_usd'] - 100:+.2f} · 제안+$0.5 손절 ${out['proposal_cap']['end_usd'] - 100:+.2f} · "
                      f"펀딩 음수·6건 {out['fund_neg6']['taken']:.0f}건 ${out['fund_neg6']['end_usd'] - 100:+.2f} ($100 · 1회 $12)")
        if res.get("band", {}).get("read"):
            b = res["band"]; res["why"] += f" · 과거 기대 범위(사건 {b['n']}개) 10~90% ${b['p10']:+.2f}~${b['p90']:+.2f}, 중앙 ${b['p50']:+.2f}: {b['read']}"
    os.makedirs(f"{sw}/state/lab", exist_ok=True)
    p = f"{sw}/state/lab/forward_program.json"; tmp = p + ".tmp"
    json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1, default=str); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        if rows: CH.append(sw, "study", "forward_program", dict(status=res["status"], why=res["why"], designs=res["designs"], band=res.get("band")))
    except Exception: pass   # noqa: BLE001
    return res


if __name__ == "__main__":
    import sys
    sys.path[:0] = [f"{SW}/lib", f"{SW}/money/backtest"]
    r = run(); print(r.get("status"), "·", r.get("why"))
