"""Entry execution study for the liquidation-cascade fade (owner 2026-10-22 "수익화"): does HOW the fade enters change what it
keeps? RESEARCH ONLY: reads the 1-year journals and the local 5m / 15m bars, writes state/lab/exec_entry.json and a
chronicle line; changes no plan, program, config or order.

Why this and not another signal: Lighter's standard account charges 0 fee, so the whole entry cost is slippage (the
backtest's per-coin taker slippage, 0.7-2.4 bp a side on the 6 base coins, 1-3.8 bp on the 15 extra coins) while the fade's
edge is 18-56 bp a trade; a resting limit order (maker: 0 ms delay, 0 fee, no slippage) could keep that cost, but a fade
buys INTO a crash, so a limit fills exactly when the price keeps falling (adverse selection) and misses the trades that
bounce at once. Only a replay on the trades themselves says which effect wins.

Variants, all with the strategy's own exit (the journal's exit bar close, taker, the usual exit slippage) so only the entry
differs; funding is left out of every variant alike (it is the same money in each):
  taker0          the backtest: enter at the decision bar's close, pay the taker slippage                      (baseline)
  taker5          taker at the close of the first 5m bar after the signal (a 5-minute wait)
  maker0          limit at the decision close; filled in one of the next K 5m bars when that bar trades through it
                  (long: low <= limit; short: high >= limit), at the limit price, 0 entry slippage; unfilled -> no trade
  maker0_taker    maker0, and when unfilled after K bars, taker at the K-th bar's close
  maker_imp       limit IMP_ATR x ATR14(15m) better than the decision close (long: below it); unfilled -> no trade
Fill rule is conservative: a bar that gaps through the limit still fills at the limit, never better.
Reading, fixed before the result (2026-10-22): a variant is "worth proposing" when in BOTH the in-sample and the
out-of-sample part (BL.SPLIT) its total (sum_bp over all signals, unfilled = 0) and its mean per signal are >= the
baseline's, average loss <= average win holds, and (maker variants) at least FILL_MIN of the signals filled; else
"not_better". A pass changes nothing here: it is a proposal for the shadow order program (owner)."""
from __future__ import annotations
import json, os, sys, time
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
STRAT = "liquidation_cascade_fade"
K_BARS = 3                 # 5m bars the limit may wait: 15 minutes, one signal bar
IMP_ATR = 0.25             # maker_imp: limit this many ATR14 (15m) better than the decision close
FILL_MIN = 0.6
VARIANTS = ("taker0", "taker5", "maker0", "maker0_taker", "maker_imp")


def _bt():
    sys.path.insert(0, f"{SW}/money/backtest")
    import lib as BL
    from zoo import evaluate as E
    return BL, E


def trades(sw: str = SW) -> pd.DataFrame:
    """The fade's journal trades on the 6 base coins (universe base) and the 15 extra coins (universe x)."""
    from learn import xcoins as XC
    # the journals are this repo's own state files (bin/learn.py writes them), the same pickles every learn module reads
    j = pd.read_pickle(f"{sw}/state/learn/journal_bt.pkl"); b = j[j.strategy == STRAT].assign(universe="base")
    px = XC.journal_path(STRAT); x = pd.read_pickle(px).assign(universe="x") if os.path.exists(px) else b.iloc[:0]
    t = pd.concat([b, x], ignore_index=True)[["coin", "entry", "exit", "side", "pnl", "universe"]]
    t["entry"] = pd.DatetimeIndex(t.entry); t["exit"] = pd.DatetimeIndex(t.exit)
    return t.sort_values("entry").reset_index(drop=True)


def cost_side_of(sw: str = SW):
    BL, E = _bt()
    from learn import xcoins as XC
    base = set(BL.COINS)
    return lambda c: BL.SLIPPAGE[c] * E.slip_mult("lighter", c) if c in base else (XC.cost_side(c) or 0.0)


def series(coin: str, sw: str = SW) -> dict:
    """15m close + ATR14 (fraction, known at each bar's close) and 5m open / high / low / close for one coin."""
    BL, _ = _bt()
    from learn import xcoins as XC
    load = BL.load if coin in BL.COINS else XC.load
    d15 = load(coin, "15m"); d5 = load(coin, "5m")
    pc = d15.close.shift(); tr = pd.concat([d15.high - d15.low, (d15.high - pc).abs(), (d15.low - pc).abs()], axis=1).max(axis=1)
    return dict(c15=d15.close, atr=(tr.rolling(14).mean() / d15.close), o5=d5.open, h5=d5.high, l5=d5.low, c5=d5.close)


