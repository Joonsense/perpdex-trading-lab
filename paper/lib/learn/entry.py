"""Entry filters for WIN RATE, on top of the exit each strategy will actually use. OBSERVATION / PAPER: the result decides
which paper plans may be made, never an order, a zoo target or a shadow position.

Per strategy: every trade of the 1-year backtest journal replayed on 15m bars with the exit that live plans use for it
(exits.rule_for on the volatility bucket at entry: the validated exit rule, else the strategy's own exit, same conservative
accounting as lib/learn/exits.py), with the market buckets known at the decision bar (journal f_*, lib/learn/features.py).
In sample = entries before BL.SPLIT, out of sample = after.
Search (in sample, greedy): at most MAX_RULES excluded (dimension, bucket) pairs. A bucket is a candidate when it has
>= MIN_BUCKET in-sample trades and a win rate shrunk toward the base (k = 20) at least MARGIN under the base. A step is
kept only if it raises the in-sample Wilson lower bound of the win rate and the filtered set still keeps the money:
average loss <= average win (owner 2026-10-21, hard), mean per trade not lower than unfiltered (priority 2 is per trade),
profit factor >= PF_IS and >= KEEP_IS of the in-sample trades.
Monthly stability: the filtered set must beat the unfiltered one (mean, win rate within 2pp) in >= 60% of the months with
>= 5 kept trades over the whole year (lib/learn/exits.monthly).
Keep-only mode (owner 2026-10-21 "골라 담기"): instead of skipping weak buckets, keep ONLY the trades of one strong bucket (or
two strong buckets of different dimensions together). Candidates: buckets with >= MIN_BUCKET IS trades and a shrunk win rate
>= MARGIN over the base; a candidate must keep >= KEEP_ONLY_IS of the IS trades, avg loss <= avg win, mean >= unfiltered,
PF >= PF_IS. The mode with the higher IS Wilson lower bound wins (skip or keep), chosen in sample only. Keep-only needs
>= KEEP_ONLY_OOS of the OOS trades.
Cumulative check (both modes, owner 2026-10-21): the kept trades' summed profit >= KEEP_SUM x the unfiltered sum, in sample to be
chosen and out of sample to be adopted: a filter that wins more often but leaves less money in total is not adopted.
Chance check (both modes): the OOS win count of the kept trades against the unfiltered OOS win rate, one-sided binomial,
p < ALPHA / number of candidate buckets tried (Bonferroni): many buckets tried means a high bar.
Validation (out of sample), every check stored with value, threshold and result: >= MIN_OOS trades kept and >= KEEP_OOS of
them, win rate up >= WIN_UP, Wilson lower bound not lower, average loss <= average win, mean per trade not lower, PF >= PF_OOS.
Dimensions: vol trend7 day1 fund oi4 session week cascade side, and the cross-venue ones (lib/learn/xvenue.py, side-relative):
Binance taker flow of the last 15m bar and the last hour (with / neutral / against the trade) and HL - Binance funding
(crowded / flat / relief for the trade's side). x_agree: at the entry, do other strategies hold the same coin the same way
(agree), the other way (oppose), both, or none (from the journal itself; live from the merged signal's members and the
opposite signals on the coin, the same thing). The cascade state is computed live from the judge's HL 15m bars
(last closed bar, lib/learn/features.cascade_state), the same function the journal used, not from the hourly now.json.
"""
from __future__ import annotations
import numpy as np, pandas as pd
from learn import exits as X

LIVE = False
DIMS = ("f_vol", "f_trend7", "f_day1", "f_fund", "f_oi4", "f_session", "f_week", "f_cascade", "side_lbl", "x_ofi15", "x_ofi1h", "x_fgap", "x_agree")
LABEL = {"x_agree": "다른 전략 동의", "x_ofi15": "바이낸스 15분 주문흐름", "x_ofi1h": "바이낸스 1시간 주문흐름", "x_fgap": "HL−바이낸스 펀딩", "f_vol": "변동성", "f_trend7": "7일 추세", "f_day1": "24시간 등락", "f_fund": "펀딩", "f_oi4": "4시간 OI", "f_session": "세션",
         "f_week": "요일", "f_cascade": "캐스케이드", "side_lbl": "방향"}
