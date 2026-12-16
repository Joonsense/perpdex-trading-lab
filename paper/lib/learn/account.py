"""Whole-account replay ("계좌 통합 재생", 2026-10-21). OBSERVATION / PAPER: the result shapes paper plan sizing at most
(config/scoring.json sizing), never an order, a zoo target or a shadow position.

Until now every rule was validated on its own: exit rules (exits.py), entry filters (entry.py), conditional sizing and the
multiplier ladder (tilt.py), the risk ladder (plan.sizing). This replays them TOGETHER on one paper account over the 1-year
backtest journal, in time order, exactly as the live judge applies them:
  trades     every journal trade of the strategies in the universe, with the exit live plans use for it (exits.rule_for on
             the volatility bucket at entry: the validated rule; else the default 1-2-3R plan, exits.default_plan, which is
             what make_plan builds when there is no validated rule), same conservative accounting as exits.evaluate
  gates      entry filter (entry.blocked on the journal buckets), one plan per coin, open risk + this plan's nominal risk
             <= max_open_risk_pct of the balance (the open risk counts the actual risk after the caps, like plan.sizing)
  size       risk % = ladder rung x tilt multiplier (forward multiplier ladder replayed on the same trades), capped at
             max_trade_risk_pct; size = risk / stop distance, capped by leverage (balance x max_leverage), by one trade gaining
             at most max_trade_gain_pct_of_balance at its first take profit, and - when notional_per_strategy is on (the live
             code before 2026-10-21) - by the per-strategy slice start capital x leverage / scored strategies
  ladder     plan.sizing's rung rules replayed on the closed trades (step up after `window` trades with Wilson >= min_win_lo
             and sum R > 0, step down after consec_losses losses in a row or a drawdown >= drawdown_pct)
Accounting: balance moves when a trade closes (realized), so the drawdown is on realized balance; open positions are not
marked (stated on the screen). Equity per day = last realized balance of the day.

Size modes (config sizing.mode, plan.make_plan): slice = risk % / stop distance capped at the per-strategy slice (the live
behaviour before 2026-10-21: start capital / 19 scored strategies, binding in ~90% of trades, so the ladder and the multiplier
barely changed the size), risk = risk % / stop distance (dollars then follow R, not the per-unit returns the exit rules were
validated on: the cascade fade's average dollar loss came out above its average dollar win in sample), notional = a % of the
balance per plan, the ladder rung picking the % (dollars follow the validated per-unit returns and grow with the balance).
The open-risk cap is searched only at or under 2 % (the paper kill switch stops the day at a 2 % loss).

Account policy search (the knobs only this replay can judge: config/scoring.json sizing): every combination in GRID is
replayed in sample (entries before BL.SPLIT, fresh balance) and out of sample (entries after, fresh balance).
Choice in sample, the owner's order: 1 win rate (Wilson lower bound of the taken trades, within WIN_TOL of the best counts as
equal), 2 the highest cumulative return. Hard in both samples: the average losing trade in dollars <= the average winning
trade in dollars, the realized drawdown <= MAX_DD_PCT (the paper kill switch) and <= DD_MULT x the current policy's.
Adopted only if out of sample it also returns more than the current policy, keeps the win-rate lower bound within WIN_TOL of
it, and is at least as good as the current policy in >= STABLE_SHARE of the months with trades (>= STABLE_MIN_MONTHS).
Every check is stored with its value, threshold and result. An adopted policy is written into config/scoring.json sizing
(backup next to it, one line per change in state/learn/account_history.jsonl); the live judge reads the config every
minute, no restart.
"""
from __future__ import annotations
import itertools, math
import numpy as np, pandas as pd

LIVE = False
START_CAPITAL = 1000.0
WIN_TOL, MAX_DD_PCT, DD_MULT = 0.02, 5.0, 1.5
STABLE_SHARE, STABLE_MIN_MONTHS = 0.6, 4
SIZE_MODES = (("slice", None), ("risk", None), ("notional", (5.0,)), ("notional", (2.5, 5.0, 7.5, 10.0)), ("notional", (5.0, 7.5, 10.0, 12.5)),
              ("notional", (5.0, 10.0, 15.0, 20.0)), ("notional", (10.0, 15.0, 20.0, 25.0)))
GRID = dict(size=SIZE_MODES, max_open_risk_pct=(1.0, 2.0), open_fit=(False, True), window=(10, 20), min_win_lo=(0.5, 0.55), consec_losses=(2, 3), drawdown_pct=(3.0, 5.0))
KEYS = ("size", "max_open_risk_pct", "open_fit", "window", "min_win_lo", "consec_losses", "drawdown_pct")
MODE_LABEL = dict(slice="위험 기준 + 전략 몫 자르기 (기존)", risk="위험 기준", notional="잔고 대비 금액 비율")