def entries(t: pd.DataFrame, S: dict, cost_side: float, k_bars: int = K_BARS, imp_atr: float = IMP_ATR) -> pd.DataFrame:
    """Per trade and variant: entry price (NaN = no trade), entry cost (fraction, per side) and the fill bar (1-based)."""
    bar = pd.Timedelta("15min"); five = pd.Timedelta("5min")
    out = {v: dict(px=[], cost=[], fill=[]) for v in VARIANTS}
    for r in t.itertuples(index=False):
        dec = r.entry - bar                                      # the decision bar (its close = the backtest entry)
        c0 = S["c15"].get(dec); a = S["atr"].get(dec)
        idx5 = [r.entry + i * five for i in range(k_bars)]
        o5 = S["o5"].reindex(idx5).values; h5 = S["h5"].reindex(idx5).values; l5 = S["l5"].reindex(idx5).values; c5 = S["c5"].reindex(idx5).values
        ok = c0 is not None and np.isfinite(c0) and np.isfinite(c5).all()
        def put(v, px, cost, fill):
            out[v]["px"].append(px); out[v]["cost"].append(cost); out[v]["fill"].append(fill)
        if not ok:
            for v in VARIANTS: put(v, np.nan, 0.0, None)
            continue
        put("taker0", float(c0), cost_side, 0)
        put("taker5", float(c5[0]), cost_side, 1)
        def limit_fill(lim):
            for i in range(k_bars):
                if (l5[i] <= lim) if r.side > 0 else (h5[i] >= lim): return i + 1
            return None
        f0 = limit_fill(c0)
        put("maker0", float(c0) if f0 else np.nan, 0.0, f0)
        put("maker0_taker", float(c0) if f0 else float(c5[k_bars - 1]), 0.0 if f0 else cost_side, f0 or k_bars + 1)
        lim = float(c0) * (1 - r.side * imp_atr * a) if a is not None and np.isfinite(a) else np.nan
        fi = limit_fill(lim) if np.isfinite(lim) else None
        put("maker_imp", lim if fi else np.nan, 0.0, fi)
    cols = {}
    for v in VARIANTS:
        cols[f"{v}_px"] = out[v]["px"]; cols[f"{v}_cost"] = out[v]["cost"]; cols[f"{v}_fill"] = out[v]["fill"]
    return pd.DataFrame(cols, index=t.index)


def returns(t: pd.DataFrame, en: pd.DataFrame, S: dict, cost_side: float) -> pd.DataFrame:
    """Net return per trade and variant: side x (exit close / entry - 1) - entry cost - exit slippage; NaN = no trade."""
    bar = pd.Timedelta("15min")
    ex = S["c15"].reindex(t.exit - bar).values                   # the last held bar's close (money/backtest lib.run accounting)
    out = {}
    for v in VARIANTS:
        px = en[f"{v}_px"].values.astype(float)
        out[v] = t.side.values * (ex / px - 1) - en[f"{v}_cost"].values - cost_side
    return pd.DataFrame(out, index=t.index)


def _stats(r: np.ndarray, n_all: int) -> dict:
    x = r[np.isfinite(r)]
    if not len(x): return dict(n=0, filled=0.0, mean_bp=None, sum_bp=0.0, win=None, avg_win_bp=None, avg_loss_bp=None, loss_ok=False)
    w, l = x[x > 0], -x[x <= 0]
    aw = float(w.mean()) * 1e4 if len(w) else None; al = float(l.mean()) * 1e4 if len(l) else None
    return dict(n=int(len(x)), filled=round(len(x) / n_all, 3) if n_all else 0.0, mean_bp=round(float(x.mean()) * 1e4, 2), sum_bp=round(float(x.sum()) * 1e4, 1),
                win=round(float((x > 0).mean()), 4), avg_win_bp=None if aw is None else round(aw, 2), avg_loss_bp=None if al is None else round(al, 2),
                loss_ok=al is None or (aw is not None and al <= aw))