K, MIN_BUCKET, MARGIN, MAX_RULES = 20, 30, 0.03, 3
KEEP_IS, KEEP_OOS, MIN_IS, MIN_OOS = 0.5, 0.4, 30, 15
PF_IS, PF_OOS, WIN_UP = 1.2, 1.1, 0.01
KEEP_ONLY_IS, KEEP_ONLY_OOS, ALPHA = 0.25, 0.2, 0.05
KEEP_SUM = 0.9      # owner 2026-10-21: cumulative over one-off - a filter may not cut the cumulative profit below 90 % of unfiltered   # keep-only mode (owner 2026-10-21): at least a quarter of IS trades kept


def returns(g: pd.DataFrame, load, cost_side_of, exits: dict, strat: str) -> tuple[np.ndarray, pd.DataFrame, list]:
    """Per-trade return under the exit live plans would use, the journal rows that could be replayed, and the exits used."""
    P = X.paths(g, load, 0.0)
    if len(P["e"]) == 0: return np.array([]), g.iloc[:0], []
    rows = g.loc[P["idx"]]
    P["cost"] = 2 * np.array([cost_side_of(c) for c in rows.coin.values])
    ret = X.original(P).astype(float); used = []
    rl = [X.rule_for(exits, strat, v) for v in rows.f_vol.values]
    kf = lambda r: (r["tp"], r["sl"], r["T"], r["sig"], r.get("be"))
    for key in {kf(r) for r, _ in rl if r}:
        m = np.array([bool(r) and kf(r) == key for r, _ in rl])
        ret[m] = X.evaluate(P, *key)[m]; used.append(dict(rule=dict(zip(("tp", "sl", "T", "sig", "be"), key)), trades=int(m.sum())))
    return ret, rows, used


def add_xvenue(rows: pd.DataFrame, load, clean_dir: str) -> pd.DataFrame:
    """Side-relative cross-venue buckets at the decision: 15m values known when the strategy's decision bar closed."""
    from learn import xvenue as V
    tfd = {"5m": "5min", "15m": "15min", "1h": "1h", "4h": "4h"}
    rows = rows.copy()
    for k in V.XDIMS: rows[k] = "na"
    for coin, g in rows.groupby("coin"):
        try:
            bn = pd.read_pickle(f"{clean_dir}/{coin}_bnfund.pkl"); hl = pd.read_pickle(f"{clean_dir}/{coin}_hlfund.pkl").fundingRate
        except Exception:   # noqa: BLE001
            bn = hl = None
        xf = V.frame(load(coin, "15m"), bn, hl)
        t = pd.DatetimeIndex(g.decided) + pd.to_timedelta([tfd.get(x, "15min") for x in g.tf]) - pd.Timedelta("15min")
        pos = xf.index.searchsorted(t, side="right") - 1
        for k, (col, thr, lab) in V.XDIMS.items():
            vals = [xf[col].iloc[i] if i >= 0 else None for i in pos]
            rows.loc[g.index, k] = [V.rel(v, sd, thr, lab) for v, sd in zip(vals, g.side.values)]
    return rows


def add_agree(j: pd.DataFrame) -> pd.DataFrame:
    """Other strategies' positions on the same coin at each trade's entry: none / agree / oppose / both."""
    j = j.copy(); j["x_agree"] = "na"
    for coin, g in j.groupby("coin"):
        e = pd.DatetimeIndex(g.entry).asi8; x = pd.DatetimeIndex(g.exit).asi8; sd = g.side.values; st = g.strategy.values
        out = []
        for i in range(len(g)):
            m = (e <= e[i]) & (x > e[i]) & (st != st[i])
            same = bool((m & (sd == sd[i])).any()); opp = bool((m & (sd != sd[i])).any())
            out.append("both" if same and opp else "agree" if same else "oppose" if opp else "none")
        j.loc[g.index, "x_agree"] = out
    return j


def agree_label(n_members: int, opposite: list) -> str:
    """Live: the merged signal's members (same coin and side) and the opposite signals on the coin."""
    same, opp = n_members > 1, bool(opposite)
    return "both" if same and opp else "agree" if same else "oppose" if opp else "none"


