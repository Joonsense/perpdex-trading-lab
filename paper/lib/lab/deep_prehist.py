"""The proposal on two earlier bear-market years (2026-10-25, "트레이딩 자동시스템 APY/APR 초고도화"). RESEARCH ONLY: public
archive data into state/lab/deep/clean, results into state/lab/deep_prehist.json and a chronicle line; changes no rule, verdict,
program, freeze or order.

Why: every number behind the proposal (lab.apr_frontier, lab.second_stream proposal_v2) comes from 2023-10..2026-09, a bull
market. The fade is 98 % long. The same public archive goes back to 2021, so two more years the system never used exist:
  y1 2021-10..2022-09 (LUNA, 3AC), y2 2022-10..2023-09 (FTX). Both bear years.
Same data sources and code: lab.prehist_x.fetch (Binance 5m klines, daily OI, Binance funding; HL funding did not exist, so the
Binance 8 h rate / 8), lab.apr_frontier._replay for the base coins (money/backtest lib pointed here, SUI not listed then),
lab.prehist_x.replay for the extended coins listed then, learn.journal.build for oi_funding_squeeze, apr_frontier.simulate for
dollars (its YEARS pointed at these two years for the call), second_stream.drift for the direction control. Costs are today's
Lighter costs (the cost then is unknown). LUNA and FTT, which died in these years, are run apart (information): the coin lists
were chosen among coins alive today.
Reading, fixed before the result: chronicle decision deep_prehistory_rule."""
from __future__ import annotations
import json, os, sys, time
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
DEEP = f"{SW}/state/lab/deep/clean"
YEARS = [("y1", "2021-10-01", "2022-10-01"), ("y2", "2022-10-01", "2023-10-01")]
START, END = pd.Timestamp(YEARS[0][1], tz="UTC"), pd.Timestamp(YEARS[-1][2], tz="UTC")
MONTHS = [str(p) for p in pd.period_range("2021-09", "2023-09", freq="M")]
BASE = ("BTC", "ETH", "SOL", "XRP", "DOGE", "SUI")
DEAD = ("LUNA", "FTT")
DEAD_COST_SIDE = 5e-4                    # the extended coins' admission ceiling (10 bp round trip): an unknown coin at the worst cost let in
FRAC, CAP = 0.12, 3
REF = dict(fade_only=dict(mdd=8.3), v2=dict(mdd=12.15))     # three-year worst-seed drawdowns the rule scales (x MDD_X)
MDD_X, WORST_DAY = 1.5, -8.0


def fetch(coins=None, out: str = DEEP) -> list:
    from concurrent.futures import ThreadPoolExecutor
    from lab import prehist_x as PX
    coins = coins or list(BASE) + PX.coins() + list(DEAD); rep = []
    with ThreadPoolExecutor(8) as pool:
        for c in coins:
            t0 = time.time()
            try: r = PX.fetch(c, pool, out=out, months=MONTHS, first_day="2021-09-01", last_day="2023-09-30")
            except Exception as e: r = dict(coin=c, ok=False, why=f"{type(e).__name__}: {e}"[:200])   # noqa: BLE001
            print(time.strftime("%H:%M:%S"), r, f"{time.time() - t0:.0f}s", flush=True); rep.append(r)
    return rep


def have(sw: str, c: str) -> bool:
    return os.path.exists(f"{DEEP.replace(SW, sw)}/{c}_5m.pkl")


class _Point:
    """money/backtest lib and apr_frontier.YEARS pointed at the deep archive for the block; both restored after."""
    def __init__(self, sw: str): self.sw = sw
    def __enter__(self):
        from zoo import evaluate as E
        from lab import apr_frontier as AF
        self.BL, self.AF = E.BL, AF
        self.saved = (self.BL.CLEAN, self.BL.START, self.BL.END, list(self.BL.COINS), AF.YEARS)
        self.BL.CLEAN, self.BL.START, self.BL.END = DEEP.replace(SW, self.sw), START - pd.Timedelta(days=30), END
        self.BL.COINS[:] = [c for c in BASE if have(self.sw, c)]; AF.YEARS = YEARS; self.BL._cache.clear()
        return self
    def __exit__(self, *a):
        self.BL.CLEAN, self.BL.START, self.BL.END, coins, self.AF.YEARS = self.saved
        self.BL.COINS[:] = coins; self.BL._cache.clear()


def _year(e) -> np.ndarray:
    e = pd.DatetimeIndex(e)
    return np.select([e < pd.Timestamp(y[2], tz="UTC") for y in YEARS], [y[0] for y in YEARS], "out")


