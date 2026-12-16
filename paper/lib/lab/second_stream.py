"""A second return stream next to the liquidation fade (2026-10-25, "APR/APY 최적화 ... 초고도화"). RESEARCH ONLY: reads the
archives and journals, writes state/lab/second_stream.json and a chronicle line; changes no tier, wallet, plan or order.

Why: the fade program's risk is its gross exposure (lab.apr_frontier gross_split); a higher APR at the same drawdown needs
returns that do not arrive on the same days. lab.zoo_prehist found four other zoo strategies that held on the two untouched
years. Two checks, fixed before the result (chronicle decision second_stream_rule):
  drift    each trade against CONTROLS random entries of the same coin, side and hold inside the same calendar month (same
           cost, no funding): the fade and these strategies are mostly long and 2023-10..2025-09 was a strong bull market
  sleeves  each strategy simulated on its own (lab.apr_frontier.simulate: $100, 12 %, 3 at once, one per coin), pnl added on
           the exit day (simple, no shared capital), next to the fade's recommended design (original exit, 3, extended coins)
Years: y1 2023-10..2024-09, y2 2024-10..2025-09 (untouched), y3 2025-10..2026-09 (the backtest year)."""
from __future__ import annotations
import json, os, time
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
CANDS = ("time_series_momentum", "volatility_breakout_larry_williams", "oi_funding_squeeze", "funding_carry_delta_neutral")
CONTROLS = 20
NO_PRICE = ("funding_carry_delta_neutral",)   # delta neutral (journal pnl = funding minus costs, no price leg): the drift control does not apply
FRAC, CAP = 0.12, 3


def _year(e: pd.Series) -> np.ndarray:
    from lab.apr_frontier import YEARS
    return np.select([e < pd.Timestamp(y[2], tz="UTC") for y in YEARS], [y[0] for y in YEARS], "out")


def trades(sw: str = SW) -> pd.DataFrame:
    from lab import zoo_prehist as ZP
    # (safe: local files written by this repo, not downloaded) the backtest journal and the archive pickles lab.prehist builds
    pre = ZP.journal(sw); y3 = pd.read_pickle(f"{sw}/state/learn/journal_bt.pkl")
    t = pd.concat([pre[pre.strategy.isin(CANDS)], y3[y3.strategy.isin(CANDS)]])[["strategy", "coin", "entry", "exit", "side", "pnl"]].copy()
    for k in ("entry", "exit"): t[k] = pd.DatetimeIndex(t[k])
    t["bp"] = t.pnl * 1e4; t["year"] = _year(t.entry)
    return t[t.year != "out"].sort_values("entry").reset_index(drop=True)


def closes(sw: str = SW) -> dict:
    from lab import prehist as PH
    out = {}
    for c in ("BTC", "ETH", "SOL", "XRP", "DOGE", "SUI"):
        a = pd.read_pickle(f"{PH.PRE.replace(PH.SW, sw)}/clean/{c}_5m.pkl").close; b = pd.read_pickle(f"{sw}/money/backtest/data/clean/{c}_5m.pkl").close
        s = pd.concat([a, b]); out[c] = s[~s.index.duplicated()].sort_index().resample("1h").last().ffill()
    return out


def closes_x(sw: str, coins) -> dict:
    from lab import prehist_x as PX
    from learn import xcoins as XC
    out = {}
    for c in coins:
        # (safe: local files written by this repo, not downloaded) learn.xcoins / lab.prehist_x archive pickles
        parts = [pd.read_pickle(f"{d}/{c}_5m.pkl").close for d in (PX.PRE_X.replace(PX.SW, sw), XC.OUT.replace(XC.SW, sw)) if os.path.exists(f"{d}/{c}_5m.pkl")]
        if parts: s = pd.concat(parts); out[c] = s[~s.index.duplicated()].sort_index().resample("1h").last().ffill()
    return out


