"""Exit rules per strategy (and per volatility bucket), chosen for WIN RATE and kept only if they hold out of sample.
OBSERVATION / PAPER: the result shapes paper position plans, never an order, a zoo target or a shadow position.

Data: every trade in the 1-year backtest journal (state/learn/journal_bt.pkl), replayed on 15-minute bars of the same coin
(money/backtest lib.load). Entry = open of the 15m bar that opens at or after the strategy's entry (the entry bar itself for
15m / 1h / 4h strategies; for 5m strategies up to 10 minutes later). ATR = ATR14 of 15m bars known before the entry.
A rule = take profit at tp x ATR (or none), stop at sl x ATR, time exit after T 15m bars, optionally exit when the
strategy itself exits (sig), and optionally lock (be, owner 2026-10-21): once price has gone be x ATR the right way, the stop
moves to entry + the round-trip cost + LOCK_BP from the next bar on (a trade that got that far cannot end as a loss unless
the price gaps through the lock, which fills at the worse open). Paper accounting, conservative:
  - a bar touching both the stop and the take profit counts as the stop
  - the stop fills at the stop price or the worse open when price gaps through it; the take profit fills at its price, never better
  - Lighter cost both ways (fee 0 + the backtest slippage per coin), HL funding while held (hourly rate / 4 per 15m bar)
  - original = the strategy's own exit, replayed the same way (the baseline every rule must beat)
Choice (in-sample, entries before BL.SPLIT), the owner's order: 1 highest Wilson lower bound of the win rate, 2 among the rules
within 2pp of it the highest CUMULATIVE profit (sum over the trades, owner 2026-10-21: cumulative over one-off), then
ev_per_risk (mean / average loss), then the shorter average hold; only rules with n >= 30 that keep
the money: mean >= MIN_EDGE_BP (5bp, a cushion for cost-model error) and >= KEEP_EDGE (half) of the original exit's mean
when that is positive, profit factor >= 1.2. Win rate alone is not the objective: without these guards the search always
picks a tiny take profit with a wide stop (90% wins, ~2bp a trade, one loss erasing 50+ wins).
Loss size (owner 2026-10-21, hard): the average losing trade must not be bigger than the average winning trade
(avg_loss_bp <= MAX_LOSS_TO_WIN x avg_win_bp), in sample to be chosen and out of sample to be adopted.
Monthly stability (2026-10-21): the chosen rule must also beat the original exit (mean, and win rate within 2pp) in >= 60%
of the months with >= 5 trades over the whole year, at least 4 such months: an edge from one good stretch is not adopted.
Cumulative (2026-10-21): the OOS sum must be >= the original exit's OOS sum.
Validation (out of sample): n >= 15, the same edge guards (vs the original's OOS mean), the loss-size rule, profit factor
>= 1.1 and Wilson lower bound of the win rate >= the original exit's. Every check is stored (verdict.checks) with its value,
its threshold and pass / fail, so the screen shows why a rule was adopted or not. Otherwise the strategy keeps its original exit (not_better / insufficient).
By volatility bucket (f_vol at the decision bar): the same search inside the bucket when IS n >= 60 and OOS n >= 15, else the
strategy-level rule applies.
"""
from __future__ import annotations
import itertools, math
import numpy as np, pandas as pd

LIVE = False
TP = (None, 0.5, 0.75, 1.0, 1.5, 2.0, 3.0)
SL = (1.0, 1.5, 2.0, 3.0, 4.0)
TB = (4, 8, 16, 32, 64)
SIG = (True, False)
BE = (None, 0.5, 1.0)
LOCK_BP = 1.0
H = max(TB)
MIN_IS, MIN_OOS, MIN_BUCKET_IS = 30, 15, 60
MIN_EDGE_BP, KEEP_EDGE, PF_IS, PF_OOS = 5.0, 0.5, 1.2, 1.1
MAX_LOSS_TO_WIN = 1.0      # average loss <= average win (owner: "평균손실이 커서는 절대안된다")
STABLE_SHARE, STABLE_MIN_N, STABLE_MIN_MONTHS = 0.6, 5, 4   # monthly stability (owner 2026-10-21 "초고도화")
WIN_TOL = 0.02             # rules within 2pp of the best win-rate lower bound count as equally good on win rate