def _frame(t: pd.DataFrame) -> pd.DataFrame:
    from lab.apr_frontier import BAR, EVENT_GAP
    t = t[(t.entry >= START) & (t.entry < END)].sort_values("entry").reset_index(drop=True)
    d = t.decided.values; lo = d - np.timedelta64(int(3 * BAR.total_seconds()), "s")
    t["coins_1h"] = [t.coin[(d >= a) & (d <= b)].nunique() for a, b in zip(lo, d)]
    t["event"] = np.cumsum(np.r_[False, np.diff(t.entry.values) > np.timedelta64(int(EVENT_GAP.total_seconds()), "s")])
    t["year"] = _year(t.entry)
    return t


def fade_trades(sw: str = SW, dead: bool = False) -> pd.DataFrame:
    """Base coins (universe base) and the extended coins listed then (universe x), both exits; dead: LUNA / FTT too (universe dead)."""
    from lab import apr_frontier as AF, prehist_x as PX
    from learn import xcoins as XC
    with _Point(sw):
        base = AF._replay(sw, None).assign(universe="base")
    ld = lambda c, tf="5m": XC.load(c, tf, out=DEEP.replace(SW, sw), start=START - pd.Timedelta(days=30), end=END)
    xs = [c for c in PX.coins(sw) if have(sw, c)]
    x = PX.replay(sw, xs, ld).assign(universe="x") if xs else pd.DataFrame()
    d = dead_trades(sw).assign(universe="dead") if dead else pd.DataFrame()
    return _frame(pd.concat([base, x, d], ignore_index=True))


def dead_trades(sw: str = SW) -> pd.DataFrame:
    from lab import prehist_x as PX
    from learn import xcoins as XC
    cs = [c for c in DEAD if have(sw, c)]
    if not cs: return pd.DataFrame()
    ld = lambda c, tf="5m": XC.load(c, tf, out=DEEP.replace(SW, sw), start=START - pd.Timedelta(days=30), end=END)
    return PX.replay(sw, cs, ld, cost_of=lambda c: DEAD_COST_SIDE)


def squeeze_trades(sw: str = SW) -> pd.DataFrame:
    from zoo import registry as R
    from learn import journal as J
    with _Point(sw):
        j = J.build({"oi_funding_squeeze": R.load()["oi_funding_squeeze"]})
    t = j[["strategy", "coin", "entry", "exit", "side", "pnl"]].copy()
    for k in ("entry", "exit"): t[k] = pd.DatetimeIndex(t[k])
    t["bp"] = t.pnl * 1e4; t["year"] = _year(t.entry)
    return t[t.year != "out"].sort_values("entry").reset_index(drop=True)


def closes(sw: str, coins) -> dict:
    # (safe: local files written by this repo's fetch above, not downloaded pickles)
    return {c: pd.read_pickle(f"{DEEP.replace(SW, sw)}/{c}_5m.pkl").close.resample("1h").last().ffill() for c in coins if have(sw, c)}


def oi_from(sw: str) -> dict:
    """First bar with OI per coin (the archive's metrics start later for some coins: no fade signal before it)."""
    out = {}
    for f in sorted(os.listdir(DEEP.replace(SW, sw))):
        if f.endswith("_5m.pkl"):
            oi = pd.read_pickle(f"{DEEP.replace(SW, sw)}/{f}").oi.dropna()   # (safe: local file written by fetch above)
            out[f[:-7]] = str(oi.index[0])[:10] if len(oi) else None
    return out


CAND_EXITS, CAND_FILTERS, CAND_CAPS, CAND_B = ("validated", "original"), ("none", "c2", "c3", "fund_neg"), (2, 3, 4, 6), (4, 6)


def candidates(a: pd.DataFrame) -> list:
    """Chronicle decision deep_candidates_rule: the candidates already measured on the three bull years, as they were (12 %,
    base + extended coins). Call inside _Point for the deep years; outside it for apr_frontier's three years."""
    from lab import apr_frontier as AF
    rows = []
    for e in CAND_EXITS:
        for f in CAND_FILTERS:
            for c in CAND_CAPS:
                rows.append(dict(name=f"{e}·{f}·{c}", **_pick(AF.run_config(a, e, f, c, FRAC))))
    n = a.groupby("decided").coin.transform("size").values                 # signals on the same decision bar (trade records)
    for b in CAND_B:
        rows.append(dict(name=f"original·B{b}·3", **_pick(AF.run_config(a[n < b].reset_index(drop=True), "original", "none", CAP, FRAC))))
    return rows


def _deep_ok(r: dict) -> bool:
    return all(v > 0 for v in r["apr_by_year"].values()) and r["mdd_worst_seed_pct"] <= MDD_X * REF["fade_only"]["mdd"] and r["worst_day_pct"] >= WORST_DAY


