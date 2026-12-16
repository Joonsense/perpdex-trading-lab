"""Exit execution study for the fade's original exit (2026-10-26, "트레이딩 자동시스템 APY/APR 초고도화"). RESEARCH ONLY:
reads the archives the other lab studies built, writes state/lab/exit_maker.json and a chronicle line; changes no rule,
program, config or order.

Why: lab.exec_study moved the entry to a resting limit (kept on the shadow order program since 2026-10-22). The time exit
still pays the taker slippage, about 1.8 bp a trade on the fade proposal's mix of coins, ~450 trades a year: up to about
+0.8~1.0 %p of APR. A resting sell limit at the exit close fills only when the price trades up through it, so the trades it
misses are the ones that keep falling (adverse selection): only a replay says what is left.
Variant (chronicle decision maker_exit_rule): at the original exit (close of the 4th 15m bar after entry) a limit at that
close; filled when one of the next K 5m bars trades through it (long: high > limit, ties do not fill) at the limit with no
exit cost, else taker at the K-th bar's close with the same cost as the baseline. delta_bp = variant - baseline per trade.
Five years: the bear years of lab.deep_prehist and the three of lab.apr_frontier, base + extended coins."""
from __future__ import annotations
import json, os, time
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
K_REG, K_INFO = 3, 1
BOOT, READ_P = 5000, 0.10
DIRS = ("state/lab/deep/clean", "money/backtest/data/pre/clean", "money/backtest/data/clean", "state/xcoins/pre/clean", "state/xcoins/clean")


def bars5(sw: str, coins) -> dict:
    """{coin: 5m high / low / close} from every archive folder, later folders win on overlap."""
    out = {}
    for c in coins:
        parts = []
        for d in DIRS:
            p = f"{sw}/{d}/{c}_5m.pkl"
            if os.path.exists(p): parts.append(pd.read_pickle(p)[["high", "low", "close"]])   # (safe: written by this repo's fetchers)
        if parts:
            k = pd.concat(parts); out[c] = k[~k.index.duplicated(keep="last")].sort_index()
    return out


def trades(sw: str = SW) -> pd.DataFrame:
    from lab import apr_frontier as AF, deep_prehist as DP
    bull = AF.combined(sw, AF.trades(sw)).assign(period="bull")
    deep = DP.fade_trades(sw).assign(period="bear", year=lambda d: "b" + d.year)            # b y1 / b y2: the bear years
    cols = ["coin", "entry", "side", "bars_original", "bp_original", "cost_bp", "year", "event", "period"]
    t = pd.concat([deep[cols], bull[cols]], ignore_index=True)
    t["event"] = t.period + ":" + t.event.astype(str)
    return t.sort_values("entry").reset_index(drop=True)


def deltas(t: pd.DataFrame, B: dict, k: int) -> tuple[np.ndarray, np.ndarray]:
    """(delta_bp, filled) per trade; NaN where the bars are missing."""
    d = np.full(len(t), np.nan); f = np.zeros(len(t), bool)
    ext = pd.DatetimeIndex(t.entry) + pd.to_timedelta(t.bars_original.values * 15, unit="m")
    for i, (c, s, x, cs) in enumerate(zip(t.coin.values, t.side.values, ext, t.cost_bp.values / 2)):
        b = B.get(c)
        if b is None: continue
        j = b.index.searchsorted(x - pd.Timedelta(minutes=5))                     # the 5m bar that closes at the exit time
        if j + k >= len(b) or b.index[j] != x - pd.Timedelta(minutes=5): continue
        lim = b.close.values[j]; nxt = slice(j + 1, j + 1 + k)
        hit = (b.high.values[nxt] > lim).any() if s > 0 else (b.low.values[nxt] < lim).any()
        f[i] = hit
        d[i] = cs if hit else s * (b.close.values[j + k] / lim - 1) * 1e4
    return d, f


