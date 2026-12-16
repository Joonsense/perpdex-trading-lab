"""One real wallet, many strategies (owner 2026-10-29 "전략은 다양하게 트랙킹하지만 실제 거래는 1개의 지갑으로"). RESEARCH ONLY:
reads the 3-year trade sets other lab studies already build, writes state/lab/one_wallet.json and a chronicle line; changes no
wallet, config, plan or order.

Question: what does sharing one $90 Lighter sub-account cost when more than one strategy may trade it? The live account takes
$10 a trade and 2 at once (executor [live_small] gross $25), one position per coin, first signal wins, a shared daily loss
stop ($1, config/live_lighter.json live). The study replays every signal in entry order through that account and records
for each one: taken, or blocked by day_stop / same_coin_same_side / same_coin_opposite (netting would cancel both) /
slots_full, and what the blocked trade would have made.

Trades: liquidation_cascade_fade = lab.apr_frontier.trades (the registered fade, original exit, 6 base coins, 3 years);
oi_funding_squeeze = lab.second_stream.trades (journal, 8h hold, same coins and years). Years y1 2023-10..2024-09,
y2 2024-10..2025-09 (both untouched by any fit), y3 2025-10..2026-09 (the backtest year).

Scenarios: fade_neg (the live design: funding-negative fade only), fade_all, squeeze, one_wallet (fade_all + squeeze share
2 slots), one_wallet_neg (fade_neg + squeeze), two_wallets (fade_all and squeeze each in their own 2-slot account: the
reference that nothing is blocked by the other strategy; needs twice the money).

READING RULE, fixed before the first run (proposal, the split decision stays the owner's): split one wallet into per-strategy
sub-accounts only when sharing costs at least SPLIT_COST of the two-wallet profit in 2 of the 3 years, or when
same_coin_opposite blocks reach SPLIT_OPPOSITE of all signals. Otherwise one wallet stays. pair_same (share of 2-position
moments where both slots point the same way) is reported as concentration, never as a split reason."""
from __future__ import annotations
import json, os, time
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
NOTIONAL, SLOTS, DAY_STOP_USD = 10.0, 2, 1.0          # config/live_lighter.json live: $10 x 2 at once, daily loss $1
SPLIT_COST, SPLIT_OPPOSITE = 0.25, 0.10
ORDER = {"liquidation_cascade_fade": 0, "oi_funding_squeeze": 1}   # same-minute tie: the registered strategy first
SWEEP = (2, 3, 4, 6)                                   # slots at $10: gross $20 / $30 / $40 / $60 on the $90 account
REASONS = ("day_stop", "same_coin_same_side", "same_coin_opposite", "slots_full")


def simulate(sig: pd.DataFrame, slots: int = SLOTS, notional: float = NOTIONAL, day_stop_usd: float | None = DAY_STOP_USD) -> pd.DataFrame:
    """sig: strategy, coin, side, entry, exit, bp. Returns sig in entry order with `taken`, `why` (block reason or ''),
    `pnl` (USD, taken only) and `pair_same` (on a taken entry that fills the last slot: both slots the same side)."""
    s = sig.assign(_o=sig.strategy.map(ORDER).fillna(9)).sort_values(["entry", "_o", "coin"], kind="stable").drop(columns="_o").reset_index(drop=True)
    open_, taken, why, pnl, pair = [], [], [], [], []          # open_: [exit, coin, side, usd]
    realized = {}                                              # UTC day -> realized USD (closed that day)
    for e, x, c, sd, b in zip(s.entry, s.exit, s.coin, s.side, s.bp):
        open_.sort(key=lambda r: r[0])
        while open_ and open_[0][0] <= e:
            te, _, _, u = open_.pop(0); realized[te.floor("D")] = realized.get(te.floor("D"), 0.0) + u
        r = ""
        if day_stop_usd is not None and realized.get(e.floor("D"), 0.0) <= -day_stop_usd: r = "day_stop"
        elif any(o[1] == c for o in open_): r = "same_coin_same_side" if any(o[1] == c and o[2] == sd for o in open_) else "same_coin_opposite"
        elif len(open_) >= slots: r = "slots_full"
        ok = r == ""; u = notional * b / 1e4 if ok else 0.0
        pair.append(all(o[2] == sd for o in open_) if ok and slots > 1 and len(open_) == slots - 1 else None)
        if ok: open_.append([x, c, sd, u])
        taken.append(ok); why.append(r); pnl.append(u)
    return s.assign(taken=taken, why=why, pnl=pnl, pair_same=pair)