def candidate_map(sw: str = SW, a: pd.DataFrame | None = None) -> dict:
    from lab import apr_frontier as AF
    a = fade_trades(sw) if a is None else a
    with _Point(sw):
        deep = {r["name"]: r for r in candidates(a)}
    bull = {r["name"]: r for r in candidates(AF.combined(sw, AF.trades(sw)))}
    rows = []
    for k, d in deep.items():
        b = bull[k]
        rows.append(dict(name=k, deep={x: d[x] for x in ("apr_by_year", "apr_2y", "mdd_worst_seed_pct", "worst_day_pct", "taken", "mean_bp_taken")},
                         bull={x: b[x] for x in ("apr_by_year", "apr_2y", "mdd_worst_seed_pct", "worst_day_pct", "taken", "mean_bp_taken")},
                         deep_ok=_deep_ok(d), bull_beats_now=b["apr_2y"] > bull["validated·none·2"]["apr_2y"] and b["apr_by_year"]["y3"] > 0))
    for r in rows: r["review"] = r["deep_ok"] and r["bull_beats_now"]
    rows.sort(key=lambda r: -(r["deep"]["apr_2y"] + r["bull"]["apr_2y"]))
    good = [r["name"] for r in rows if r["review"]]
    res = dict(at=time.time(), rows=rows, review=good, status="두 기간 통과 후보 있음" if good else "두 기간 통과 후보 없음",
               why=(f"하락장 통과 {sum(r['deep_ok'] for r in rows)}/{len(rows)}개 · 두 기간 모두: " + (", ".join(good) or "없음")
                    + " · 하락장 최고 " + (lambda r: f"{r['name']} 연 {r['deep']['apr_by_year']['y1']:+.1f}·{r['deep']['apr_by_year']['y2']:+.1f}% 낙폭 {r['deep']['mdd_worst_seed_pct']}%")(max(rows, key=lambda r: r["deep"]["apr_2y"]))))
    p = f"{sw}/state/lab/deep_candidates.json"; tmp = p + ".tmp"
    json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1, default=str); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "deep_candidates", dict(status=res["status"], why=res["why"], review=good,
                                                      table={r["name"]: dict(deep=r["deep"]["apr_by_year"], deep_mdd=r["deep"]["mdd_worst_seed_pct"], bull_2y=r["bull"]["apr_2y"], bull_y3=r["bull"]["apr_by_year"]["y3"]) for r in rows}))
    except Exception: pass   # noqa: BLE001
    return res


LADDER = (0.12, 0.18, 0.24)


def five_year(sw: str = SW) -> dict:
    """Chronicle decision five_year_rule: fade_fund_neg per trade on the bear years, and the candidate map over five years
    (compound of the two bear years and apr_frontier's three), with a notional ladder for the best ratio (information)."""
    from lab import apr_frontier as AF, prehist as PH
    from learn import apy as AP
    a = fade_trades(sw); cm = json.load(open(f"{sw}/state/lab/deep_candidates.json"))
    neg = (a.f_fund == "neg").values; ft = {}
    for u, m0 in (("base", (a.universe == "base").values), ("all", np.ones(len(a), bool))):
        yr = {y: dict(fund_neg=PH._stats(a.bp_original.values[m0 & neg & (a.year == y).values]), plain_mean_bp=PH._stats(a.bp_original.values[m0 & (a.year == y).values])["mean_bp"]) for y in ("y1", "y2")}
        s = PH._stats(a.bp_original.values[m0 & neg]); c = json.load(open(f"{sw}/config/forward_watch.json"))["watch"]["fade_fund_neg"]["criteria"]
        eff = all((v["fund_neg"]["mean_bp"] or -1e9) > max(0, v["plain_mean_bp"] or 0) for v in yr.values())
        ft[u] = dict(all=s, by_year=yr, filter="필터 유효" if eff else "필터 효과 없음",
                     status="하락장에서도 유지" if eff and PH._pass(s, c) else "등록 잣대 미달" if eff else "하락장에서 미달")
    park = AP.hurdle(sw)["apy_pct"]; rows = []
    for x in cm["rows"]:
        ys = list(x["deep"]["apr_by_year"].values()) + list(x["bull"]["apr_by_year"].values())
        g = float(np.prod([1 + v / 100 for v in ys])); cagr = 100 * (g ** (1 / len(ys)) - 1)
        dd = max(x["deep"]["mdd_worst_seed_pct"], x["bull"]["mdd_worst_seed_pct"]); cap = int(x["name"].rsplit("·", 1)[1])
        ov = min(1.0, cap * FRAC / AF.VENUE_LEV + dd / 100)
        rows.append(dict(name=x["name"], cagr_5y=round(cagr, 2), mdd_pct=round(float(dd), 2), worst_day_pct=min(x["deep"]["worst_day_pct"], x["bull"]["worst_day_pct"]),
                         negative_years=sum(v < 0 for v in ys), ratio=round(cagr / max(dd, 1e-9), 3), blended_5y=round(cagr + park * (1 - ov), 2)))
    rows.sort(key=lambda r: -r["ratio"]); top = rows[0]; e, f, c = top["name"].split("·")
    with _Point(sw):
        deep_l = {fr: _pick(AF.run_config(a, e, f, int(c), fr)) for fr in LADDER}
    bull_a = AF.combined(sw, AF.trades(sw))
    ladder = []
    for fr in LADDER:
        b = _pick(AF.run_config(bull_a, e, f, int(c), fr)); d = deep_l[fr]
        ys = list(d["apr_by_year"].values()) + list(b["apr_by_year"].values())
        ladder.append(dict(frac=fr, cagr_5y=round(100 * (float(np.prod([1 + v / 100 for v in ys])) ** (1 / len(ys)) - 1), 2), by_year=ys,
                           mdd_pct=max(d["mdd_worst_seed_pct"], b["mdd_worst_seed_pct"]), worst_day_pct=min(d["worst_day_pct"], b["worst_day_pct"])))
    ref = next(r for r in rows if r["name"] == "original·none·3"); now = next(r for r in rows if r["name"] == "validated·none·2")
    res = dict(at=time.time(), fund_neg_per_trade=ft, park_apy=park, rows=rows, top=top, ladder=ladder, proposal=ref, now=now,
               why=(f"5년(하락장 2 + 상승장 3) 위험 대비 1위 {top['name']}: 연복리 {top['cagr_5y']:+.1f}% 낙폭 {top['mdd_pct']}% 음수 해 {top['negative_years']} "
                    f"(섞은 APY 추정 {top['blended_5y']:+.1f}%) · 페이드 제안 {ref['cagr_5y']:+.1f}% 낙폭 {ref['mdd_pct']}% 음수 해 {ref['negative_years']} · "
                    f"지금 설계 {now['cagr_5y']:+.1f}% 낙폭 {now['mdd_pct']}% · 예치 {park}% · 펀딩 음수 거래 단위(기본 코인) {ft['base']['filter']}, {ft['base']['status']}"))
    p = f"{sw}/state/lab/deep_five_year.json"; tmp = p + ".tmp"
    json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1, default=str); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "five_year_map", dict(why=res["why"], top=top, proposal=ref, now=now, ladder=ladder,
                                                     fund_neg={u: dict(filter=v["filter"], status=v["status"], all=v["all"], by_year={y: dict(mean_bp=w["fund_neg"]["mean_bp"], plain=w["plain_mean_bp"]) for y, w in v["by_year"].items()}) for u, v in ft.items()}))
    except Exception: pass   # noqa: BLE001
    return res