def _keep(rows: pd.DataFrame, rules: list) -> np.ndarray:
    m = np.ones(len(rows), bool)
    for dim, b in rules: m &= (rows[dim].values != b)
    return m


def mask(rows: pd.DataFrame, rules: list, mode: str = "exclude") -> np.ndarray:
    """exclude: drop the trades in any listed bucket; keep: keep only the trades in all listed buckets."""
    if mode != "keep": return _keep(rows, rules)
    m = np.ones(len(rows), bool)
    for dim, b in rules: m &= (rows[dim].values == b)
    return m


def chance_p(kept: np.ndarray, base_win: float) -> float | None:
    """One-sided binomial: probability of at least this many wins among the kept trades if the filter did nothing."""
    from learn.decay import binom_cdf
    n = len(kept)
    if not n or base_win is None: return None
    k = int((kept > 0).sum())
    return 1.0 - (binom_cdf(k - 1, n, base_win) if k > 0 else 0.0)


def checks(s: dict, b: dict, n0: int, n_min: int, keep_min: float, pf_th: float, win_up: float) -> list:
    al, aw = s.get("avg_loss_bp"), s.get("avg_win_bp")
    kept = (s.get("n") or 0) / n0 if n0 else 0
    return [dict(name="표본", value=s.get("n"), need=f">= {n_min}건", ok=(s.get("n") or 0) >= n_min),
            dict(name="남는 거래", value=f"{kept:.0%}", need=f">= {keep_min:.0%}", ok=kept >= keep_min),
            dict(name="승률", value=s.get("win"), need=f">= 필터 전 {b.get('win')} + {win_up}", ok=(s.get("win") or 0) >= (b.get("win") or 0) + win_up),
            dict(name="승률 하한", value=s.get("win_lo"), need=f">= 필터 전 {b.get('win_lo')}", ok=(s.get("win_lo") or 0) >= (b.get("win_lo") or 0)),
            dict(name="평균 손실 <= 평균 이익", value=f"{al if al is not None else 0} / {aw if aw is not None else '-'}bp", need="손실 <= 이익", ok=X.loss_ok(s)),
            dict(name="거래당 이익", value=s.get("mean_bp"), need=f">= 필터 전 {b.get('mean_bp')}bp", ok=s.get("mean_bp") is not None and s["mean_bp"] >= (b.get("mean_bp") or 0)),
            dict(name="PF", value=s.get("pf"), need=f">= {pf_th}", ok=X.pf_ok(s, pf_th) if s.get("n") else False)]