def _curve(r: pd.DataFrame) -> dict:
    t = r[r.taken].sort_values("exit")
    if t.empty: return dict(mdd_usd=0.0, worst_day_usd=0.0)
    eq = t.pnl.cumsum().values; mdd = float(np.min(eq - np.maximum.accumulate(np.r_[0.0, eq])[1:])) if len(eq) else 0.0
    wd = float(t.groupby(t.exit.dt.floor("D")).pnl.sum().min())
    return dict(mdd_usd=round(min(mdd, 0.0), 2), worst_day_usd=round(min(wd, 0.0), 2))


def summarize(r: pd.DataFrame) -> dict:
    out = {}
    for y, g in [("all", r)] + sorted(r.groupby("year")):
        tk = g[g.taken]; bl = g[~g.taken]; ps = g.pair_same.dropna()
        out[y] = dict(signals=len(g), taken=len(tk), pnl_usd=round(float(tk.pnl.sum()), 2),
                      taken_by=tk.strategy.value_counts().to_dict(),
                      blocked={k: int((g.why == k).sum()) for k in REASONS if (g.why == k).any()},
                      blocked_mean_bp=round(float(bl.bp.mean()), 1) if len(bl) else None,
                      blocked_usd=round(float((bl.bp * NOTIONAL / 1e4).sum()), 2),
                      taken_mean_bp=round(float(tk.bp.mean()), 1) if len(tk) else None,
                      pair_same=round(float(ps.mean()), 3) if len(ps) else None, long_share=round(float((tk.side > 0).mean()), 3) if len(tk) else None,
                      **_curve(g))
    return out


def signals(sw: str = SW) -> pd.DataFrame:
    from lab import apr_frontier as AF, second_stream as SS
    f = AF.trades(sw)
    fade = pd.DataFrame(dict(strategy="liquidation_cascade_fade", coin=f.coin, side=f.side, entry=pd.DatetimeIndex(f.entry),
                             exit=pd.DatetimeIndex(f.entry) + f.bars_original.astype(int) * AF.BAR, bp=f.bp_original, year=f.year,
                             fund_neg=(f.f_fund == "neg").values))
    t = SS.trades(sw); q = t[t.strategy == "oi_funding_squeeze"]
    sq = pd.DataFrame(dict(strategy="oi_funding_squeeze", coin=q.coin, side=q.side, entry=q.entry, exit=q.exit, bp=q.bp, year=q.year, fund_neg=False))
    return pd.concat([fade, sq], ignore_index=True)


def verdict(sc: dict) -> dict:
    """The reading rule above, applied to the scenario summaries."""
    yrs = [y for y in ("y1", "y2", "y3") if y in sc["two_wallets"]]
    cost = {}
    for y in yrs:
        two = sc["two_wallets"][y]["pnl_usd"]; one = sc["one_wallet"][y]["pnl_usd"]
        cost[y] = round((two - one) / two, 3) if two > 0 else None
    heavy = sum(1 for v in cost.values() if v is not None and v >= SPLIT_COST)
    a = sc["one_wallet"]["all"]; opp = a["blocked"].get("same_coin_opposite", 0) / max(1, a["signals"])
    split = heavy >= 2 or opp >= SPLIT_OPPOSITE
    why = (f"공유 비용 (두 지갑 대비 이익 감소) {', '.join(f'{y} {v:.0%}' if v is not None else f'{y} -' for y, v in cost.items())} · "
           f"같은 코인 반대 방향 막힘 {opp:.1%} → " + ("나눔 조건 충족 (운영자 결정)" if split else "지갑 1개 유지 (나눔 조건 미달)"))
    return dict(split=split, share_cost=cost, years_over=heavy, opposite_share=round(opp, 4), why=why,
                rule=dict(split_cost=SPLIT_COST, split_opposite=SPLIT_OPPOSITE, years_needed=2))