def squeeze_x(sw: str = SW) -> dict:
    """Chronicle decision squeeze_x_rule: oi_funding_squeeze on the extended coins, past two years + the backtest year."""
    from lab import prehist as PH, prehist_x as PX
    from learn import xcoins as XC
    cs = PX.coins(sw); st = "oi_funding_squeeze"
    pre = XC.journal([c for c in cs if os.path.exists(f"{PX.PRE_X.replace(PX.SW, sw)}/{c}_5m.pkl")], strat=st, loader=PX.loader(PX.PRE_X.replace(PX.SW, sw)))
    y3 = XC.journal(cs, strat=st)
    t = pd.concat([pre, y3])[["coin", "entry", "exit", "side", "pnl"]].copy()
    for k in ("entry", "exit"): t[k] = pd.DatetimeIndex(t[k])
    t = t.assign(strategy=st + "@x", bp=t.pnl * 1e4, year=_year(t.entry)); t = t[t.year != "out"].sort_values("entry").reset_index(drop=True)
    t = drift(t, closes_x(sw, t.coin.unique()), cost=lambda c: 2 * (XC.cost_side(c) or 5e-4))
    yr = {y: dict(n=int((t.year == y).sum()), mean_bp=round(float(t.bp[t.year == y].mean()), 2) if (t.year == y).any() else None,
                  excess_bp=round(float(t.excess_bp[t.year == y].mean()), 2) if (t.year == y).any() else None) for y in ("y1", "y2", "y3")}
    two = t[t.year.isin(["y1", "y2"])]; s2 = PH._stats(two.bp.values)
    ok = (s2["n"] >= 60 and (s2["mean_bp"] or -1) >= 10 and (s2["pf"] or 0) >= 1.2 and all((yr[y]["mean_bp"] or -1) > 0 for y in ("y1", "y2"))
          and all((yr[y]["excess_bp"] or -1) > 0 for y in ("y1", "y2", "y3")))
    return dict(trades=t, stats_2y=s2, by_year=yr, status="확장에도 유지" if ok else "확장에서 미달", by_coin={c: PH._stats(g.bp.values) for c, g in two.groupby("coin")})


def drift(t: pd.DataFrame, px: dict, seed: int = 11, cost=None) -> pd.DataFrame:
    """Control mean (bp) per trade: random entries of the same coin, side and hold in the same month, same round-trip cost."""
    from zoo import evaluate as E
    rng = np.random.default_rng(seed); ctl = np.full(len(t), np.nan)
    for i, r in enumerate(t.itertuples()):
        s = px[r.coin]; hold = max(int(round((r.exit - r.entry) / pd.Timedelta(hours=1))), 1)
        m0 = r.entry.tz_convert(None).to_period("M").start_time.tz_localize("UTC"); m1 = m0 + pd.offsets.MonthBegin(1)
        i0, i1 = s.index.searchsorted(m0), s.index.searchsorted(m1) - hold
        if i1 <= i0: continue
        k = rng.integers(i0, i1, CONTROLS); v = s.values
        cost_rt = cost(r.coin) if cost else 2 * E.BL.SLIPPAGE[r.coin] * E.slip_mult("lighter", r.coin)
        ctl[i] = float(np.mean(r.side * (v[k + hold] / v[k] - 1) - cost_rt) * 1e4)
    return t.assign(control_bp=ctl, excess_bp=t.bp - ctl)


def sleeve_daily(t: pd.DataFrame, exit_col: str, bars_col: str) -> pd.Series:
    """Daily simple return (% of $100) of one sleeve through the apr_frontier simulation."""
    from lab import apr_frontier as AF
    x = t.copy()
    if "event" not in x: x["event"] = 0
    for k in ("f_fund", "coins_1h"):
        if k not in x: x[k] = "na" if k == "f_fund" else 0
    r = AF.run_config(x, exit_col, "none", CAP, FRAC)
    end = pd.DatetimeIndex(x.entry) + pd.to_timedelta(x[f"bars_{exit_col}"].values * 15, unit="m")
    return pd.Series(r["_contrib"] * 100, index=end.tz_convert(None).normalize()).groupby(level=0).sum()