def wilson_lo(w, n, z=1.96):
    if n == 0: return 0.0
    p = w / n; d = 1 + z * z / n
    return (p + z * z / (2 * n) - z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d


def stats(r: np.ndarray, hold: np.ndarray | None = None) -> dict:
    """win, Wilson lower bound, mean, profit factor, worst, average win / loss, payoff (avg win / avg loss),
    ev_per_risk (mean / avg loss: what one trade earns per unit it can lose) and average hold in 15m bars."""
    n = len(r)
    if n == 0: return dict(n=0, win=None, win_lo=0.0, mean_bp=None, sum_bp=0.0, pf=None, worst_bp=None, avg_win_bp=None, avg_loss_bp=None,
                           payoff=None, ev_per_risk=None, hold_bars=None)
    w = int((r > 0).sum()); g, l = r[r > 0].sum(), -r[r < 0].sum()
    aw = float(r[r > 0].mean()) if w else None; al = float(-r[r < 0].mean()) if (r < 0).any() else None
    return dict(n=n, win=round(w / n, 4), win_lo=round(wilson_lo(w, n), 4), mean_bp=round(float(r.mean()) * 1e4, 2), sum_bp=round(float(r.sum()) * 1e4, 1),
                pf=round(float(g / l), 3) if l > 0 else None, worst_bp=round(float(r.min()) * 1e4, 1),
                avg_win_bp=None if aw is None else round(aw * 1e4, 2), avg_loss_bp=None if al is None else round(al * 1e4, 2),
                payoff=round(aw / al, 3) if aw and al else None, ev_per_risk=round(float(r.mean()) / al, 4) if al else None,
                hold_bars=None if hold is None else round(float(np.mean(hold)), 1))


def pf_ok(s: dict, th: float) -> bool:
    """Profit factor at least th; no losing trade at all (pf undefined) passes when the mean is positive."""
    return (s["pf"] >= th) if s["pf"] is not None else (s["n"] > 0 and (s["mean_bp"] or 0) > 0)


def loss_ok(s: dict) -> bool:
    """Average loss no bigger than the average win. No losing trade passes when the mean is positive; no winning trade fails."""
    if s.get("n", 0) == 0 or s.get("avg_win_bp") is None: return False
    return s["avg_loss_bp"] is None or s["avg_loss_bp"] <= MAX_LOSS_TO_WIN * s["avg_win_bp"]


def checks(s: dict, base: dict, floor: float, pf_th: float, n_min: int) -> list:
    """The adoption checks for one sample, each with its value, threshold and result (shown on the screen as the verdict)."""
    al, aw = s.get("avg_loss_bp"), s.get("avg_win_bp")
    return [dict(name="표본", value=s.get("n"), need=f">= {n_min}건", ok=(s.get("n") or 0) >= n_min),
            dict(name="승률 하한", value=s.get("win_lo"), need=f">= 원래 청산 {base.get('win_lo')}", ok=(s.get("win_lo") or 0) >= (base.get("win_lo") or 0)),
            dict(name="평균 손실 <= 평균 이익", value=f"{al if al is not None else 0} / {aw if aw is not None else '-'}bp", need=f"손실 <= {MAX_LOSS_TO_WIN}x 이익", ok=loss_ok(s)),
            dict(name="거래당 이익", value=s.get("mean_bp"), need=f">= {floor:.1f}bp", ok=s.get("mean_bp") is not None and s["mean_bp"] >= floor),
            dict(name="PF", value=s.get("pf"), need=f">= {pf_th}", ok=pf_ok(s, pf_th) if s.get("n") else False)]


def monthly(new: np.ndarray, base: np.ndarray, months: np.ndarray, min_n=STABLE_MIN_N) -> dict:
    """Month by month over the whole year (in and out of sample): a month counts when it has >= min_n trades in the new set;
    it is good when the new set's mean per trade >= the base's and its win rate >= the base's - WIN_TOL.
    Stable = good in >= STABLE_SHARE of >= STABLE_MIN_MONTHS counted months. new / base: returns with NaN where not taken."""
    rows = []
    for m in sorted(set(months)):
        k = months == m; a = new[k]; a = a[~np.isnan(a)]; b = base[k]; b = b[~np.isnan(b)]
        if len(a) < min_n or not len(b): continue
        good = a.mean() >= b.mean() and (a > 0).mean() >= (b > 0).mean() - WIN_TOL
        rows.append(dict(month=str(m), n=int(len(a)), win=round(float((a > 0).mean()), 3), base_win=round(float((b > 0).mean()), 3),
                         mean_bp=round(float(a.mean()) * 1e4, 1), base_mean_bp=round(float(b.mean()) * 1e4, 1), good=bool(good)))
    share = round(sum(r["good"] for r in rows) / len(rows), 3) if rows else None
    return dict(months=rows, counted=len(rows), share_good=share, stable=bool(rows) and len(rows) >= STABLE_MIN_MONTHS and share >= STABLE_SHARE)


def stable_check(mo: dict) -> dict:
    return dict(name="월별 안정성", value=f"{mo['share_good']:.0%} ({mo['counted']}개월)" if mo["share_good"] is not None else f"0개월",
                need=f">= {STABLE_SHARE:.0%} 의 달에서 원래 이상, {STABLE_MIN_MONTHS}개월 이상", ok=mo["stable"])


def paths(j: pd.DataFrame, load, cost_side) -> dict:
    """Arrays per trade: side, entry px, atr (fraction), H bars of open/high/low/close/funding, original exit bar."""
    out = {k: [] for k in ("idx", "side", "e", "atr", "o", "h", "l", "c", "f", "orig")}
    for coin, g in j.groupby("coin"):
        df = load(coin, "15m")
        o, hi, lo, cl = (df[k].values for k in ("open", "high", "low", "close"))
        fr = (df["hlfund_rate"].fillna(0.0).values / 4) if "hlfund_rate" in df else np.zeros(len(df))
        tr = np.maximum(hi - lo, np.maximum(abs(hi - np.r_[cl[0], cl[:-1]]), abs(lo - np.r_[cl[0], cl[:-1]])))
        atr = pd.Series(tr).rolling(14).mean().values / cl
        # entry / exit on the 15m bar that opens at or after the trade's own time: a 5m strategy's entry inside a 15m bar
        # waits for the next 15m open (up to 10 min later, at that open price). Exact match before 2026-10-21 dropped every
        # 5m trade off the 15m grid (ORB kept 282 of 1527 trades).
        i0 = df.index.searchsorted(pd.DatetimeIndex(g.entry), side="left"); ie = df.index.searchsorted(pd.DatetimeIndex(g.exit), side="left")
        ok = (i0 > 14) & (i0 + H < len(df)) & (ie > i0)
        for rid, a, b, s in zip(g.index[ok], i0[ok], ie[ok], g.side.values[ok]):
            out["idx"].append(rid); out["side"].append(s); out["e"].append(o[a]); out["atr"].append(atr[a - 1])
            for k, arr in (("o", o), ("h", hi), ("l", lo), ("c", cl), ("f", fr)): out[k].append(arr[a:a + H])
            out["orig"].append(min(b - a, H * 8))
            if b - a > H:                                              # original exit beyond the path: keep its close for the baseline
                out.setdefault("far", {})[len(out["idx"]) - 1] = (cl[b - 1], fr[a:b].sum())
    P = {k: np.asarray(v) for k, v in out.items() if k != "far"}; P["far"] = out.get("far", {}); P["cost"] = 2 * cost_side
    P["cf"] = np.cumsum(P["f"], axis=1) if len(P["e"]) else P["f"]
    return P


def first_hit(mask: np.ndarray) -> np.ndarray:
    """Index of the first True along axis 1, H when none."""
    any_ = mask.any(axis=1); return np.where(any_, mask.argmax(axis=1), H)


def evaluate(P: dict, tp, sl, T, sig, be=None, bars=False):
    s = P["side"][:, None]; e = P["e"]; a = P["atr"]
    up = s > 0
    sl_px = e * (1 - P["side"] * sl * a); tp_px = None if tp is None else e * (1 + P["side"] * tp * a)
    hit_sl = np.where(up, P["l"] <= sl_px[:, None], P["h"] >= sl_px[:, None])
    k_sl = first_hit(hit_sl)
    if tp_px is None: k_tp = np.full(len(e), H)
    else: k_tp = first_hit(np.where(up, P["h"] >= tp_px[:, None], P["l"] <= tp_px[:, None]))
    rows = np.arange(len(e))
    stop_px = np.broadcast_to(sl_px, (len(e),)).astype(float).copy()
    if be is not None:
        trig = e * (1 + P["side"] * be * a); lock = e * (1 + P["side"] * (np.broadcast_to(P["cost"], (len(e),)) + LOCK_BP / 1e4))
        k_be = first_hit(np.where(up, P["h"] >= trig[:, None], P["l"] <= trig[:, None]))
        after = np.arange(H)[None, :] > k_be[:, None]                   # from the bar after the trigger
        k_lk = first_hit(after & np.where(up, P["l"] <= lock[:, None], P["h"] >= lock[:, None]))
        use = k_lk < k_sl
        k_sl = np.where(use, k_lk, k_sl); stop_px = np.where(use, lock, stop_px)
    cut = np.full(len(e), T)
    if sig: cut = np.minimum(cut, np.maximum(P["orig"], 1))
    cut = np.minimum(cut, H)
    by_sl = (k_sl <= k_tp) & (k_sl < cut); by_tp = (k_tp < k_sl) & (k_tp < cut)
    k = np.where(by_sl, k_sl, np.where(by_tp, k_tp, cut - 1))
    o_k = P["o"][rows, np.minimum(k, H - 1)]
    sl_fill = np.where(P["side"] > 0, np.minimum(stop_px, o_k), np.maximum(stop_px, o_k))
    px = np.where(by_sl, sl_fill, np.where(by_tp, tp_px if tp_px is not None else 0.0, P["c"][rows, np.minimum(k, H - 1)]))
    fund = P["cf"][rows, np.minimum(k, H - 1)]
    ret = P["side"] * (px / e - 1) - P["cost"] - P["side"] * fund
    return (ret, k + 1) if bars else ret


def original(P: dict) -> np.ndarray:
    rows = np.arange(len(P["e"])); k = np.minimum(P["orig"], H) - 1
    px = P["c"][rows, k].astype(float); fund = P["cf"][rows, k].astype(float)
    for i, (c, fs) in P["far"].items(): px[i] = c; fund[i] = fs
    return P["side"] * (px / P["e"] - 1) - P["cost"] - P["side"] * fund


RULES = [dict(tp=tp, sl=sl, T=T, sig=sig, be=be) for tp, sl, T, sig, be in itertools.product(TP, SL, TB, SIG, BE)]


def choose(R: np.ndarray, base: np.ndarray, is_m: np.ndarray, min_is=MIN_IS, Hd: np.ndarray | None = None, base_hold: np.ndarray | None = None,
           months: np.ndarray | None = None) -> dict:
    """R: rules x trades returns, Hd: rules x trades bars held. the owner's order (2026-10-21): 1 win rate (IS Wilson lower bound),
    2 among rules within WIN_TOL of the best, the most earned per unit that can be lost (ev_per_risk), 3 the shorter hold.
    Then validate OOS against the original exit."""
    oos_m = ~is_m; n_is, n_oos = int(is_m.sum()), int(oos_m.sum())
    hd = lambda ri, m: None if Hd is None else Hd[ri][m]
    b_is = stats(base[is_m], None if base_hold is None else base_hold[is_m]); b_oos = stats(base[oos_m], None if base_hold is None else base_hold[oos_m])
    res = dict(n_is=n_is, n_oos=n_oos, original=dict(is_=b_is, oos=b_oos))
    if n_is < min_is or n_oos < MIN_OOS:
        return dict(res, status="insufficient", rule=None, why=f"표본 부족 (앞 {n_is}건, 뒤 {n_oos}건)")
    floor = lambda b: max(MIN_EDGE_BP, KEEP_EDGE * b["mean_bp"]) if b["mean_bp"] is not None and b["mean_bp"] > 0 else MIN_EDGE_BP
    f_is, f_oos = floor(b_is), floor(b_oos); res.update(edge_floor_is=round(f_is, 2), edge_floor_oos=round(f_oos, 2))
    ok_rules = []
    for ri, r in enumerate(R):
        s = stats(r[is_m], hd(ri, is_m))
        if s["mean_bp"] is None or s["mean_bp"] < f_is or not pf_ok(s, PF_IS) or not loss_ok(s): continue
        ok_rules.append((ri, s))
    best = None
    if ok_rules:
        top = max(s["win_lo"] for _, s in ok_rules)
        short = [(ri, s) for ri, s in ok_rules if s["win_lo"] >= top - WIN_TOL]
        ri, s = max(short, key=lambda x: (x[1]["sum_bp"], x[1]["ev_per_risk"] if x[1]["ev_per_risk"] is not None else 1e9, -(x[1]["hold_bars"] or 0)))
        best = (None, ri, s); res["shortlist"] = len(short)
    if best is None:
        return dict(res, status="not_better", rule=None, why=f"앞 구간에서 거래당 {f_is:.1f}bp 이상·PF {PF_IS} 이상·평균 손실 <= 평균 이익을 지키는 청산 규칙 없음")
    ri, s_is = best[1], best[2]; s_oos = stats(R[ri][oos_m], hd(ri, oos_m))
    ck = checks(s_oos, b_oos, f_oos, PF_OOS, MIN_OOS)
    ck.append(dict(name="누적 이익", value=f"{s_oos['sum_bp']} vs 원래 {b_oos['sum_bp']}bp", need="원래 청산 이상 (owner: 1회성보다 누적)", ok=(s_oos["sum_bp"] or 0) >= (b_oos["sum_bp"] or 0)))
    mo = monthly(R[ri], base, months) if months is not None else None
    if mo is not None: ck.append(stable_check(mo))
    ok = all(c["ok"] for c in ck)
    why = [f"{'' if c['name'] == '월별 안정성' else '뒤 구간 '}{c['name']} {c['value']} (기준 {c['need']})" for c in ck if not c["ok"]]
    return dict(res, status="validated" if ok else "not_better", rule=dict(RULES[ri]), is_=s_is, oos=s_oos, monthly=mo,
                verdict=dict(checks=ck, is_checks=checks(s_is, b_is, f_is, PF_IS, min_is)), why=" · ".join(why) or "앞·뒤 구간 모두 통과")


def fit(j: pd.DataFrame, load, cost_side_of, split, plan_cfg: dict | None = None) -> dict:
    """plan_cfg (config/scoring.json plan): also replay the default plan live judge uses when no rule is validated, stored
    per strategy as default_plan {is_, oos} (plan.loss_evidence reads it)."""
    out = {}
    for strat, g in j.groupby("strategy"):
        P = paths(g, load, 0.0)
        if len(P["e"]) == 0: continue
        coins = g.loc[P["idx"], "coin"].values
        P["cost"] = 2 * np.array([cost_side_of(c) for c in coins])
        ev = [evaluate(P, **r, bars=True) for r in RULES]
        R = np.stack([x[0] for x in ev]); Hd = np.stack([x[1] for x in ev]); base = original(P); bh = np.minimum(P["orig"], H * 8)
        is_m = (pd.DatetimeIndex(g.loc[P["idx"], "entry"]) < split)
        mon = pd.DatetimeIndex(g.loc[P["idx"], "entry"]).strftime("%Y-%m").values
        res = choose(R, base, np.asarray(is_m), MIN_IS, Hd, bh, mon)
        vol = g.loc[P["idx"], "f_vol"].values; res["by_vol"] = {}
        for b in sorted(set(vol) - {"na"}):
            m = vol == b
            if (m & is_m).sum() >= MIN_BUCKET_IS and (m & ~is_m).sum() >= MIN_OOS:
                rb = choose(R[:, m], base[m], np.asarray(is_m)[m], MIN_BUCKET_IS, Hd[:, m], bh[m], mon[m])
                res["by_vol"][b] = {k: rb[k] for k in ("status", "rule", "is_", "oos", "original", "why", "n_is", "n_oos", "verdict", "monthly") if k in rb}
        res["n_paths"] = int(len(P["e"])); res["n_journal"] = int(len(g))
        if plan_cfg:
            dr, dh = default_plan(P, plan_cfg); im = np.asarray(is_m)
            res["default_plan"] = dict(is_=stats(dr[im], dh[im]), oos=stats(dr[~im], dh[~im]))
            if res.get("status") != "validated": res["fallback"] = fallback(R, Hd, dr, dh, im, mon)
        out[strat] = res
    return out


FALLBACK = [dict(tp=None, sl=sl, T=max(TB), sig=True, be=None) for sl in (2.0, 3.0, 4.0)]


def fallback(R: np.ndarray, Hd: np.ndarray, dr: np.ndarray, dh: np.ndarray, is_m: np.ndarray, months: np.ndarray | None = None) -> dict:
    """The exit a plan uses when no rule beat the strategy's own exit (2026-10-21). Candidates: the default 1-2-3R plan
    (default_plan) and the strategy's own signal exit with a safety stop (FALLBACK: no take profit, stop 2 / 3 / 4 x ATR,
    64 bars at most). These need not beat the original exit (the original has no stop, so a plan cannot copy it); they must
    keep the money. Choice in sample, the owner's order: candidates with n >= MIN_IS, a positive sum and average loss <= average win;
    the highest Wilson lower bound of the win rate, within WIN_TOL of it the highest cumulative sum. Validation out of
    sample: n >= MIN_OOS, positive sum, average loss <= average win. kind = default (the plan as it is) or rule (a FALLBACK
    rule, then returned by rule_for so plans, entry filters, tilts and the account replay all use it)."""
    oos = ~is_m; cands = [("default", None, dr, dh)] + [("rule", r, R[RULES.index(r)], Hd[RULES.index(r)]) for r in FALLBACK]
    tried = []
    for kind, rule, r, h in cands:
        a, b = stats(r[is_m], h[is_m]), stats(r[oos], h[oos])
        tried.append(dict(kind=kind, rule=rule, is_=a, oos=b, ok_is=a["n"] >= MIN_IS and a["sum_bp"] > 0 and loss_ok(a)))
    ok = [t for t in tried if t["ok_is"]]
    if not ok: return dict(status="none", kind=None, rule=None, tried=tried, why="앞 구간에서 누적 이익과 평균 손실 <= 평균 이익을 지키는 대체 청산 없음")
    top = max(t["is_"]["win_lo"] for t in ok)
    best = max([t for t in ok if t["is_"]["win_lo"] >= top - WIN_TOL], key=lambda t: t["is_"]["sum_bp"])
    o = best["oos"]
    ck = [dict(name="표본", value=o["n"], need=f">= {MIN_OOS}건", ok=o["n"] >= MIN_OOS), dict(name="누적 이익", value=o["sum_bp"], need="> 0bp", ok=o["sum_bp"] > 0),
          dict(name="평균 손실 <= 평균 이익", value=f"{o['avg_loss_bp']} / {o['avg_win_bp']}bp", need="손실 <= 이익", ok=loss_ok(o))]
    good = all(c["ok"] for c in ck)
    why = " · ".join(f"뒤 구간 {c['name']} {c['value']} (기준 {c['need']})" for c in ck if not c["ok"]) or "앞·뒤 구간 통과"
    return dict(status="validated" if good else "none", kind=best["kind"], rule=best["rule"], is_=best["is_"], oos=o, checks=ck, why=why, tried=tried)


def rule_for(exits: dict, strategy: str, vol_bucket: str | None) -> tuple[dict | None, str]:
    """The rule to use now: the volatility bucket's if validated, else the strategy's, else the validated fallback rule
    (signal exit + safety stop), else None (the default plan)."""
    x = (exits or {}).get(strategy) or {}
    if x.get("holdout_status") == "fail": return None, f"{strategy} · 청산 규칙 holdout 실패 (원래 청산)"
    b = (x.get("by_vol") or {}).get(vol_bucket or "")
    if b and b.get("status") == "validated": return b["rule"], f"{strategy} · 변동성 {vol_bucket}"
    if x.get("status") == "validated": return x["rule"], f"{strategy} · 전체"
    f = x.get("fallback") or {}
    if f.get("status") == "validated" and f.get("kind") == "rule": return f["rule"], f"{strategy} · 대체 청산 (신호 청산 + 손절 {f['rule']['sl']}×ATR)"
    return None, f"{strategy} · 검증된 청산 규칙 없음"


def default_plan(P: dict, plan: dict) -> tuple[np.ndarray, np.ndarray]:
    """The default paper plan (config/scoring.json plan: stop stop_atr x ATR, take profits at tp_r x R in tp_ratio parts, stop to
    entry after the break-even take profit, trailing stop trail_atr x ATR after the 2nd, time exit after time_stop_bars), the
    plan live judge makes when a strategy has no validated exit rule (lib/learn/plan.make_plan / step_plan), replayed on the
    same 15m paths with the same conservative accounting as evaluate(): stop first when a bar touches both, the stop fills at
    the stop or the worse open on a gap, take profits at their price. Returns (return per unit notional after cost and
    funding, bars held). Before 2026-10-21 this plan was never backtested; loss_evidence used the strategy's own exit instead."""
    n = len(P["e"]); sa, tpr, rat = plan["stop_atr"], plan["tp_r"], plan["tp_ratio"]
    be_r, tr, T = plan["break_even_at_r"], plan["trail_atr"], min(plan["time_stop_bars"], H)
    out, hold = np.zeros(n), np.zeros(n, dtype=int)
    cost = np.broadcast_to(P["cost"], (n,))
    for i in range(n):
        s, e, a = P["side"][i], P["e"][i], P["atr"][i]; R = sa * a
        stop = e * (1 - s * R); tps = [e * (1 + s * r * R) for r in tpr]; done = [False] * len(tps)
        rem, real, trailing, k = 1.0, 0.0, False, T - 1
        for b in range(T):
            o, hi, lo, c = P["o"][i, b], P["h"][i, b], P["l"][i, b], P["c"][i, b]
            if (lo <= stop) if s > 0 else (hi >= stop):
                px = min(stop, o) if s > 0 else max(stop, o)
                real += s * (px / e - 1) * rem; rem = 0.0; k = b; break
            for t, lvl in enumerate(tps):
                if done[t] or not ((hi >= lvl) if s > 0 else (lo <= lvl)): continue
                q = min(rat[t], rem) if t < min(2, len(rat)) else rem
                real += s * (lvl / e - 1) * q; rem -= q; done[t] = True
                if tpr[t] >= be_r and s * e > s * stop: stop = e
                if t == 1: trailing = True
            if rem <= 1e-9: k = b; break
            if trailing:
                new = hi - tr * a * e if s > 0 else lo + tr * a * e
                if s * new > s * stop: stop = new
            if b == T - 1: real += s * (c / e - 1) * rem; rem = 0.0
        out[i] = real - cost[i] - s * P["cf"][i, k]; hold[i] = k + 1
    return out, hold