BRK_BP, BRK_LOOK, BRK_PAUSE = -1500.0, pd.Timedelta(days=7), pd.Timedelta(days=30)


def breaker(t: pd.DataFrame, exit_: str, filt: str) -> np.ndarray:
    """Chronicle decision coin_breaker_rule: mask of trades a per-coin breaker lets in. A coin whose eligible fade trades
    (the design's filter, closed before the entry) sum to BRK_BP or less over BRK_LOOK is paused BRK_PAUSE. Trade records,
    not only the ones the capped program took (an approximation: live sees only its own fills)."""
    from lab import apr_frontier as AF
    BAR = AF.BAR; ok = np.ones(len(t), bool); elig = AF.keep(t, filt)
    for c, g in t[elig].groupby("coin"):
        g = g.sort_values("entry"); ent = g.entry.values; ext = ent + (g[f"bars_{exit_}"].values * BAR).astype("timedelta64[ns]")
        bp = g[f"bp_{exit_}"].values; until = np.datetime64("1970-01-01", "ns")
        for i, ix in enumerate(g.index):
            if ent[i] < until: ok[t.index.get_loc(ix)] = False; continue
            m = (ext < ent[i]) & (ext >= ent[i] - np.timedelta64(BRK_LOOK)); s = bp[m].sum()
            if s <= BRK_BP:
                until = ent[i] + np.timedelta64(BRK_PAUSE); ok[t.index.get_loc(ix)] = False
    return ok


BRK_DESIGNS = (("original", "fund_neg", 6), ("original", "none", 3))