def study(t: pd.DataFrame, R: pd.DataFrame, en: pd.DataFrame, split) -> dict:
    """Stats per variant for IS / OOS and per universe, the adverse-selection split and the pre-registered reading."""
    is_m = (t.entry < split).values
    out = dict(variants={}, universes={}, adverse={})
    for v in VARIANTS:
        r = R[v].values
        out["variants"][v] = dict(is_=_stats(r[is_m], int(is_m.sum())), oos=_stats(r[~is_m], int((~is_m).sum())), all=_stats(r, len(r)))
        for u in ("base", "x"):
            m = (t.universe == u).values
            out["universes"].setdefault(u, {})[v] = dict(is_=_stats(r[m & is_m], int((m & is_m).sum())), oos=_stats(r[m & ~is_m], int((m & ~is_m).sum())))
    base = R["taker0"].values
    for v in ("maker0", "maker_imp"):                             # what the limit misses: the baseline result of the unfilled signals
        f = np.isfinite(R[v].values)
        out["adverse"][v] = dict(filled_baseline=_stats(base[f], int(f.sum())), unfilled_baseline=_stats(base[~f], int((~f).sum())),
                                 mean_fill_bar=round(float(np.nanmean(en[f"{v}_fill"].astype(float).values)), 2) if f.any() else None)
    b = out["variants"]["taker0"]
    def ratio(s): return (s["avg_loss_bp"] or 0.0) / s["avg_win_bp"] if s.get("avg_win_bp") else None
    for mode in ("absolute", "relative"):
        good = []
        for v in VARIANTS[1:]:
            s = out["variants"][v]; ok = True; why = []
            for lab in ("is_", "oos"):
                if s[lab]["n"] == 0 or s[lab]["sum_bp"] < b[lab]["sum_bp"]: ok = False; why.append(f"{lab} 합 {s[lab]['sum_bp']} < 기준 {b[lab]['sum_bp']}")
                elif (s[lab]["mean_bp"] or -1e9) < (b[lab]["mean_bp"] or -1e9): ok = False; why.append(f"{lab} 평균 {s[lab]['mean_bp']} < 기준 {b[lab]['mean_bp']}")
                elif mode == "absolute" and not s[lab]["loss_ok"]: ok = False; why.append(f"{lab} 손실 > 이익")
                elif mode == "relative" and (ratio(s[lab]) or 1e9) > (ratio(b[lab]) or 1e9) + 1e-9: ok = False; why.append(f"{lab} 손실/이익 {ratio(s[lab]):.3f} > 기준 {ratio(b[lab]):.3f}")
                elif v.startswith("maker") and v != "maker0_taker" and s[lab]["filled"] < FILL_MIN: ok = False; why.append(f"{lab} 체결 {s[lab]['filled']:.0%} < {FILL_MIN:.0%}")
            key = "verdict" if mode == "absolute" else "verdict_relative"
            s[key] = "worth_proposing" if ok else "not_better"; s["why" if mode == "absolute" else "why_relative"] = " · ".join(why) or "앞·뒤 구간 모두 합·평균·손실 크기·체결률 기준 통과"
            if ok: good.append(v)
        if good:
            bv = max(good, key=lambda v: out["variants"][v]["oos"]["sum_bp"])
            res = dict(status="worth_proposing", best=bv, why=f"{bv}: 뒤 구간 합 {out['variants'][bv]['oos']['sum_bp']}bp (기준 {b['oos']['sum_bp']}bp), 앞 구간 합 {out['variants'][bv]['is_']['sum_bp']}bp (기준 {b['is_']['sum_bp']}bp)")
        else:
            res = dict(status="not_better", best=None, why="어느 진입 방식도 앞·뒤 구간 모두에서 기준(합·평균·손실 크기·체결률)을 넘지 못함")
        if mode == "absolute": out.update(res); out["worth_proposing"] = good
        else: out["relative"] = dict(res, worth_proposing=good, note="사후 추가 (2026-10-22, 첫 결과를 본 뒤): 등록 규칙의 '손실 ≤ 이익'은 기준선 자체가 앞 구간에서 못 넘는 절대 기준이라, "
                                                                     "손실/이익 비율이 기준선보다 나빠지지 않으면 통과로 보는 상대 읽기를 따로 둠. 판정(status)은 등록 규칙 그대로, 이 줄은 참고")
    return out


def run(sw: str = SW) -> dict:
    BL, _ = _bt()
    t = trades(sw); cs = cost_side_of(sw)
    parts_en, parts_r = [], []
    for c, g in t.groupby("coin"):
        S = series(c, sw); en = entries(g, S, cs(c)); parts_en.append(en); parts_r.append(returns(g, en, S, cs(c)))
    en = pd.concat(parts_en).loc[t.index]; R = pd.concat(parts_r).loc[t.index]
    res = study(t, R, en, BL.SPLIT)
    res.update(at=time.time(), n=int(len(t)), split=str(BL.SPLIT)[:10], k_bars=K_BARS, imp_atr=IMP_ATR, fill_min=FILL_MIN, rule=__doc__.split("Reading, fixed")[1].split("\n\n")[0].strip() if __doc__ else None,
               journal_mean_bp=dict(is_=round(float(t.pnl[t.entry < BL.SPLIT].mean()) * 1e4, 2), oos=round(float(t.pnl[t.entry >= BL.SPLIT].mean()) * 1e4, 2)))
    os.makedirs(f"{sw}/state/lab", exist_ok=True)
    p = f"{sw}/state/lab/exec_entry.json"; tmp = p + ".tmp"; json.dump(res, open(tmp, "w"), ensure_ascii=False, default=str, indent=1); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "fade_entry_execution", dict(status=res["status"], best=res["best"], why=res["why"],
                                                            variants={v: {lab: {k: x[lab].get(k) for k in ("n", "filled", "mean_bp", "sum_bp", "win")} for lab in ("is_", "oos")} for v, x in res["variants"].items()}))
    except Exception: pass   # noqa: BLE001
    return res
