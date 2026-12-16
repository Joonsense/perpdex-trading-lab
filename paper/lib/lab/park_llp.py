"""Where the idle part of the live account sits (2026-10-25, "트레이딩 자동시스템 APY/APR 초고도화"). RESEARCH ONLY: reads the
public Lighter API and the fade's simulated trades, writes state/lab/llp_history.json (kept: the API could trim) and
state/lab/park_llp.json plus a chronicle line; moves no money, changes no plan.

Why: over five years (lab.deep_prehist) the fade's own return is below the parking hurdle; most of the blended APY is the
parking leg (on_venue estimate in lab.apr_frontier). The live venue runs a public pool, LLP (market making + liquidations),
with daily share prices since 2025-01-17. Two questions: does it pay more than the hurdle at an acceptable risk, and does it
lose on the days the fade loses (both live off liquidation cascades)?
Reading, fixed before the result: chronicle decision llp_park_rule."""
from __future__ import annotations
import json, os, time, urllib.request
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
API = "https://mainnet.zklighter.elliot.ai/api/v1"
LLP = 281474976710654
WINDOWS = (90, 180, 365)
EDGE_PP, MAX_DD, WORST_N = 3.0, 5.0, 10


def fetch() -> dict:
    req = urllib.request.Request(f"{API}/account?by=index&value={LLP}", headers={"User-Agent": "swan-paper/1 (research)"})
    a = json.load(urllib.request.urlopen(req, timeout=30))["accounts"][0]; pi = a.get("pool_info") or {}
    return dict(name=a.get("name"), apy_shown=pi.get("annual_percentage_yield"), sharpe_shown=pi.get("sharpe_ratio"),
                share_prices={str(x["timestamp"]): x["share_price"] for x in pi.get("share_prices") or []}, collateral=a.get("collateral"))


def history(sw: str = SW, fetch_fn=fetch) -> pd.Series:
    """Daily share price (UTC day), the kept file merged with what the API returns now."""
    p = f"{sw}/state/lab/llp_history.json"
    try: kept = json.load(open(p))
    except Exception: kept = dict(share_prices={})   # noqa: BLE001
    try:
        f = fetch_fn(); kept["share_prices"].update(f["share_prices"]); kept.update({k: f[k] for k in ("name", "apy_shown", "sharpe_shown", "collateral")}); kept["at"] = time.time()
        os.makedirs(os.path.dirname(p), exist_ok=True); tmp = p + ".tmp"; json.dump(kept, open(tmp, "w")); os.replace(tmp, p)
    except Exception: pass   # noqa: BLE001  (offline: the kept file)
    s = pd.Series({pd.Timestamp(int(k), unit="s", tz="UTC").normalize(): float(v) for k, v in kept["share_prices"].items()}).sort_index()
    return s[~s.index.duplicated(keep="last")]


def window(r: pd.Series, days: int) -> dict:
    x = r[r.index > r.index[-1] - pd.Timedelta(days=days)]; g = (1 + x).cumprod()
    return dict(days=int(len(x)), apr_pct=round(float((g.iloc[-1] ** (365 / max(len(x), 1)) - 1) * 100), 2),
                worst_day_pct=round(float(x.min() * 100), 3), mdd_pct=round(float((1 - g / g.cummax()).max() * 100), 3), neg_days=round(float((x < 0).mean()), 3))


SNAP_SHIFT = pd.Timedelta(hours=3)      # LLP share prices are stamped 21:00 UTC: a day's return covers 21:00 the day before -> 21:00


def fade_daily(sw: str = SW) -> pd.Series:
    """The fade proposal's simple return (fraction of the $100) per LLP day: each trade's pnl on the LLP window its exit falls in
    (exit + 3 h, then the UTC day), so a cascade at 22:00 UTC lands on the same day as LLP's loss from it."""
    from lab import apr_frontier as AF, second_stream as SS
    a = AF.combined(sw, AF.trades(sw))
    r = AF.run_config(a, "original", "none", SS.CAP, SS.FRAC)
    end = pd.DatetimeIndex(a.entry) + pd.to_timedelta(a.bars_original.values * 15, unit="m") + SNAP_SHIFT
    return pd.Series(r["_contrib"], index=end.normalize()).groupby(level=0).sum()