def coin_breaker(sw: str = SW) -> dict:
    """Chronicle decision coin_breaker_rule: (A) the bear years with LUNA / FTT in, (B) the breaker's cost on survivors (5 years)."""
    from lab import apr_frontier as AF
    a_dead, a = fade_trades(sw, dead=True), fade_trades(sw); bull = AF.combined(sw, AF.trades(sw))
    rows = []
    for e, f, c in BRK_DESIGNS:
        for fr in (FRAC, 0.24):
            with _Point(sw):
                dd0 = _pick(AF.run_config(a_dead, e, f, c, fr)); m = breaker(a_dead, e, f)
                dd1 = _pick(AF.run_config(a_dead[m].reset_index(drop=True), e, f, c, fr))
                s0 = _pick(AF.run_config(a, e, f, c, fr)); ms = breaker(a, e, f); s1 = _pick(AF.run_config(a[ms].reset_index(drop=True), e, f, c, fr))
            mb = breaker(bull, e, f); b0, b1 = _pick(AF.run_config(bull, e, f, c, fr)), _pick(AF.run_config(bull[mb].reset_index(drop=True), e, f, c, fr))
            cg = lambda d, b: round(100 * (float(np.prod([1 + v / 100 for v in list(d["apr_by_year"].values()) + list(b["apr_by_year"].values())])) ** 0.2 - 1), 2)
            ok = dict(dd=dd1["mdd_worst_seed_pct"] < dd0["mdd_worst_seed_pct"], cost=cg(s0, b0) - cg(s1, b1) <= 0.5)
            rows.append(dict(design=f"{e}·{f}·{c}", frac=fr, with_dead=dd0, with_dead_breaker=dd1, survivors_5y=cg(s0, b0), survivors_5y_breaker=cg(s1, b1),
                             paused_trades=dict(with_dead=int((~m & AF.keep(a_dead, f)).sum()), survivors_deep=int((~ms & AF.keep(a, f)).sum()), bull=int((~mb & AF.keep(bull, f)).sum())),
                             ok=ok, worth=all(ok.values())))
    res = dict(at=time.time(), rows=rows, status="보험 가치 있음" if all(r["worth"] for r in rows) else "일부만" if any(r["worth"] for r in rows) else "보험 가치 없음",
               why=" · ".join(f"{r['design']} {int(r['frac'] * 100)}%: 사라진 코인 포함 하락장 연 " + "·".join(f"{v:+.1f}" for v in r["with_dead"]["apr_by_year"].values())
                              + f"% 낙폭 {r['with_dead']['mdd_worst_seed_pct']}% → 차단기 " + "·".join(f"{v:+.1f}" for v in r["with_dead_breaker"]["apr_by_year"].values())
                              + f"% 낙폭 {r['with_dead_breaker']['mdd_worst_seed_pct']}%, 생존 코인 5년 {r['survivors_5y']:+.1f} → {r['survivors_5y_breaker']:+.1f}%" for r in rows))
    p = f"{sw}/state/lab/deep_breaker.json"; tmp = p + ".tmp"
    json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1, default=str); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "coin_breaker", dict(status=res["status"], why=res["why"], rows=[{k: r[k] for k in ("design", "frac", "survivors_5y", "survivors_5y_breaker", "paused_trades", "ok", "worth")} for r in rows]))
    except Exception: pass   # noqa: BLE001
    return res


MA_DAYS = 200


def btc_regime(sw: str = SW) -> pd.Series:
    """True on days whose previous BTC daily close (Binance perp, state/lab/deep/btc_1d.pkl) is below its MA_DAYS simple average."""
    s = pd.read_pickle(f"{sw}/state/lab/deep/btc_1d.pkl").close            # (safe: local file written by this repo from the public archive)
    return (s < s.rolling(MA_DAYS).mean()).shift(1).fillna(False).astype(bool)


def regime_mask(t: pd.DataFrame, below: pd.Series) -> np.ndarray:
    """Chronicle decision btc_regime_rule: drop long fades entered on a below-average day; shorts stay."""
    day = pd.DatetimeIndex(t.entry).normalize()
    b = below.reindex(day).fillna(False).values.astype(bool)
    return ~(b & (t.side.values > 0))


REG_DESIGNS = dict(proposal=("original", "none", 3), now=("validated", "base", 2))