def choose(ret: np.ndarray, rows: pd.DataFrame, is_m: np.ndarray, other: tuple | None = None) -> dict:
    """other: (returns, rows) of the same strategy on coins never used to choose (state/xcoins): an extra required check."""
    oos_m = ~is_m; n_is, n_oos = int(is_m.sum()), int(oos_m.sum())
    b_is, b_oos = X.stats(ret[is_m]), X.stats(ret[oos_m])
    res = dict(n_is=n_is, n_oos=n_oos, before=dict(is_=b_is, oos=b_oos), rules=[])
    if n_is < MIN_IS or n_oos < MIN_OOS:
        return dict(res, status="insufficient", why=f"표본 부족 (앞 {n_is}건, 뒤 {n_oos}건)")
    win = ret > 0; base = float(win[is_m].mean()); ri = rows[is_m]; wi = win[is_m]
    cands = []
    for dim in DIMS:
        for b in pd.unique(ri[dim].values):
            m = ri[dim].values == b; n = int(m.sum())
            if n < MIN_BUCKET: continue
            shr = (wi[m].sum() + K * base) / (n + K)
            if shr <= base - MARGIN: cands.append((float(shr), dim, b, n, round(float(wi[m].mean()), 4)))
    cands.sort()
    rules, cur = [], b_is
    for shr, dim, b, n, w in cands:
        if len(rules) >= MAX_RULES: break
        if (dim, b) in rules: continue
        trial = rules + [(dim, b)]; k = _keep(rows, trial)
        s = X.stats(ret[is_m & k])
        if (s["n"] >= KEEP_IS * n_is and s["win_lo"] > cur["win_lo"] and X.loss_ok(s) and s["mean_bp"] is not None
                and s["mean_bp"] >= (b_is["mean_bp"] or 0) and X.pf_ok(s, PF_IS) and s["sum_bp"] >= KEEP_SUM * max(b_is["sum_bp"], 0)):
            rules, cur = trial, s
    res["candidates"] = [dict(dim=d, bucket=b, n_is=n, win_is=w, shrunk=round(s, 4)) for s, d, b, n, w in cands[:12]]
    # keep-only candidates: strong single buckets, and pairs of them from different dimensions
    strong = []
    for dim in DIMS:
        for b in pd.unique(ri[dim].values):
            if str(b) == "na": continue
            m = ri[dim].values == b; n = int(m.sum())
            if n < MIN_BUCKET: continue
            shr = (wi[m].sum() + K * base) / (n + K)
            if shr >= base + MARGIN: strong.append((float(shr), dim, b))
    strong.sort(reverse=True)
    combos = [[(d, b)] for _, d, b in strong] + [[(d1, b1), (d2, b2)] for i, (_, d1, b1) in enumerate(strong[:6]) for _, d2, b2 in strong[i + 1:6] if d1 != d2]
    best_keep = None
    for rl in combos:
        k = mask(rows, rl, "keep"); sk = X.stats(ret[is_m & k])
        if (sk["n"] >= KEEP_ONLY_IS * n_is and X.loss_ok(sk) and sk["mean_bp"] is not None and sk["mean_bp"] >= (b_is["mean_bp"] or 0)
                and X.pf_ok(sk, PF_IS) and sk["sum_bp"] >= KEEP_SUM * max(b_is["sum_bp"], 0) and (best_keep is None or (sk["win_lo"], sk["ev_per_risk"] or 0) > (best_keep[1]["win_lo"], best_keep[1]["ev_per_risk"] or 0))):
            best_keep = (rl, sk)
    res["keep_candidates"] = [dict(rules=[f"{LABEL[d]} {b}" for d, b in rl]) for rl in combos[:10]]
    tried = max(len(cands) + len(combos), 1); res["tried"] = tried
    mode = "exclude"
    if best_keep and best_keep[1]["win_lo"] > cur["win_lo"]: mode, rules, cur = "keep", best_keep[0], best_keep[1]
    if not rules:
        return dict(res, status="not_better", why="앞 구간에서 승률 하한을 올리면서 손실 ≤ 이익·거래당 이익·PF를 지키는 제외·담기 구간 없음")
    k = mask(rows, rules, mode); a_oos = X.stats(ret[oos_m & k])
    ck = checks(a_oos, b_oos, n_oos, MIN_OOS, KEEP_ONLY_OOS if mode == "keep" else KEEP_OOS, PF_OOS, WIN_UP)
    ck.append(dict(name="누적 이익", value=f"{a_oos['sum_bp']} vs 필터 전 {b_oos['sum_bp']}bp", need=f">= 필터 전의 {KEEP_SUM:.0%}", ok=a_oos["sum_bp"] >= KEEP_SUM * max(b_oos["sum_bp"], 0)))
    pv = chance_p(ret[oos_m & k], b_oos.get("win")); al = ALPHA / tried
    ck.append(dict(name="우연 아님", value=None if pv is None else round(pv, 4), need=f"p < {al:.4f} (후보 {tried}개 보정)", ok=pv is not None and pv < al))
    mo = X.monthly(np.where(k, ret, np.nan), ret, pd.DatetimeIndex(rows.entry).strftime("%Y-%m").values); ck.append(X.stable_check(mo))
    oth = None
    if other is not None and len(other[0]):
        r2, w2 = other; k2 = mask(w2, rules, mode); s0, s1 = X.stats(r2), X.stats(r2[k2]); oth = dict(before=s0, after=s1)
        ck.append(dict(name="다른 코인 15개", value=f"{s1['n']}건 승률 {s1['win']} (필터 전 {s0['win']}) · {s1['mean_bp']}bp · 손실 {s1['avg_loss_bp']} / 이익 {s1['avg_win_bp']}",
                       need="30건 이상, 승률·거래당 필터 전 이상, 손실 ≤ 이익",
                       ok=s1["n"] >= 30 and (s1["win"] or 0) >= (s0["win"] or 0) + WIN_UP and (s1["mean_bp"] or -1e9) >= (s0["mean_bp"] or 0) and X.loss_ok(s1)))
    ok = all(c["ok"] for c in ck)
    return dict(res, status="validated" if ok else "not_better", mode=mode, other=oth, rules=[dict(dim=d, bucket=b, label=f"{LABEL[d]} {b}") for d, b in rules],
                after=dict(is_=cur, oos=a_oos), monthly=mo, verdict=dict(checks=ck, is_checks=checks(cur, b_is, n_is, MIN_IS, KEEP_IS, PF_IS, 0.0)),
                why=" · ".join(f"뒤 구간 {c['name']} {c['value']} (기준 {c['need']})" for c in ck if not c["ok"]) or "앞·뒤 구간 모두 통과")