def run(sw: str = SW, sig: pd.DataFrame | None = None) -> dict:
    sig = signals(sw) if sig is None else sig
    fade = sig[sig.strategy == "liquidation_cascade_fade"]; sq = sig[sig.strategy == "oi_funding_squeeze"]
    neg = fade[fade.fund_neg]
    runs = dict(fade_neg=simulate(neg), fade_all=simulate(fade), squeeze=simulate(sq),
                one_wallet=simulate(pd.concat([fade, sq])), one_wallet_neg=simulate(pd.concat([neg, sq])))
    sc = {k: summarize(v) for k, v in runs.items()}
    a, b = sc["fade_all"], sc["squeeze"]                      # two wallets = each strategy alone, summed (twice the money)
    sc["two_wallets"] = {y: dict(signals=a[y]["signals"] + b[y]["signals"], taken=a[y]["taken"] + b[y]["taken"],
                                 pnl_usd=round(a[y]["pnl_usd"] + b[y]["pnl_usd"], 2)) for y in a if y in b}
    sweep = {}                                                # the 2-slot cap is the executor's [live_small] gross $25, not a choice of this study
    for name, base in (("fade_neg", neg), ("one_wallet", pd.concat([fade, sq]))):
        sweep[name] = {}
        for n in SWEEP:
            z = summarize(simulate(base, slots=n))
            sweep[name][n] = dict(gross_usd=n * NOTIONAL, **{y: {f: z[y].get(f) for f in ("taken", "pnl_usd", "mdd_usd", "worst_day_usd", "taken_mean_bp", "blocked_mean_bp")} for y in z})
    ow = runs["one_wallet"]                                   # who blocks whom inside the shared wallet
    cross = {}
    for st in ORDER:
        mine = ow[(ow.strategy == st) & (ow.why.isin(["slots_full", "same_coin_same_side", "same_coin_opposite"]))]
        alone = runs["fade_all" if st == "liquidation_cascade_fade" else "squeeze"]
        cross[st] = dict(blocked_shared=len(mine), blocked_alone=int((~alone.taken & (alone.why != "day_stop")).sum()),
                         lost_usd=round(float((mine.bp * NOTIONAL / 1e4).sum()), 2))
    out = dict(at=time.time(), account=dict(notional=NOTIONAL, slots=SLOTS, day_stop_usd=DAY_STOP_USD, one_per_coin=True, first_signal_wins=True),
               scenarios=sc, cross=cross, sweep=sweep, verdict=verdict(sc),
               note="연구 전용: 지갑·설정·주문 변경 없음. 3년 기록 재생 (y1·y2 미사용 구간, y3 백테스트 해). 나눔 결정은 owner")
    os.makedirs(f"{sw}/state/lab", exist_ok=True)
    p = f"{sw}/state/lab/one_wallet.json"; tmp = p + ".tmp"; json.dump(out, open(tmp, "w"), ensure_ascii=False, default=str); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "one_wallet_slots", dict(verdict=out["verdict"], all={k: {f: v["all"].get(f) for f in ("taken", "pnl_usd", "blocked", "pair_same")} for k, v in sc.items()}))
    except Exception: pass   # noqa: BLE001
    return out


if __name__ == "__main__":
    import sys
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
    r = run()
    for k, v in r["scenarios"].items():
        print(k, {y: {f: x.get(f) for f in ("signals", "taken", "pnl_usd", "blocked", "blocked_mean_bp", "pair_same", "long_share", "mdd_usd", "worst_day_usd") if f in x} for y, x in v.items()})
    print("cross", r["cross"]); print(r["verdict"]["why"])
    for k, v in r["sweep"].items():
        for n, x in v.items(): print("sweep", k, n, {y: (x[y]["taken"], x[y]["pnl_usd"], x[y]["mdd_usd"], x[y]["worst_day_usd"], x[y]["taken_mean_bp"], x[y]["blocked_mean_bp"]) for y in ("all", "y1", "y2", "y3")})