def regime(sw: str = SW) -> dict:
    from lab import apr_frontier as AF
    below = btc_regime(sw); a = fade_trades(sw); bull = AF.combined(sw, AF.trades(sw)); out = {}
    for k, (e, f, c) in REG_DESIGNS.items():
        r = {}
        for lbl, flt in (("plain", False), ("regime", True)):
            ad = a[regime_mask(a, below)].reset_index(drop=True) if flt else a
            ab = bull[regime_mask(bull, below)].reset_index(drop=True) if flt else bull
            with _Point(sw):
                d = _pick(AF.run_config(ad, e, f, c, FRAC))
            b = _pick(AF.run_config(ab, e, f, c, FRAC))
            ys = list(d["apr_by_year"].values()) + list(b["apr_by_year"].values())
            r[lbl] = dict(by_year=[round(v, 2) for v in ys], cagr_5y=round(100 * (float(np.prod([1 + v / 100 for v in ys])) ** 0.2 - 1), 2),
                          mdd_pct=float(max(d["mdd_worst_seed_pct"], b["mdd_worst_seed_pct"])), worst_day_pct=min(d["worst_day_pct"], b["worst_day_pct"]),
                          negative_years=sum(v < 0 for v in ys), skipped=int(len(a) - len(ad) + len(bull) - len(ab)) if flt else 0)
        p0, p1 = r["plain"], r["regime"]
        r["ok"] = dict(cagr=p1["cagr_5y"] > p0["cagr_5y"], dd=p1["mdd_pct"] < p0["mdd_pct"], neg=p1["negative_years"] < p0["negative_years"])
        out[k] = r
    ok = all(out["proposal"]["ok"].values())
    f = lambda r: "·".join(f"{v:+.1f}" for v in r["by_year"]) + f"% 5년 {r['cagr_5y']:+.1f}% 낙폭 {r['mdd_pct']}% 음수 해 {r['negative_years']}"
    res = dict(at=time.time(), designs=out, status="국면 규칙 가치 있음" if ok else "국면 규칙 가치 없음",
               why=f"페이드 제안 연(하락장 2 · 상승장 3) {f(out['proposal']['plain'])} → BTC 200일선 규칙 {f(out['proposal']['regime'])} (쉰 거래 {out['proposal']['regime']['skipped']}건) · "
                   f"지금 설계 {out['now']['plain']['cagr_5y']:+.1f}% → {out['now']['regime']['cagr_5y']:+.1f}%")
    p = f"{sw}/state/lab/deep_regime.json"; tmp = p + ".tmp"
    json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1, default=str); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "btc_regime", dict(status=res["status"], why=res["why"], designs=out))
    except Exception: pass   # noqa: BLE001
    return res


def split(sw: str = SW) -> dict:
    """Chronicle decision gross_split_deep_rule: apr_frontier.gross_split's cells over the bear years and five years."""
    from lab import apr_frontier as AF
    a = fade_trades(sw); bull = AF.combined(sw, AF.trades(sw)); rows = []
    for g in AF.GROSS:
        for c in AF.SPLIT_CAPS:
            with _Point(sw):
                d = _pick(AF.run_config(a, "original", "none", c, g / c))
            b = _pick(AF.run_config(bull, "original", "none", c, g / c))
            ys = list(d["apr_by_year"].values()) + list(b["apr_by_year"].values())
            rows.append(dict(gross=g, cap=c, frac=round(g / c, 4), by_year=[round(v, 2) for v in ys], bear_2y=d["apr_2y"], bull_2y=b["apr_2y"],
                             cagr_5y=round(100 * (float(np.prod([1 + v / 100 for v in ys])) ** 0.2 - 1), 2), mdd_pct=float(max(d["mdd_worst_seed_pct"], b["mdd_worst_seed_pct"])),
                             worst_day_pct=min(d["worst_day_pct"], b["worst_day_pct"]), negative_years=sum(v < 0 for v in ys), min_account_usd=round(AF.MIN_NOTIONAL / (g / c))))
    ref = next(r for r in rows if (r["gross"], r["cap"]) == (0.36, 3))
    for r in rows: r["better"] = r["gross"] == 0.36 and r["cap"] > 3 and r["cagr_5y"] > ref["cagr_5y"] and r["mdd_pct"] < ref["mdd_pct"]
    good = [r for r in rows if r["better"]]; best = max(good, key=lambda r: r["cagr_5y"]) if good else None
    res = dict(at=time.time(), rows=rows, ref=ref, best=best, status="칸을 늘리는 게 유리" if best else "칸 늘리기 이점 없음",
               why=f"36% x 3칸: 5년 {ref['cagr_5y']:+.1f}% 낙폭 {ref['mdd_pct']}% 음수 해 {ref['negative_years']}"
                   + (f" · {best['cap']}칸 x {best['frac'] * 100:.0f}%: 5년 {best['cagr_5y']:+.1f}% 낙폭 {best['mdd_pct']}% 음수 해 {best['negative_years']} (필요 계좌 ${best['min_account_usd']})" if best else "")
                   + " · 정보 9칸: " + " · ".join(f"합 {r['gross'] * 100:.0f}% 5년 {r['cagr_5y']:+.1f}% 낙폭 {r['mdd_pct']}% 음수 해 {r['negative_years']} (계좌 ${r['min_account_usd']} 이상)" for r in rows if r["cap"] == 9))
    p = f"{sw}/state/lab/deep_split.json"; tmp = p + ".tmp"
    json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1, default=str); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "gross_split_deep", dict(status=res["status"], why=res["why"], rows=[{k: r[k] for k in ("gross", "cap", "by_year", "cagr_5y", "mdd_pct", "negative_years", "min_account_usd")} for r in rows]))
    except Exception: pass   # noqa: BLE001
    return res


def _pick(r: dict) -> dict:
    return {k: r[k] for k in ("apr_by_year", "apr_2y", "mdd_pct", "mdd_worst_seed_pct", "worst_day_pct", "underwater_days", "stop_days", "taken", "mean_bp_taken")}