def curve(daily: pd.Series) -> dict:
    from lab.apr_frontier import YEARS
    d = daily.sort_index(); eq = 100 + d.cumsum(); dd = float((1 - eq / eq.cummax()).max() * 100)
    yr = {y[0]: round(float(d[(d.index >= pd.Timestamp(y[1])) & (d.index < pd.Timestamp(y[2]))].sum()), 2) for y in YEARS}
    a2 = (yr["y1"] + yr["y2"]) / 2
    return dict(apr_by_year=yr, apr_2y=round(a2, 2), mdd_pct=round(dd, 2), ratio=round(a2 / dd, 3) if dd > 0 else None)


VS_MIN, VS_MAX, VS_WARM = 0.5, 2.0, 50


def vol_mult(both: pd.DataFrame) -> np.ndarray:
    """Chronicle decision vol_size_rule: median ATR of the fade trades entered before this one / this trade's ATR, clipped;
    1 for the first VS_WARM fade trades and for the squeeze sleeve."""
    m = np.ones(len(both)); f = (both.sleeve == "fade").values & both.atr.notna().values; seen = []
    for i in np.where(f)[0]:
        a = float(both.atr.values[i])
        if len(seen) >= VS_WARM and a > 0: m[i] = float(np.clip(np.median(seen) / a, VS_MIN, VS_MAX))
        seen.append(a)
    return m


def vol_size(both: pd.DataFrame, fixed: dict, cap2: dict) -> dict:
    from lab import apr_frontier as AF
    b = both.copy(); b["event"] = np.cumsum(np.r_[False, np.diff(b.entry.values) > np.timedelta64(3600, "s")])
    m = vol_mult(b)
    r = AF.run_config(b, "own", "none", cap2, FRAC * m); r0 = AF.run_config(b, "own", "none", cap2, FRAC)
    p = AF.boot_p(b, r["_contrib"], r0["_contrib"])
    ok = dict(apr_2y=r["apr_2y"] > r0["apr_2y"], dd=bool(r["mdd_worst_seed_pct"] <= r0["mdd_worst_seed_pct"]), day=bool(r["worst_day_pct"] >= r0["worst_day_pct"]), boot=bool(p < AF.READ_P))
    keep = ("apr_by_year", "apr_2y", "mdd_worst_seed_pct", "worst_day_pct", "underwater_days")
    return dict(vol={k: r[k] for k in keep}, fixed={k: r0[k] for k in keep}, mult_mean=round(float(m[(b.sleeve == "fade").values].mean()), 3),
                p_not_better=p, ok=ok, worth=all(ok.values()))