def wilson_lo(w, n, z=1.96):
    if n == 0: return 0.0
    p = w / n; d = 1 + z * z / n
    return (p + z * z / (2 * n) - z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d


def policy_of(cfg: dict) -> dict:
    Z = cfg.get("sizing") or {}; up, dn = Z.get("step_up") or {}, Z.get("step_down") or {}
    ec = Z.get("event_cap") or None
    return dict(max_open_risk_pct=float(Z.get("max_open_risk_pct", 2.0)), open_fit=bool(Z.get("open_fit", False)), window=int(up.get("window", 20)), min_win_lo=float(up.get("min_win_lo", 0.55)),
                consec_losses=int(dn.get("consec_losses", 2)), drawdown_pct=float(dn.get("drawdown_pct", 3.0)),
                size=(Z.get("mode", "slice"), tuple(Z["notional_steps_pct"]) if Z.get("mode") == "notional" and Z.get("notional_steps_pct") else None),
                event_cap=None if not ec else dict(window_h=float(ec.get("window_h", 1.0)), max_x=float(ec.get("max_x", 1.0))))


def apply_policy(cfg: dict, pol: dict) -> dict:
    """config/scoring.json with the policy written into sizing (a copy)."""
    import copy
    c = copy.deepcopy(cfg); Z = c.setdefault("sizing", {})
    Z["max_open_risk_pct"] = pol["max_open_risk_pct"]; Z["open_fit"] = pol["open_fit"]; Z["mode"] = pol["size"][0]
    if pol["size"][1]: Z["notional_steps_pct"] = list(pol["size"][1])
    else: Z.pop("notional_steps_pct", None)
    Z.setdefault("step_up", {}).update(window=pol["window"], min_win_lo=pol["min_win_lo"])
    Z.setdefault("step_down", {}).update(consec_losses=pol["consec_losses"], drawdown_pct=pol["drawdown_pct"])
    if pol.get("event_cap"): Z["event_cap"] = dict(pol["event_cap"])
    else: Z.pop("event_cap", None)
    return c


# ---------------- trades ----------------
def trades(j: pd.DataFrame, load, cost_side_of, exits: dict, strategies: list, plan_cfg: dict) -> pd.DataFrame:
    """One row per journal trade of the universe, with the exit live plans would use: return per unit notional after costs,
    stop distance and first take profit as fractions of the entry, entry / exit time on the 15m grid, buckets."""
    from learn import exits as X
    out = []
    for strat in strategies:
        g = j[j.strategy == strat]
        if not len(g): continue
        P = X.paths(g, load, 0.0)
        if not len(P["e"]): continue
        rows = g.loc[P["idx"]]
        P["cost"] = 2 * np.array([cost_side_of(c) for c in rows.coin.values])
        base = strat.split("@")[0]                                  # strategy@x = the same strategy on the extra coins, same rules
        rl = [X.rule_for(exits, base, v)[0] for v in rows.f_vol.values]
        ret = np.zeros(len(rows)); hold = np.zeros(len(rows), dtype=int); risk = np.zeros(len(rows)); tp1 = np.full(len(rows), np.nan)
        kind = np.array(["rule" if r else "default" for r in rl], dtype=object)
        kf = lambda r: (r["tp"], r["sl"], r["T"], r["sig"], r.get("be"))
        for key in {kf(r) for r in rl if r}:
            m = np.array([bool(r) and kf(r) == key for r in rl])
            rr, hh = X.evaluate(P, *key, bars=True); ret[m] = rr[m]; hold[m] = hh[m]
            risk[m] = key[1] * P["atr"][m]
            if key[0] is not None: tp1[m] = key[0] * P["atr"][m]
        d = kind == "default"
        if d.any():
            rr, hh = X.default_plan(P, plan_cfg); ret[d] = rr[d]; hold[d] = hh[d]
            R = plan_cfg["stop_atr"] * P["atr"]; risk[d] = R[d]; tp1[d] = (plan_cfg["tp_r"][-1] * R)[d]
        e15 = pd.DatetimeIndex(rows.entry).ceil("15min")
        b = rows[[c for c in rows.columns if c.startswith("f_") or c == "side_lbl"]].copy()
        out.append(pd.DataFrame(dict(strategy=strat, coin=rows.coin.values, side=rows.side.values, entry=e15, exit=e15 + pd.to_timedelta(hold * 15, "min"),
                                     ret=ret, risk=risk, tp1=tp1, exit_kind=kind), index=rows.index).join(b))
    if not out: return pd.DataFrame()
    t = pd.concat(out).sort_values(["entry", "strategy", "coin"], kind="stable").reset_index(drop=True)
    return t[(t.risk > 0) & np.isfinite(t.ret)]


def buckets_of(row) -> dict:
    """Journal buckets in the live key shape (f_vol -> vol), what entry.blocked and tilt.multiplier read."""
    return {k[2:]: v for k, v in row.items() if k.startswith("f_") and v not in (None, "na")}


# ---------------- replay ----------------
class Ladder:
    """plan.sizing's rung rules, one closed trade at a time (tested equal to plan.sizing)."""
    def __init__(self, steps, start_step, pol, capital):
        self.steps = steps; self.step = min(start_step, len(steps) - 1); self.pol = pol
        self.bal = self.peak = capital; self.run, self.losses, self.hist = [], 0, []

    @property
    def risk_pct(self): return self.steps[self.step]

    def close(self, r: float, pnl: float, at):
        self.bal += pnl; self.peak = max(self.peak, self.bal); self.run.append(r)
        self.losses = self.losses + 1 if r < 0 else 0
        dd = (self.peak - self.bal) / self.peak * 100 if self.peak > 0 else 0.0
        if (self.losses >= self.pol["consec_losses"] or dd >= self.pol["drawdown_pct"]) and self.step > 0:
            self.step -= 1; self.hist.append(dict(at=str(at), to=self.step, why=f"연속 손실 {self.losses}" if self.losses >= self.pol["consec_losses"] else f"낙폭 {dd:.1f}%"))
            self.run, self.losses = [], 0; self.peak = self.bal
        elif len(self.run) >= self.pol["window"]:
            w = sum(x > 0 for x in self.run); lo = wilson_lo(w, len(self.run))
            if lo >= self.pol["min_win_lo"] and sum(self.run) > 0 and self.step < len(self.steps) - 1:
                self.step += 1; self.hist.append(dict(at=str(at), to=self.step, why=f"{len(self.run)}건 승률 하한 {lo:.2f}, 합 {sum(self.run):+.2f}R")); self.run = []


def _tilt_seq(T: pd.DataFrame, tilts: dict) -> dict:
    """Per adopted tilt (strategy, key=bucket): the time-ordered (exit, ret) of every candidate trade in the bucket, taken
    or not - the decision ledger the forward multiplier ladder reads also records every signal."""
    out = {}
    for strat, t in (tilts or {}).items():
        if t.get("status") != "adopted": continue
        for x in t.get("tilts") or []:
            col = f"f_{x['key']}"
            if col not in T: continue
            m = (T.strategy == strat) & (T[col] == x["bucket"])
            s = T[m].sort_values("exit")
            out[(strat, x["key"], x["bucket"])] = dict(cap=x["cap"], label=x["label"], at=list(s.exit), ret=s.ret.values)
    return out


def simulate(T: pd.DataFrame, cfg: dict, pol: dict, tilts: dict | None = None, filters: dict | None = None, capital: float = START_CAPITAL,
             n_scored: int = 19, curve: bool = False) -> dict:
    from learn import entry as N, tilt as TL
    Z = cfg.get("sizing") or {}; steps = Z.get("risk_steps_pct") or [cfg["plan"]["risk_pct"] * 100]
    lev = float(Z.get("max_leverage", 1.0)); gcap = float(Z.get("max_trade_gain_pct_of_balance", 10.0)); mtr = float(Z.get("max_trade_risk_pct", 1.0))
    L = Ladder(steps, Z.get("start_step", 0), pol, capital)
    seq = _tilt_seq(T, tilts); tl_state = {k: dict(w=min(TL.START_WEIGHT, v["cap"]), i=0, since=0, hist=[]) for k, v in seq.items()}
    active, closed, skip = [], [], {}
    max_open, peak_gross = 0.0, 0.0
    ec = pol.get("event_cap"); events = {}        # event cap (2026-10-22): per strategy family, the running cascade event's notional budget

    def release(upto):
        nonlocal active
        active.sort(key=lambda a: a["exit"])
        while active and active[0]["exit"] <= upto:
            a = active.pop(0); L.close(a["r"], a["pnl"], a["exit"])
            closed.append(dict(a, bal=L.bal))

    def tilt_advance(upto):
        for k, s in seq.items():
            st = tl_state[k]
            while st["i"] < len(s["at"]) and s["at"][st["i"]] <= upto: st["i"] += 1
            while st["i"] - st["since"] >= TL.STEP_N:
                last = s["ret"][st["since"]:st["since"] + TL.STEP_N]; st["since"] += TL.STEP_N
                wins = float((last > 0).mean()); tot = float(last.sum())
                if tot <= 0 or wins < 0.5: st["w"] = 1.0
                else:
                    nxt = [x for x in TL.WEIGHTS if st["w"] < x <= s["cap"]]
                    if nxt: st["w"] = nxt[0]
                st["hist"].append(st["w"])

    for row in T.itertuples(index=False):
        at = row.entry; release(at); tilt_advance(at)
        bk = buckets_of(row._asdict()); side = "long" if row.side > 0 else "short"
        blk, _ = N.blocked(filters, row.strategy, bk, side)
        if blk: skip["진입 필터"] = skip.get("진입 필터", 0) + 1; continue
        if row.coin in {a["coin"] for a in active}: skip["같은 코인 플랜 진행 중"] = skip.get("같은 코인 플랜 진행 중", 0) + 1; continue
        m, parts = 1.0, []
        for (s_, key, b), s in seq.items():
            if s_ == row.strategy and bk.get(key) == b: m *= tl_state[(s_, key, b)]["w"]; parts.append(s["label"])
        m = min(m, TL.MAX_TOTAL)
        mode, nsteps = pol["size"]; caps = []
        if mode == "notional":
            npct = nsteps[min(L.step, len(nsteps) - 1)] * m
            rp = min(npct * row.risk, mtr)
        else: rp = min(L.risk_pct * m, mtr)
        open_pct = sum(a["risk_usd"] for a in active) / L.bal * 100 if L.bal > 0 else 1e9
        fit = 1.0
        if open_pct + rp > pol["max_open_risk_pct"]:
            room = pol["max_open_risk_pct"] - open_pct            # open_fit: take the plan smaller, inside the room left
            if not pol.get("open_fit") or room < FIT_MIN * rp: skip["열린 위험 한도"] = skip.get("열린 위험 한도", 0) + 1; continue
            fit = room / rp; caps.append("fit")
        if mode == "notional":
            notional = L.bal * npct / 100 * fit
            if notional * row.risk > L.bal * mtr / 100: notional = L.bal * mtr / 100 / row.risk; caps.append("risk")
        else: notional = L.bal * rp * fit / 100 / row.risk
        if mode == "slice" and notional > capital * lev / max(n_scored, 1): notional = capital * lev / max(n_scored, 1); caps.append("slice")
        if notional > L.bal * lev: notional = L.bal * lev; caps.append("lev")
        if np.isfinite(row.tp1) and row.tp1 > 0 and notional * row.tp1 > L.bal * gcap / 100: notional = L.bal * gcap / 100 / row.tp1; caps.append("gain")
        if ec:                                                    # one cascade = one trade's budget: entries of the same family within
            fam = row.strategy.split("@")[0]; ev = events.get(fam)   # window_h of the previous one share max_x x the first entry's notional
            if ev and (at - ev["last"]) <= pd.Timedelta(hours=ec["window_h"]):
                room_n = ev["budget"] - ev["notional"]
                if room_n < FIT_MIN * notional: skip["사건 한도"] = skip.get("사건 한도", 0) + 1; ev["last"] = at; continue
                if room_n < notional: notional = room_n; caps.append("event")
            else: ev = events[fam] = dict(last=at, notional=0.0, budget=notional * ec["max_x"])
            ev["last"] = at; ev["notional"] += notional
        risk_usd = notional * row.risk
        active.append(dict(strategy=row.strategy, coin=row.coin, side=side, entry=at, exit=row.exit, ret=float(row.ret), r=float(row.ret / row.risk),
                           pnl=float(notional * row.ret), notional=float(notional), risk_usd=float(risk_usd), risk_pct_nominal=float(rp),
                           risk_pct_actual=float(risk_usd / L.bal * 100), tilt=round(m, 3), step=L.step, caps=caps, exit_kind=row.exit_kind,
                           gain_pct=float(notional * max(row.ret, 0) / L.bal * 100)))
        max_open = max(max_open, open_pct + risk_usd / L.bal * 100); peak_gross = max(peak_gross, sum(a["notional"] for a in active) / L.bal)
    if len(T): release(T.exit.max())
    res = metrics(closed, capital)
    res.update(skipped=skip, candidates=int(len(T)), ladder=dict(final_step=L.step, final_risk_pct=L.risk_pct, history=L.hist[-30:], changes=len(L.hist)),
               tilts={f"{s} {k}={b}": dict(final=tl_state[(s, k, b)]["w"], steps=tl_state[(s, k, b)]["hist"][-20:]) for (s, k, b) in seq},
               max_open_risk_pct=round(max_open, 3), peak_gross_x=round(peak_gross, 3),
               caps={c: sum(c in t["caps"] for t in closed) for c in ("lev", "gain", "slice", "risk", "fit", "event")})
    if curve: res["curve"] = daily_curve(closed, capital); res["trades_tail"] = [_short(t) for t in closed[-40:]]
    return res


def _short(t):
    return dict(strategy=t["strategy"], coin=t["coin"], side=t["side"], entry=str(t["entry"]), exit=str(t["exit"]), ret_bp=round(t["ret"] * 1e4, 1),
                pnl=round(t["pnl"], 4), risk_pct=round(t["risk_pct_actual"], 4), tilt=t["tilt"], step=t["step"], caps=t["caps"], bal=round(t["bal"], 2))


def daily_curve(closed: list, capital: float) -> list:
    if not closed: return []
    s = pd.Series([t["bal"] for t in closed], index=pd.DatetimeIndex([t["exit"] for t in closed])).groupby(level=0).last()
    d = s.resample("1D").last().ffill()
    return [[str(k.date()), round(float(v), 2)] for k, v in d.items()]


def metrics(closed: list, capital: float) -> dict:
    n = len(closed)
    if n == 0: return dict(n=0, win=None, win_lo=0.0, ret_pct=0.0, final=capital, mdd_pct=0.0, avg_win_usd=None, avg_loss_usd=None, loss_ok=False,
                           months=[], by_strategy={}, max_gain_pct=0.0, avg_risk_pct=None)
    pnl = np.array([t["pnl"] for t in closed]); w = int((pnl > 0).sum())
    bal = np.r_[capital, [t["bal"] for t in closed]]; peak = np.maximum.accumulate(bal); mdd = float(((peak - bal) / peak).max() * 100)
    aw = float(pnl[pnl > 0].mean()) if w else None; al = float(-pnl[pnl < 0].mean()) if (pnl < 0).any() else None
    ret_bp = np.array([t["ret"] for t in closed]) * 1e4
    mo = pd.Series(pnl, index=pd.DatetimeIndex([t["exit"] for t in closed])).groupby(lambda x: x.strftime("%Y-%m")).sum()
    start_of = {}; b = capital
    for t in closed:
        k = pd.Timestamp(t["exit"]).strftime("%Y-%m"); start_of.setdefault(k, t["bal"] - t["pnl"])
    months = [dict(month=k, pnl=round(float(v), 4), ret_pct=round(float(v) / start_of[k] * 100, 4)) for k, v in mo.items()]
    by = {}
    for t in closed:
        x = by.setdefault(t["strategy"], dict(n=0, wins=0, pnl=0.0)); x["n"] += 1; x["wins"] += t["pnl"] > 0; x["pnl"] += t["pnl"]
    for x in by.values(): x["win"] = round(x["wins"] / x["n"], 4); x["pnl"] = round(x["pnl"], 4)
    return dict(n=n, wins=w, win=round(w / n, 4), win_lo=round(wilson_lo(w, n), 4), ret_pct=round(float(bal[-1] / capital - 1) * 100, 4), final=round(float(bal[-1]), 2),
                mdd_pct=round(mdd, 4), sum_usd=round(float(pnl.sum()), 4), avg_win_usd=None if aw is None else round(aw, 4),
                avg_loss_usd=None if al is None else round(al, 4), loss_ok=bool(aw is not None and (al is None or al <= aw)),
                avg_win_bp=round(float(ret_bp[ret_bp > 0].mean()), 2) if w else None, avg_loss_bp=round(float(-ret_bp[ret_bp < 0].mean()), 2) if (ret_bp < 0).any() else None,
                months=months, months_up=sum(m["pnl"] > 0 for m in months), by_strategy=by,
                max_gain_pct=round(max(t["gain_pct"] for t in closed), 4), avg_risk_pct=round(float(np.mean([t["risk_pct_actual"] for t in closed])), 4),
                avg_hold_h=round(float(np.mean([(pd.Timestamp(t["exit"]) - pd.Timestamp(t["entry"])).total_seconds() / 3600 for t in closed])), 2),
                by_exit={k: int(sum(t["exit_kind"] == k for t in closed)) for k in ("rule", "default")})


# ---------------- policy search ----------------
def grid() -> list:
    return [dict(zip(KEYS, v), event_cap=None) for v in itertools.product(*(GRID[k] for k in KEYS))]   # the event cap is studied apart (event_cap_study)


def _hard(s: dict, base: dict) -> list:
    lim = min(MAX_DD_PCT, DD_MULT * max(base["mdd_pct"], 0.5))
    return [dict(name="거래 있음", value=s["n"], need=">= 1건", ok=bool(s["n"] > 0)),
            dict(name="평균 손실 <= 평균 이익 ($)", value=f"{s['avg_loss_usd']} / {s['avg_win_usd']}", need="손실 <= 이익", ok=bool(s["loss_ok"])),
            dict(name="낙폭", value=f"{s['mdd_pct']:.2f}%", need=f"<= {lim:.2f}% (킬스위치 {MAX_DD_PCT}%, 현재의 {DD_MULT}배)", ok=bool(s["mdd_pct"] <= lim))]


def monthly_vs(a: dict, b: dict) -> dict:
    ma = {m["month"]: m["ret_pct"] for m in a["months"]}; mb = {m["month"]: m["ret_pct"] for m in b["months"]}
    ks = sorted(set(ma) | set(mb)); good = [ma.get(k, 0.0) >= mb.get(k, 0.0) - 1e-9 for k in ks]
    share = round(sum(good) / len(ks), 3) if ks else None
    return dict(counted=len(ks), share_good=share, stable=bool(len(ks) >= STABLE_MIN_MONTHS and (share or 0) >= STABLE_SHARE))


def search(T: pd.DataFrame, cfg: dict, split, tilts=None, filters=None, n_scored=19, capital=START_CAPITAL, hold: pd.DataFrame | None = None) -> dict:
    is_T, oos_T = T[T.entry < split], T[T.entry >= split]
    cur = policy_of(cfg)
    run = lambda X_, p: simulate(X_, cfg, p, tilts, filters, capital, n_scored)
    base_is, base_oos = run(is_T, cur), run(oos_T, cur)
    rows = []
    for p in grid():
        s = base_is if p == cur else run(is_T, p)
        ck = _hard(s, base_is)
        rows.append(dict(policy=p, is_=_slim(s), ok_is=all(c["ok"] for c in ck), is_checks=ck))
    ok = [r for r in rows if r["ok_is"]]
    res = dict(current=cur, base=dict(is_=_slim(base_is), oos=_slim(base_oos)), tried=len(rows), passed_is=len(ok))
    if not ok: return dict(res, status="keep", why="앞 구간에서 하드 조건(평균 손실 <= 평균 이익 · 낙폭)을 지키는 정책 없음", top=_top(rows))
    top = max(r["is_"]["win_lo"] for r in ok)
    short = [r for r in ok if r["is_"]["win_lo"] >= top - WIN_TOL]
    best = max(short, key=lambda r: (r["is_"]["ret_pct"], -r["is_"]["mdd_pct"], r["policy"] == cur))   # a tie keeps the current policy
    if best["policy"] == cur:
        return dict(res, status="keep", why="앞 구간 기준으로 지금 정책이 가장 좋음", chosen=best["policy"], top=_top(rows))
    s_oos = run(oos_T, best["policy"]); mo = monthly_vs(s_oos, base_oos)
    ck = _hard(s_oos, base_oos) + [
        dict(name="누적 수익률", value=f"{s_oos['ret_pct']:+.2f}% vs 지금 {base_oos['ret_pct']:+.2f}%", need="지금 정책보다 높음", ok=bool(s_oos["ret_pct"] > base_oos["ret_pct"])),
        dict(name="승률 하한", value=f"{s_oos['win_lo']:.3f} vs 지금 {base_oos['win_lo']:.3f}", need=f">= 지금 − {WIN_TOL}", ok=bool(s_oos["win_lo"] >= base_oos["win_lo"] - WIN_TOL)),
        dict(name="월별", value=f"{mo['share_good']:.0%} ({mo['counted']}개월)" if mo["share_good"] is not None else "0개월",
             need=f">= {STABLE_SHARE:.0%} 의 달에서 지금 이상, {STABLE_MIN_MONTHS}개월 이상", ok=bool(mo["stable"]))]
    y_new, y_base = run(T, best["policy"]), run(T, cur)             # the whole year in one go: the ladder and balance carry over
    ck += [dict(name="1년 연속 평균 손실 <= 평균 이익 ($)", value=f"{y_new['avg_loss_usd']} / {y_new['avg_win_usd']}", need="손실 <= 이익", ok=bool(y_new["loss_ok"])),
           dict(name="1년 연속 낙폭", value=f"{y_new['mdd_pct']:.2f}%", need=f"<= {MAX_DD_PCT}%", ok=bool(y_new["mdd_pct"] <= MAX_DD_PCT)),
           dict(name="1년 연속 누적", value=f"{y_new['ret_pct']:+.2f}% vs 지금 {y_base['ret_pct']:+.2f}%", need="지금 정책 이상", ok=bool(y_new["ret_pct"] >= y_base["ret_pct"]))]
    hk, h_new, h_base = [], None, None
    if hold is not None and len(hold):                          # the holdout (never fitted on): no worse than the current policy
        h_new, h_base = run(hold, best["policy"]), run(hold, cur)
        if h_new["n"] >= HOLD_MIN and h_base["n"] >= HOLD_MIN:
            hk = [dict(name="holdout 누적", value=f"{h_new['ret_pct']:+.2f}% vs 지금 {h_base['ret_pct']:+.2f}%", need="지금 정책 이상", ok=bool(h_new["ret_pct"] >= h_base["ret_pct"])),
                  dict(name="holdout 평균 손실 <= 평균 이익 ($)", value=f"{h_new['avg_loss_usd']} / {h_new['avg_win_usd']}", need="손실 <= 이익", ok=bool(h_new["loss_ok"]))]
        else: hk = [dict(name="holdout 표본", value=f"{h_new['n']}건", need=f">= {HOLD_MIN}건이면 판정 (지금은 기록만)", ok=True)]
    good = all(c["ok"] for c in ck + hk)
    why = " · ".join(f"{'' if c['name'].startswith(('holdout', '1년')) else '뒤 구간 '}{c['name']} {c['value']} (기준 {c['need']})" for c in ck + hk if not c["ok"]) or "앞·뒤 구간·holdout 모두 통과"
    return dict(res, status="adopt" if good else "keep", chosen=best["policy"], chosen_is=best["is_"], chosen_oos=_slim(s_oos), oos_checks=ck + hk, monthly=mo,
                chosen_year=_slim(y_new), base_year=_slim(y_base), chosen_hold=_slim(h_new) if h_new else None, base_hold=_slim(h_base) if h_base else None, why=why, top=_top(rows))


def _slim(s: dict) -> dict:
    return {k: s.get(k) for k in ("n", "win", "win_lo", "ret_pct", "final", "mdd_pct", "avg_win_usd", "avg_loss_usd", "loss_ok", "avg_risk_pct",
                                  "max_gain_pct", "months_up", "skipped", "caps", "max_open_risk_pct", "ladder", "avg_win_bp", "avg_loss_bp")} | \
           dict(months=len(s.get("months") or []))


def _top(rows: list, k=8) -> list:
    r = sorted(rows, key=lambda r: (not r["ok_is"], -r["is_"]["ret_pct"]))[:k]
    return [dict(policy=x["policy"], ok_is=x["ok_is"], **{k_: x["is_"][k_] for k_ in ("n", "win", "win_lo", "ret_pct", "mdd_pct", "loss_ok")}) for x in r]


# ---------------- membership ----------------
FIT_MIN = 0.25      # open_fit: a plan is taken smaller only if at least this share of its risk still fits
HOLD_MIN = 10        # holdout trades the account must take before the holdout sample is judged


def _member_checks(lab: str, s: dict, p: dict | None, judged: bool = True) -> list:
    if not judged:
        return [dict(name=f"{lab} 표본", value=f"{s['n']}건", need=f">= {HOLD_MIN}건이면 판정 (지금은 기록만)", ok=True)]
    if p is None:
        return [dict(name=f"{lab} 누적", value=f"{s['ret_pct']:+.2f}%", need="> 0%", ok=bool(s["ret_pct"] > 0)),
                dict(name=f"{lab} 평균 손실 <= 평균 이익 ($)", value=f"{s['avg_loss_usd']} / {s['avg_win_usd']}", need="손실 <= 이익", ok=bool(s["loss_ok"])),
                dict(name=f"{lab} 낙폭", value=f"{s['mdd_pct']:.2f}%", need=f"<= {MAX_DD_PCT}%", ok=bool(s["mdd_pct"] <= MAX_DD_PCT))]
    lim = min(MAX_DD_PCT, DD_MULT * max(p["mdd_pct"], 0.5))
    return [dict(name=f"{lab} 누적", value=f"{s['ret_pct']:+.2f}% vs 없이 {p['ret_pct']:+.2f}%", need="넣기 전보다 높음", ok=bool(s["ret_pct"] > p["ret_pct"])),
            dict(name=f"{lab} 승률 하한", value=f"{s['win_lo']:.3f} vs 없이 {p['win_lo']:.3f}", need=f">= 넣기 전 − {WIN_TOL}", ok=bool(s["win_lo"] >= p["win_lo"] - WIN_TOL)),
            dict(name=f"{lab} 평균 손실 <= 평균 이익 ($)", value=f"{s['avg_loss_usd']} / {s['avg_win_usd']}", need="손실 <= 이익", ok=bool(s["loss_ok"])),
            dict(name=f"{lab} 낙폭", value=f"{s['mdd_pct']:.2f}%", need=f"<= {lim:.2f}%", ok=bool(s["mdd_pct"] <= lim))]


def membership(T: pd.DataFrame, cfg: dict, split, cands: list, tilts=None, filters=None, n_scored=19, capital=START_CAPITAL,
               hold: pd.DataFrame | None = None) -> dict:
    """Which plannable strategies the account takes (2026-10-21). Candidates in the owner's order (in-sample Wilson lower bound of
    the strategy's own trades, then its in-sample sum), added one at a time under the current size policy. The first is kept
    when it earns with average dollar loss <= average dollar win and drawdown <= MAX_DD_PCT in every sample; each next one
    only when, in every sample, the account with it returns more than without it, its win-rate lower bound drops by at most
    WIN_TOL (owner priority 1), average dollar loss <= average dollar win and the drawdown stays within min(MAX_DD_PCT,
    DD_MULT x the account without it). Samples: in sample, out of sample, and (when given) the holdout - trades from
    2026-10-01 on, data nothing was fitted on; the holdout is judged once the account takes >= HOLD_MIN trades in it.
    The live judge plans only for kept strategies (gate account)."""
    pol = policy_of(cfg); run = lambda keys, X_: simulate(X_[X_.strategy.isin(keys)], cfg, pol, tilts, filters, capital, n_scored)
    samples = [("앞 구간", T[T.entry < split]), ("뒤 구간", T[T.entry >= split])] + ([("holdout", hold)] if hold is not None and len(hold) else []) + [("1년 연속", T)]
    is_T = samples[0][1]
    def own(k):
        r = is_T[is_T.strategy == k].ret.values
        return (wilson_lo(int((r > 0).sum()), len(r)), float(r.sum()))
    order = sorted(cands, key=lambda k: own(k), reverse=True)
    kept, prev, last = [], None, {}
    for _ in range(len(order)):                                 # passes until nothing new is kept: a candidate refused
        added = False                                           # early is tried again against what was kept after it
        for k in order:
            if k in kept: continue
            res = {lab: run(kept + [k], X_) for lab, X_ in samples}
            ck = []
            for lab, _ in samples:
                judged = lab != "holdout" or (res[lab]["n"] >= HOLD_MIN and (prev is None or prev[lab]["n"] >= HOLD_MIN))
                ck += _member_checks(lab, res[lab], prev and prev[lab], judged)
            ok = all(c["ok"] for c in ck)
            last[k] = dict(strategy=k, kept=ok, with_=list(kept), checks=ck, is_=_slim(res["앞 구간"]), oos=_slim(res["뒤 구간"]),
                           hold=_slim(res["holdout"]) if "holdout" in res else None, year=_slim(res["1년 연속"]),
                           why=" · ".join(f"{c['name']} {c['value']} (기준 {c['need']})" for c in ck if not c["ok"]) or "통과")
            if ok: kept.append(k); prev = res; added = True
        if not added: break
    rows = [dict(last[k], order=i + 1) for i, k in enumerate(kept + [k for k in order if k not in kept])]
    return dict(kept=kept, rows=rows, policy=pol, samples=[lab for lab, _ in samples])


# ---------------- event cap study (2026-10-22) ----------------
EVENT_X = (None, 1.0, 2.0, 3.0)
EVENT_WINDOW_H = 1.0


def event_cap_study(T: pd.DataFrame, cfg: dict, split, cands: list, tilts=None, filters=None, n_scored=19, capital=START_CAPITAL, hold=None) -> dict:
    """Does "one cascade = one trade's budget" let the account take the fade on more coins? Liquidation cascades are
    market-wide (lab finding fade_edge_not_idiosyncrasy): 85 % of the fade's in-sample entries have another within an hour and
    the worst in-sample day (2025-10-10) fired 47 at once, which is where the 15 extra coins' 7 % account drawdown came from
    while their out-of-sample account return was 2.6 x the base's. Pre-registered reading (fixed before the result):
    membership() is re-run for each EVENT_X with the fade candidates only; a cap is "worth proposing" when, under it, every
    candidate is kept in every sample AND the kept account's whole-year return is >= the no-cap kept account's. RESEARCH
    ONLY: nothing is adopted here (the observation freeze forbids account-policy changes; adoption needs verdict_x to pass
    and the owner's approval)."""
    import copy
    out = dict(window_h=EVENT_WINDOW_H, rows=[], rule=event_cap_study.__doc__.split("\n\n")[0] if event_cap_study.__doc__ else None)
    for x in EVENT_X:
        c = copy.deepcopy(cfg); Z = c.setdefault("sizing", {})
        if x is None: Z.pop("event_cap", None)
        else: Z["event_cap"] = dict(window_h=EVENT_WINDOW_H, max_x=x)
        m = membership(T, c, split, cands, tilts, filters, n_scored, capital, hold=hold)
        kept = m["kept"]; pol = policy_of(c)
        yr = simulate(T[T.strategy.isin(kept)], c, pol, tilts, filters, capital, n_scored) if kept else None
        out["rows"].append(dict(max_x=x, kept=kept, all_kept=sorted(kept) == sorted(cands), year=_slim(yr) if yr else None,
                                skipped_event=(yr or {}).get("skipped", {}).get("사건 한도"), capped=((yr or {}).get("caps") or {}).get("event"),
                                rows=[dict(strategy=r["strategy"], kept=r["kept"], failed=[c_["name"] for c_ in r["checks"] if not c_["ok"]],
                                           is_=r.get("is_"), oos=r.get("oos"), hold=r.get("hold"), year=r.get("year")) for r in m["rows"]]))
    base = out["rows"][0]; base_ret = ((base.get("year") or {}).get("ret_pct")) or -1e9
    good = [r for r in out["rows"][1:] if r["all_kept"] and ((r.get("year") or {}).get("ret_pct") or -1e9) >= base_ret]
    if good:
        b = max(good, key=lambda r: (r["year"] or {}).get("ret_pct") or -1e9)
        out.update(status="worth_proposing", best_x=b["max_x"], why=f"사건 한도 {b['max_x']:g}배: 후보 전부 편입, 1년 연속 {b['year']['ret_pct']:+.2f}% (한도 없이 {base_ret:+.2f}%)")
    else:
        out.update(status="not_better", best_x=None, why="어느 한도에서도 '후보 전부 편입 + 1년 수익 유지'를 함께 만족하지 못함")
    out["frozen_note"] = "연구 전용: 채택은 verdict_x 통과 + 운영자 승인 뒤"
    return out


# ---------------- universes ----------------
def universes(scores: list, T_all: pd.DataFrame, split) -> dict:
    """live = strategies the judge can plan for now (status selected / candidate); is_pick = chosen in sample only: the
    strategy earns in sample with its live exit, average loss <= average win, >= 30 trades (honest: no out-of-sample choice)."""
    live = sorted({s["strategy_id"] for s in scores or [] if s.get("status") in ("selected", "candidate")})
    pick = []
    for k, g in T_all[T_all.entry < split].groupby("strategy"):
        r = g.ret.values; w, l = r[r > 0], -r[r < 0]
        if len(r) >= 30 and r.sum() > 0 and len(w) and (not len(l) or l.mean() <= w.mean()): pick.append(k)
    return dict(live=live, is_pick=sorted(pick))


def exit_compare(T: pd.DataFrame, split) -> dict:
    """Per strategy and exit kind, out of sample: what the live plan's exit earns (default plan vs validated rule)."""
    out = {}
    for (k, kind), g in T[T.entry >= split].groupby(["strategy", "exit_kind"]):
        r = g.ret.values * 1e4; w, l = r[r > 0], -r[r < 0]
        out.setdefault(k, {})[kind] = dict(n=int(len(r)), win=round(float((r > 0).mean()), 4), mean_bp=round(float(r.mean()), 2), sum_bp=round(float(r.sum()), 1),
                                           avg_win_bp=round(float(w.mean()), 2) if len(w) else None, avg_loss_bp=round(float(l.mean()), 2) if len(l) else None)
    return out