def run(sw: str = SW) -> dict:
    from lab import apr_frontier as AF, prehist as PH, second_stream as SS
    from learn import xcoins as XC
    from zoo import evaluate as E
    t0 = time.time(); a = fade_trades(sw); q = squeeze_trades(sw)
    res = dict(at=time.time(), years={y[0]: [y[1], y[2]] for y in YEARS}, coins_base=sorted(a.coin[a.universe == "base"].unique().tolist()),
               coins_x=sorted(a.coin[a.universe == "x"].unique().tolist()), trades={y: int((a.year == y).sum()) for y in ("y1", "y2")},
               events=int(a.event.nunique()), oi_from=oi_from(sw), cost_note="오늘 Lighter 비용 (당시 비용 모름)", funding_note="HL 펀딩 없음: 바이낸스 8시간 비율/8")
    # (1) per trade, base coins, original exit
    b = a[a.universe == "base"]; y1 = (b.year == "y1").values
    s, s1, s2 = (PH._stats(b.bp_original.values[m]) for m in (np.ones(len(b), bool), y1, ~y1))
    ok1 = (s["n"] >= 60 and (s["mean_bp"] or -1) >= 10 and (s["win"] or 0) >= 0.55 and (s["pf"] or 0) >= 1.2
           and (s["avg_loss_bp"] or 0) <= (s["avg_win_bp"] or 0) and (s1["mean_bp"] or -1) > 0 and (s2["mean_bp"] or -1) > 0)
    res["per_trade"] = dict(all=s, year1=s1, year2=s2, status="하락장에서도 유지" if ok1 else "하락장에서 미달",
                            validated=PH._stats(b.bp_validated.values), x_original=PH._stats(a.bp_original.values[(a.universe == "x").values]),
                            x_by_year={y: PH._stats(a.bp_original.values[((a.universe == "x") & (a.year == y)).values]) for y in ("y1", "y2")},
                            by_coin={c: PH._stats(g.bp_original.values) for c, g in a.groupby("coin")},
                            by_quarter={str(k): PH._stats(g.bp_original.values) for k, g in a.groupby(pd.DatetimeIndex(a.entry).tz_convert(None).to_period("Q"))},
                            long_share=round(float((a.side > 0).mean()), 3))
    # (2) dollars, the three designs
    keep = ["coin", "entry", "f_fund", "coins_1h", "year", "event"]
    f = a[keep].assign(bp_own=a.bp_original, bars_own=a.bars_original, sleeve="fade")
    qq = pd.DataFrame(dict(coin=q.coin, entry=q.entry, f_fund="na", coins_1h=0, year=q.year, event=0, bp_own=q.bp,
                           bars_own=((q.exit - q.entry) / pd.Timedelta(minutes=15)).round().astype(int).clip(lower=1), sleeve="squeeze"))
    both = pd.concat([f, qq], ignore_index=True).sort_values("entry").reset_index(drop=True)
    with _Point(sw):
        d = dict(now=_pick(AF.run_config(a, "validated", "base", 2, FRAC)), fade_only=_pick(AF.run_config(a, "original", "none", CAP, FRAC)),
                 fade_base=_pick(AF.run_config(a, "original", "base", CAP, FRAC)),
                 fade_ofix=_pick(AF.run_config(a, "ofix", "none", CAP, FRAC)),
                 v2=_pick(AF.run_config(both, "own", "none", {"fade": CAP, "squeeze": CAP}, FRAC)),
                 v2_no_daystop=_pick(AF.run_config(both, "own", "none", {"fade": CAP, "squeeze": CAP}, FRAC, day_stop=None)),
                 squeeze_alone=_pick(AF.run_config(both[both.sleeve == "squeeze"].reset_index(drop=True), "own", "none", CAP, FRAC)))
    def passes(k):
        r = d[k]
        return all(v > 0 for v in r["apr_by_year"].values()) and r["mdd_worst_seed_pct"] <= MDD_X * REF[k]["mdd"] and r["worst_day_pct"] >= WORST_DAY
    res["dollars"] = d
    res["reading"] = {k: "제안 설계 하락장 통과" if passes(k) else "하락장에서 깨짐" for k in REF}
    # (3) direction control
    px = closes(sw, sorted(set(a.coin)))
    g = a.assign(strategy="liquidation_cascade_fade", exit=a.entry + pd.to_timedelta(a.bars_original * 15, unit="m"), bp=a.bp_original)
    cost = lambda c: 2 * (E.BL.SLIPPAGE[c] * E.slip_mult("lighter", c) if c in BASE else XC.cost_side(c))
    g = SS.drift(g[["strategy", "coin", "entry", "exit", "side", "bp", "year"]].reset_index(drop=True), px, cost=cost)
    dr = {y: dict(n=int((g.year == y).sum()), mean_bp=round(float(g.bp[g.year == y].mean()), 2), control_bp=round(float(g.control_bp[g.year == y].mean()), 2),
                  excess_bp=round(float(g.excess_bp[g.year == y].mean()), 2)) for y in ("y1", "y2")}
    res["drift"] = dict(by_year=dr, status="방향 노출 아님 유지" if all((v["excess_bp"] or -1) > 0 for v in dr.values() if v["n"]) else "방향 노출로 설명됨")
    # (4) the coins that died
    dt = dead_trades(sw)
    if len(dt):
        dt = dt[(dt.entry >= START) & (dt.entry < END)]
        res["dead"] = {c: dict(stats=PH._stats(x.bp_original.values), worst_bp=round(float(x.bp_original.min()), 1),
                               worst_at=str(x.entry[x.bp_original.idxmin()]), worst_day_bp_sum=round(float(x.groupby(x.entry.dt.normalize()).bp_original.sum().min()), 1),
                               at_12pct_worst_day_pct=round(float(x.groupby(x.entry.dt.normalize()).bp_original.sum().min()) * FRAC / 100, 2))
                       for c, x in dt.groupby("coin")}
    res["squeeze"] = dict(all=PH._stats(q.bp.values), by_year={y: PH._stats(q.bp.values[(q.year == y).values]) for y in ("y1", "y2")})
    fo, v2 = d["fade_only"], d["v2"]
    res["why"] = (f"하락장 두 해(2021-10~2023-09) 페이드 기본 코인 원래 청산 {s['n']}건 거래당 {s['mean_bp']:+.1f}bp (1년차 {s1['mean_bp']:+.1f} · 2년차 {s2['mean_bp']:+.1f}) {res['per_trade']['status']} · "
                  f"페이드 제안 연 {fo['apr_by_year']['y1']:+.1f}·{fo['apr_by_year']['y2']:+.1f}% 낙폭 {fo['mdd_worst_seed_pct']}% 최악 하루 {fo['worst_day_pct']}% {res['reading']['fade_only']} · "
                  f"v2 연 {v2['apr_by_year']['y1']:+.1f}·{v2['apr_by_year']['y2']:+.1f}% 낙폭 {v2['mdd_worst_seed_pct']}% {res['reading']['v2']} · "
                  f"무작위 대조 초과 {dr['y1']['excess_bp']:+.1f}·{dr['y2']['excess_bp']:+.1f}bp")
    res["secs"] = round(time.time() - t0, 1)
    p = f"{sw}/state/lab/deep_prehist.json"; tmp = p + ".tmp"
    json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1, default=str); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "deep_prehistory", {k: res.get(k) for k in ("why", "reading", "coins_base", "coins_x", "trades", "dollars", "drift", "dead", "squeeze")}
                  | dict(per_trade={k: res["per_trade"][k] for k in ("status", "all", "year1", "year2", "x_by_year", "long_share")}))
    except Exception: pass   # noqa: BLE001
    return res