def proposal_v2(sw: str, a: pd.DataFrame, t: pd.DataFrame) -> dict:
    """Chronicle decision proposal_v2_rule (information): fade (original, base + extended, 3) and squeeze (base, 3) in one $100
    account, next to the live design and the fade-only proposal."""
    from lab import apr_frontier as AF
    from learn import apy as AP
    keep = ["coin", "entry", "f_fund", "coins_1h", "year", "event"]
    f = a[keep].assign(bp_own=a.bp_original, bars_own=a.bars_original, sleeve="fade", atr=a.atr)
    q = t[t.strategy == "oi_funding_squeeze"]
    q = pd.DataFrame(dict(coin=q.coin, entry=q.entry, f_fund="na", coins_1h=0, year=q.year, event=0, bp_own=q.bp,
                          bars_own=((q.exit - q.entry) / pd.Timedelta(minutes=15)).round().astype(int).clip(lower=1), sleeve="squeeze"))
    both = pd.concat([f, q], ignore_index=True).sort_values("entry").reset_index(drop=True)
    park = AP.hurdle(sw)["apy_pct"]; out = {}
    pick = lambda r, gross: dict({k: r[k] for k in ("apr_by_year", "apr_2y", "cagr_3y", "mdd_pct", "mdd_worst_seed_pct", "worst_day_pct", "underwater_days", "taken")},
                                 gross_pct=round(gross * 100, 1), blended_2y=round(r["apr_2y"] + park * (1 - min(1.0, gross / AF.VENUE_LEV + r["mdd_worst_seed_pct"] / 100)), 2))
    out["now"] = pick(AF.run_config(a, "validated", "base", 2, FRAC), 2 * FRAC)
    out["fade_only"] = pick(AF.run_config(a, "original", "none", CAP, FRAC), CAP * FRAC)
    out["v2"] = pick(AF.run_config(both, "own", "none", {"fade": CAP, "squeeze": CAP}, FRAC), 2 * CAP * FRAC)
    cap2 = {"fade": CAP, "squeeze": CAP}; ds = {}
    for lv in (0.01, 0.02, 0.03, 0.05, None):                      # chronicle decision day_stop_rule (information)
        r = AF.run_config(both, "own", "none", cap2, FRAC, day_stop=lv)
        ds["none" if lv is None else f"{lv:.2f}"] = {k: r[k] for k in ("apr_by_year", "apr_2y", "mdd_worst_seed_pct", "worst_day_pct", "stop_days")}
    base1 = ds["0.01"]; fine = [k for k, v in ds.items() if v["apr_2y"] > base1["apr_2y"] and v["mdd_worst_seed_pct"] <= base1["mdd_worst_seed_pct"] + 1.0]
    order = ["0.01", "0.02", "0.03", "0.05", "none"]
    out_ds = dict(levels=ds, recommended=max(fine, key=order.index) if fine else "0.01")
    out_vs = vol_size(both, out["v2"], cap2)
    return dict(designs=out, park_apy=park, day_stop=out_ds, vol_size=out_vs,
                why=f"지금 설계 2년 {out['now']['apr_2y']:+.1f}% → 페이드만 제안 {out['fade_only']['apr_2y']:+.1f}% → v2(페이드+스퀴즈 한 계좌) {out['v2']['apr_2y']:+.1f}% "
                    f"(낙폭 최악 순서 {out['v2']['mdd_worst_seed_pct']}%, 최악 하루 {out['v2']['worst_day_pct']}%, 섞은 APY 추정 {out['v2']['blended_2y']:+.1f}%)")