def run(sw: str = SW, fetch_fn=fetch, fade: pd.Series | None = None) -> dict:
    from learn import apy as AP
    s = history(sw, fetch_fn); r = s.pct_change().dropna()
    park = AP.hurdle(sw)["apy_pct"]
    res = dict(at=time.time(), first=str(s.index[0].date()), last=str(s.index[-1].date()), share_growth_pct=round(float((s.iloc[-1] / s.iloc[0] - 1) * 100), 1),
               windows={str(w): window(r, w) for w in WINDOWS}, park_apy=park,
               by_quarter={str(q): round(float(((1 + g).prod() - 1) * 100), 2) for q, g in r.groupby(r.index.tz_convert(None).to_period("Q"))},
               windows_since={d: window(r[r.index >= pd.Timestamp(d, tz="UTC")], 10_000) for d in ("2025-07-01", "2025-10-01")},
               worst_days=[dict(day=str(d.date()), pct=round(float(v * 100), 3)) for d, v in r.nsmallest(5).items()])
    f = fade_daily(sw) if fade is None else fade
    both = pd.concat([f.rename("fade"), r.rename("llp")], axis=1).dropna(subset=["llp"]).fillna({"fade": 0.0})
    both = both[both.index <= f.index.max()]
    worst = both.nsmallest(WORST_N, "fade")
    res["vs_fade"] = dict(days=int(len(both)), corr=round(float(both.corr().iloc[0, 1]), 3), fade_worst_days=[dict(day=str(d.date()), fade_pct=round(float(x.fade * 100), 2), llp_pct=round(float(x.llp * 100), 3)) for d, x in worst.iterrows()],
                          llp_on_fade_worst_sum_pct=round(float(worst.llp.sum() * 100), 3),
                          fade_on_llp_worst=[dict(day=str(d.date()), llp_pct=round(float(x.llp * 100), 3), fade_pct=round(float(x.fade * 100), 2)) for d, x in both.nsmallest(5, "llp").iterrows()])
    w = res["windows"]["365"]
    ok = dict(edge=w["apr_pct"] > park + EDGE_PP, dd=w["mdd_pct"] < MAX_DD, hedge=res["vs_fade"]["llp_on_fade_worst_sum_pct"] >= 0)
    res.update(ok=ok, status="LLP 예치 후보" if all(ok.values()) else "예치 기준선 유지",
               why=(f"LLP 최근 " + " · ".join(f"{k}일 연 {v['apr_pct']:+.1f}% 낙폭 {v['mdd_pct']}%" for k, v in res["windows"].items())
                    + f" vs 예치 {park}% · 페이드 일손익과 상관 {res['vs_fade']['corr']} · 페이드 최악 {WORST_N}일 LLP 합 {res['vs_fade']['llp_on_fade_worst_sum_pct']:+.2f}%"),
               not_in_numbers="출금 제한·대기, 프로토콜 운영 단일 금고 위험, 초기(2025 상반기) 높은 수익은 규모가 작을 때라 지금 재현 안 됨")
    p = f"{sw}/state/lab/park_llp.json"; tmp = p + ".tmp"
    json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1, default=str); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "park_llp", {k: res[k] for k in ("status", "why", "windows", "ok", "by_quarter")} | dict(vs_fade={k: res["vs_fade"][k] for k in ("days", "corr", "llp_on_fade_worst_sum_pct")}))
    except Exception: pass   # noqa: BLE001
    return res


if __name__ == "__main__":
    import sys
    sys.path[:0] = [f"{SW}/lib", f"{SW}/money/backtest"]
    r = run(); print(r["status"], "·", r["why"])
    print(r["by_quarter"]); print(r["worst_days"]); print(r["vs_fade"]["fade_worst_days"]); print(r["vs_fade"]["fade_on_llp_worst"])