if __name__ == "__main__":
    sys.path[:0] = [f"{SW}/lib", f"{SW}/money/backtest"]
    if sys.argv[1:2] == ["fetch"]: fetch(sys.argv[2:] or None)
    elif sys.argv[1:2] == ["split"]:
        r = split(); print(r["status"], "·", r["why"])
        for x in r["rows"]: print(f"gross {x['gross']:.2f} cap {x['cap']} frac {x['frac']:.3f} yrs {x['by_year']} 5y {x['cagr_5y']:+.1f} dd {x['mdd_pct']:.1f} day {x['worst_day_pct']} neg {x['negative_years']} acct ${x['min_account_usd']}")
    elif sys.argv[1:2] == ["regime"]:
        r = regime(); print(r["status"], "·", r["why"])
    elif sys.argv[1:2] == ["breaker"]:
        r = coin_breaker(); print(r["status"]); print(r["why"].replace(" · ", "\n"))
        for x in r["rows"]: print(x["design"], x["frac"], x["paused_trades"], x["ok"])
    elif sys.argv[1:2] == ["five"]:
        r = five_year(); print(r["why"])
        for x in r["rows"][:10]: print(x)
        for x in r["ladder"]: print(x)
    elif sys.argv[1:2] == ["candidates"]:
        r = candidate_map(); print(r["why"])
        for x in r["rows"]: print(f"{x['name']:24} deep {x['deep']['apr_by_year']} dd {x['deep']['mdd_worst_seed_pct']:.1f} day {x['deep']['worst_day_pct']} | bull 2y {x['bull']['apr_2y']:+.1f} y3 {x['bull']['apr_by_year']['y3']:+.1f} dd {x['bull']['mdd_worst_seed_pct']:.1f} {'REVIEW' if x['review'] else ''}")
    else:
        r = run(); print(r["why"], f"({r['secs']}s)")
        for k, v in r["dollars"].items(): print(f"{k:14} {v}")