def run(sw: str = SW) -> dict:
    from lab import apr_frontier as AF
    px = closes(sw); t = drift(trades(sw), px)
    res = dict(at=time.time(), drift={}, sleeves={})
    base = AF.trades(sw); a = AF.combined(sw, base)
    f = a[a.universe == "base"][["coin", "entry", "side", "bp_original", "bars_original"]].copy()
    f = f.assign(strategy="liquidation_cascade_fade", exit=f.entry + pd.to_timedelta(f.bars_original * 15, unit="m"), bp=f.bp_original, pnl=f.bp_original / 1e4, year=_year(f.entry))
    t = pd.concat([t, drift(f[t.columns.drop(["control_bp", "excess_bp"])].reset_index(drop=True), px)], ignore_index=True)
    for k, g in t.groupby("strategy"):
        yr = {y: dict(n=int((g.year == y).sum()), mean_bp=round(float(g.bp[g.year == y].mean()), 2), control_bp=round(float(g.control_bp[g.year == y].mean()), 2),
                      excess_bp=round(float(g.excess_bp[g.year == y].mean()), 2)) for y in ("y1", "y2", "y3")}
        st = "해당 없음 (가격 노출 없음)" if k in NO_PRICE else "방향 노출 이상" if all((v["excess_bp"] or -1) > 0 for v in yr.values() if v["n"]) else "방향 노출로 설명됨"
        res["drift"][k] = dict(by_year=yr, status=st, long_share=round(float((g.side > 0).mean()), 3))
    fade = sleeve_daily(a.assign(bars_original=a.bars_original), "original", "bars_original")
    ref = curve(fade); res["fade"] = ref; legs = {}
    for k, g in t[t.strategy.isin(CANDS)].groupby("strategy"):
        g = g.assign(bp_own=g.bp, bars_own=((g.exit - g.entry) / pd.Timedelta(minutes=15)).round().astype(int).clip(lower=1), event=0)
        legs[k] = sleeve_daily(g, "own", "bars_own")
        both = curve(fade.add(legs[k], fill_value=0.0)); alone = curve(legs[k])
        ex = curve(sleeve_daily(g.assign(bp_own=g.excess_bp.fillna(0.0) if k not in NO_PRICE else g.bp), "own", "bars_own"))   # information: the sleeve with the drift taken out
        ok = dict(drift=res["drift"][k]["status"] != "방향 노출로 설명됨", apr=both["apr_2y"] > ref["apr_2y"], ratio=(both["ratio"] or 0) > (ref["ratio"] or 0),
                  y3=both["apr_by_year"]["y3"] >= ref["apr_by_year"]["y3"])
        res["sleeves"][k] = dict(alone=alone, alone_excess=ex, with_fade=both, ok=ok, worth=all(ok.values()),
                                 corr_daily=round(float(pd.concat([fade, legs[k]], axis=1, sort=True).fillna(0).corr().iloc[0, 1]), 3))
    try:
        sx = squeeze_x(sw); tx = sx.pop("trades")
        g = t[t.strategy == "oi_funding_squeeze"]
        bx = pd.concat([g, tx], ignore_index=True).sort_values("entry").reset_index(drop=True)
        legx = lambda d: sleeve_daily(d.assign(bp_own=d.bp, bars_own=((d.exit - d.entry) / pd.Timedelta(minutes=15)).round().astype(int).clip(lower=1), event=0), "own", "bars_own")
        sx["leg_base"], sx["leg_with_x"] = curve(legs["oi_funding_squeeze"]), curve(legx(bx))
        sx["with_fade_x"] = curve(fade.add(legx(bx), fill_value=0.0))
        b0, b1 = sx["leg_base"], sx["leg_with_x"]
        sx["worth"] = sx["status"] == "확장에도 유지" and b1["apr_2y"] > b0["apr_2y"] and (b1["ratio"] or 0) > (b0["ratio"] or 0)
        res["squeeze_x"] = sx
    except Exception as e: res["squeeze_x"] = dict(status="error", why=f"{type(e).__name__}: {e}"[:200])   # noqa: BLE001
    try: res["proposal_v2"] = proposal_v2(sw, a, t)
    except Exception as e: res["proposal_v2"] = dict(error=f"{type(e).__name__}: {e}"[:200])   # noqa: BLE001
    good = [k for k, v in res["sleeves"].items() if v["worth"]]
    if good:
        allin = fade.copy()
        for k in good: allin = allin.add(legs[k], fill_value=0.0)
        res["all_worth"] = dict(strategies=good, curve=curve(allin))
    res["why"] = (f"페이드 추천 묶음 단리 2년 {ref['apr_2y']:+.1f}% 낙폭 {ref['mdd_pct']}% · 더할 가치: " + (", ".join(
        f"{k} (함께 2년 {res['sleeves'][k]['with_fade']['apr_2y']:+.1f}% 낙폭 {res['sleeves'][k]['with_fade']['mdd_pct']}%)" for k in good) or "없음")
        + (f" · 모두 더하면 2년 {res['all_worth']['curve']['apr_2y']:+.1f}% 낙폭 {res['all_worth']['curve']['mdd_pct']}%" if good else ""))
    p = f"{sw}/state/lab/second_stream.json"; tmp = p + ".tmp"
    json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1, default=str); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "second_stream", dict(why=res["why"], drift={k: v["status"] for k, v in res["drift"].items()},
                                                    sleeves={k: dict(worth=v["worth"], ok=v["ok"], with_fade=v["with_fade"], alone=v["alone"]) for k, v in res["sleeves"].items()}))
    except Exception: pass   # noqa: BLE001
    return res


if __name__ == "__main__":
    import sys
    sys.path[:0] = [f"{SW}/lib", f"{SW}/money/backtest"]
    r = run(); print(r["why"])
    for k, v in r["drift"].items(): print(k, v["status"], v["by_year"])
    for k, v in r["sleeves"].items(): print(k, "alone", v["alone"], "\n   with", v["with_fade"], v["ok"], "corr", v["corr_daily"])