def other_coins(strat: str, exits: dict):
    """(returns, rows) of the strategy on the extra coins (state/xcoins/journal_*.pkl) or None."""
    import os
    from learn import xcoins as XC
    p = XC.journal_path(strat)
    if not os.path.exists(p): return None
    j = pd.read_pickle(p)
    for k in ("x_ofi15", "x_ofi1h", "x_fgap"): j[k] = "na"
    j = add_agree(j) if "x_agree" not in j else j
    P = X.paths(j, XC.load, 0.0)
    if not len(P["e"]): return None
    rows = j.loc[P["idx"]]; P["cost"] = 2 * rows.cost_side.values
    r = X.original(P).astype(float); rl = [X.rule_for(exits, strat, v)[0] for v in rows.f_vol.values]
    kf = lambda x: (x["tp"], x["sl"], x["T"], x["sig"], x.get("be"))
    for key in {kf(x) for x in rl if x}:
        m = np.array([bool(x) and kf(x) == key for x in rl]); r[m] = X.evaluate(P, *key)[m]
    return r, rows


def fit(j: pd.DataFrame, load, cost_side_of, split, exits: dict, clean_dir: str | None = None) -> dict:
    out = {}
    if clean_dir: j = add_xvenue(j, load, clean_dir)
    else:
        for k in ("x_ofi15", "x_ofi1h", "x_fgap"): j = j.assign(**{k: "na"})
    j = add_agree(j)
    for strat, g in j.groupby("strategy"):
        ret, rows, used = returns(g, load, cost_side_of, exits, strat)
        if not len(ret): continue
        is_m = np.asarray(pd.DatetimeIndex(rows.entry) < split)
        try: oth = other_coins(strat, exits)
        except Exception: oth = None   # noqa: BLE001
        out[strat] = dict(choose(ret, rows, is_m, oth), exits_used=used or [dict(rule=None, trades=int(len(ret)))])
    return out


def blocked(filters: dict | None, strategy: str, buckets: dict | None, side: str) -> tuple[bool, str | None]:
    """(blocked, reason) for a new entry now. No validated filter: not blocked. A validated filter with no bucket data: blocked."""
    f = (filters or {}).get(strategy) or {}
    if f.get("status") != "validated" or f.get("holdout_status") == "fail": return False, None
    if not buckets: return True, f"{strategy} 진입 필터: 지금 시장 구간 데이터 없음"
    from learn import xvenue as V
    for r in f["rules"]:
        if r["dim"] in V.XDIMS:
            col, thr, lab = V.XDIMS[r["dim"]]
            raw = buckets.get(col); now = None if raw is None else V.rel(raw, 1 if side == "long" else -1, thr, lab)
        elif r["dim"] == "x_agree":
            now = buckets.get("agree")
        else:
            now = side if r["dim"] == "side_lbl" else buckets.get(r["dim"][2:])
        if now is None: return True, f"{strategy} 진입 필터: {LABEL.get(r['dim'], r['dim'])} 데이터 없음"
        if f.get("mode") == "keep":
            if now != r["bucket"]: return True, f"{strategy} 진입 필터: 지금 {LABEL.get(r['dim'], r['dim'])} {now}, 담는 구간은 {r['label']}만"
        elif now == r["bucket"]: return True, f"{strategy} 진입 필터: {r['label']} 구간은 건너뜀 (승률 낮음)"
    return False, None