def _boot(t: pd.DataFrame, d: np.ndarray, seed: int = 5) -> float:
    m = ~np.isnan(d); s = pd.Series(d[m]).groupby(t.event.values[m]).sum().values
    rng = np.random.default_rng(seed)
    return round(float((s[rng.integers(0, len(s), (BOOT, len(s)))].sum(axis=1) <= 0).mean()), 4)


def run(sw: str = SW) -> dict:
    from lab import apr_frontier as AF
    t = trades(sw); B = bars5(sw, sorted(set(t.coin))); res = dict(at=time.time(), trades=int(len(t)), k={})
    for k in (K_REG, K_INFO):
        d, f = deltas(t, B, k); m = ~np.isnan(d)
        yr = {y: dict(n=int((m & (t.year == y).values).sum()), mean_bp=round(float(np.nanmean(d[(t.year == y).values])), 2),
                      fill=round(float(f[m & (t.year == y).values].mean()), 3)) for y in ("by1", "by2", "y1", "y2", "y3")}
        res["k"][str(k)] = dict(covered=int(m.sum()), mean_bp=round(float(np.nanmean(d)), 2), fill=round(float(f[m].mean()), 3),
                                filled_mean_bp=round(float(np.nanmean(d[f])), 2), unfilled_mean_bp=round(float(np.nanmean(d[m & ~f])), 2),
                                by_year=yr, p_not_better=_boot(t, d))
        if k == K_REG: d_reg = d
    r = res["k"][str(K_REG)]
    pos_years = sum((v["mean_bp"] or 0) > 0 for v in r["by_year"].values())
    ok = dict(years=pos_years >= 4, mean=r["mean_bp"] > 0, boot=r["p_not_better"] < READ_P)
    # information: the fade proposal's program with the maker exit (bull years, apr_frontier's simulation)
    bull = AF.combined(sw, AF.trades(sw)); tb = t[t.period == "bull"].reset_index(drop=True)
    key = lambda df: list(zip(df.coin, pd.DatetimeIndex(df.entry)))
    dm = dict(zip(key(tb), np.nan_to_num(d_reg[(t.period == "bull").values])))
    bull = bull.assign(bp_maker=bull.bp_original + [dm.get(x, 0.0) for x in key(bull)], bars_maker=bull.bars_original)
    p0, p1 = AF.run_config(bull, "original", "none", 3, 0.12), AF.run_config(bull, "maker", "none", 3, 0.12)
    res["program"] = dict(taker={k: p0[k] for k in ("apr_by_year", "apr_2y")}, maker={k: p1[k] for k in ("apr_by_year", "apr_2y")})
    res.update(ok=ok, status="지정가 청산 제안" if all(ok.values()) else "시장가 청산 유지",
               why=(f"K={K_REG} (15분): 체결 {r['fill']:.0%}, 거래당 {r['mean_bp']:+.2f}bp (체결 {r['filled_mean_bp']:+.2f} · 미체결 {r['unfilled_mean_bp']:+.2f}), 해마다 "
                    + " · ".join(f"{v['mean_bp']:+.2f}" for v in r["by_year"].values()) + f"bp (하락장 2 · 상승장 3), 이하 확률 {r['p_not_better']:.0%} · "
                    f"페이드 제안 상승장 2년 APR {p0['apr_2y']:+.1f} → {p1['apr_2y']:+.1f}% · K=1: 체결 {res['k'][str(K_INFO)]['fill']:.0%} 거래당 {res['k'][str(K_INFO)]['mean_bp']:+.2f}bp"))
    p = f"{sw}/state/lab/exit_maker.json"; tmp = p + ".tmp"
    json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1, default=str); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "maker_exit", {k: res[k] for k in ("status", "why", "ok", "k", "program")})
    except Exception: pass   # noqa: BLE001
    return res


if __name__ == "__main__":
    import sys
    sys.path[:0] = [f"{SW}/lib", f"{SW}/money/backtest"]
    r = run(); print(r["status"], "·", r["why"])
