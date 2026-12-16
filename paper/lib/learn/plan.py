"""Signal combiner and position plans. OBSERVATION ONLY: plans are tracked on paper against closed bars; nothing is sent, and
no engine, zoo target or shadow order reads these files.

signal (one per coin and side: strategies agreeing on the same coin and side are merged into one; opposite sides on the
same coin are never netted, they get a conflict score)
  signal_id, strategy_id (list), strategy_version (list), symbol, venue, market_type, side, confidence, entry_zone {min,max},
  invalidation_price, expected_edge_bps, estimated_cost_bps, expected_net_edge_bps, max_leverage, max_notional_usd,
  signal_created_at, signal_expires_at, reason_codes, risk_flags, conflict_score, conflict_with, gates, decision,
  plan_result, final, reject_reasons, position_plan_id
  conflict_score = opposite strength / (own + opposite), strength = sum of status weights (config combine.status_weight)
  edge: mean over the members whose strategy is selected / candidate (all members when none is)
plan gates, all required (gates[name] true / false):
  strategy     a member strategy is selected or candidate
  not_expired  start time known and now <= expiry   (a position held before tracking began is expired: never a late entry).
               Start time = the NEWEST member entry (2026-10-29; was the oldest): a strategy that enters a coin another
               strategy already holds the same way is a new signal, not one that expired with the older entry (445 of 593
               zoo entries 10-21..10-29 never reached the ledger that way). member_entries = the members whose own entry is inside
               their own lifetime (signal_ttl_bars x their timeframe): only those can be new in the ledger.
  net_edge     expected net edge after cost > 0
  market_data  price and ATR present, coin regime data not insufficient; in live mode the price is the Hyperliquid mid no
               older than 15 s (HL is the base price, owner 2026-10-21): a stale feed fails this gate (monitor), never an old price;
               HL further than venues.max_hl_dev_bp from the live consensus of the other perps (>= 3 fresh) also fails it
               (lib/learn/xvenue.py; the other cross-venue readings are risk flags only)
  regime       market regime status ok and coin regime status ok (low_confidence / ambiguous / unknown fail)
  conflict     conflict_score <= combine.max_conflict
  min_order    notional >= venue minimum order
  risk         stop distance > 0 and capital > 0, so risk amount and size can be computed
  loss_size    average loss <= average win (owner 2026-10-21, hard) on the exit this plan will use, out of sample: the validated
               rule's (or validated fallback rule's) OOS stats, else the default 1-2-3R plan replayed (exits.json default_plan,
               also a positive sum in and out of sample), else the strategy's own exit (old exits.json); no evidence fails
  entry_filter the strategy's validated entry filter (lib/learn/entry.py, state/learn/entry_filters.json) does not exclude the
               coin's market buckets now (now.json, at most 2 h old) or the side; a validated filter with no bucket data fails;
               no validated filter passes (the other gates still apply)
  account      the strategy is kept by the whole-account replay (lib/learn/account.membership, state/learn/account.json):
               adding it keeps the account's cumulative return up, its win-rate lower bound within 2pp, dollar loss <= win
               and the drawdown in both samples; no account replay yet passes
  exposure     no active plan on this coin yet and open risk + this plan's risk <= sizing.max_open_risk_pct of the balance
               (fails -> wait: it frees up when a plan closes)
decision: expired (not_expired fails) > reject (strategy / net_edge / min_order / loss_size / entry_filter / account fail) > conflict > monitor (market_data
          fails) > reject (risk fails with data present) > wait (only the regime gate fails) > plan (every gate passes = final)
plan_result: pending (a plan was made) | rejected | conflict | no_plan (expired, monitor, wait)
plan
  entry_zone, initial_stop, risk_amount, position_size, take_profit_1..3, partial_exit_ratio, break_even_trigger,
  trailing_stop_rule, time_stop, emergency_exit, invalidation_condition, state, log (every state change)
plan states: pending, open, losing, partial_exit (a take profit below the break-even R), breakeven, trailing, time_exit,
  stopped, fully_exited, invalidated (before entry: closed beyond the invalidation price or the signal disappeared),
  conflict (before entry: an opposite signal beyond the limit), rejected (before entry: the strategy turned rejected or the
  net edge turned <= 0), emergency_exit; no_plan is a signal's plan_result, never a stored plan
"""
from __future__ import annotations
import hashlib
import pandas as pd

LIVE = False
STATES = ("pending", "open", "losing", "partial_exit", "breakeven", "trailing", "time_exit", "stopped", "fully_exited",
          "invalidated", "conflict", "rejected", "emergency_exit")
PLAN_RESULTS = ("no_plan", "pending", "conflict", "rejected")
DONE = ("time_exit", "stopped", "fully_exited", "invalidated", "conflict", "rejected", "emergency_exit")
GATES = ("strategy", "not_expired", "net_edge", "market_data", "regime", "conflict", "min_order", "risk", "loss_size", "entry_filter", "account", "exposure")
HARD = ("strategy", "net_edge", "min_order", "loss_size", "entry_filter", "account", "risk")
LOCK_BP = 1.0         # same as lib/learn/exits.LOCK_BP
STATUS_W = {"selected": 1.0, "candidate": 0.6, "active": 0.3, "shadow_only": 0.3, "insufficient_data": 0.2, "paused": 0.1, "rejected": 0.1}
TF_MIN = {"5m": 5, "15m": 15, "1h": 60, "4h": 240}


def _id(*xs):
    return hashlib.sha1("|".join(str(x) for x in xs).encode()).hexdigest()[:12]


def decide(g: dict) -> str:
    if not g["not_expired"]: return "expired"
    if not all(g[k] for k in HARD if k != "risk"): return "reject"
    if not g["conflict"]: return "conflict"
    if not g["market_data"]: return "monitor"
    if not g["risk"]: return "reject"
    if not g["regime"]: return "wait"
    if not g["exposure"]: return "wait"
    return "plan"


RESULT = {"plan": "pending", "reject": "rejected", "conflict": "conflict", "expired": "no_plan", "monitor": "no_plan", "wait": "no_plan"}


def pick_exit(ids: list, S: dict, exits: dict | None, vol: str | None) -> dict | None:
    """The validated exit rule of the best member (selected / candidate first), for the coin's volatility bucket now."""
    from learn.exits import rule_for
    order = sorted(ids, key=lambda k: (S[k]["status"] not in ("selected", "candidate"), ids.index(k)))
    for k in order:
        r, src = rule_for(exits, k, vol)
        if r:
            x = (exits or {}).get(k) or {}; b = (x.get("by_vol") or {}).get(vol or "")
            st = b if b and b.get("status") == "validated" else x if x.get("status") == "validated" else (x.get("fallback") or {})
            return dict(rule=r, strategy=k, source=src, oos=st.get("oos"), original_oos=(st.get("original") or x.get("original") or {}).get("oos"))
    return None


def loss_evidence(ids: list, S: dict, exits: dict | None, ex: dict | None) -> dict:
    """Win / loss sizes of the exit the plan will actually use. A validated rule: its OOS results. No validated rule: the plan
    is the default 1-2-3R plan, so its own replay (exits.default_plan, stored as default_plan) - average loss <= average win
    out of sample AND a positive cumulative profit both in and out of sample (2026-10-21: the account replay showed the
    default plan losing where the strategy's own exit, used here before, made money). Old exits.json without default_plan:
    the strategy's own exit, as before."""
    from learn.exits import loss_ok
    if ex and ex.get("oos"): o, src, cum = ex["oos"], f"{ex['source']} 새 청산 뒤 구간", None
    else:
        o, src, cum = None, "청산 성적 없음", None
        for k in sorted(ids, key=lambda k: (S[k]["status"] not in ("selected", "candidate"), ids.index(k))):
            x = (exits or {}).get(k) or {}; d = x.get("default_plan") or {}
            if (d.get("oos") or {}).get("n"):
                o, src = d["oos"], f"{k} 기본 1·2·3R 플랜 뒤 구간"
                cum = dict(is_sum_bp=(d.get("is_") or {}).get("sum_bp"), oos_sum_bp=o.get("sum_bp")); break
            b = (x.get("original") or {}).get("oos")
            if b and b.get("n"): o, src = b, f"{k} 원래 청산 뒤 구간"; break
    ok = bool(o) and loss_ok(o)
    if ok and cum is not None: ok = (cum["is_sum_bp"] or 0) > 0 and (cum["oos_sum_bp"] or 0) > 0
    return dict(ok=ok, source=src, n=(o or {}).get("n"), avg_win_bp=(o or {}).get("avg_win_bp"), avg_loss_bp=(o or {}).get("avg_loss_bp"), win=(o or {}).get("win"),
                cum=cum)


def signals(now: pd.Timestamp, zoo: dict, scores: list, coins: dict, entries: dict, wallet: dict, venue_spec: dict, cfg: dict,
            market_regime: dict, exits: dict | None = None, book: dict | None = None, entry_filters: dict | None = None,
            buckets: dict | None = None, account_members: list | None = None) -> list:
    """zoo: {strategy: {pos: {coin: -1..1}}}; scores: scoring.score_all output; coins: {coin: regime record};
    entries: {(strategy, coin): (iso time, side)} from the live journal; wallet: {capital_usd, leverage}."""
    P = cfg["plan"]; CB = cfg.get("combine") or {}; SW_ = dict(STATUS_W, **(CB.get("status_weight") or {}))
    max_conf = CB.get("max_conflict", 0.25); S = {x["strategy_id"]: x for x in scores}; comp = {}
    for k, z in zoo.items():
        sx = S.get(k)
        if not sx: continue
        for c, p in (z.get("pos") or {}).items():
            if not p or c == "PAIR": continue
            comp.setdefault((c, 1 if p > 0 else -1), []).append((k, sx))
    strength = {key: sum(SW_.get(sx["status"], 0.0) for _, sx in m) for key, m in comp.items()}
    m_ok = market_regime.get("status") == "ok"
    out = []
    for (c, side), members in sorted(comp.items()):
        rg = coins.get(c) or {}; ft = rg.get("features") or {}; lv = rg.get("live")
        px, atr = (lv.get("price") if lv is not None else ft.get("close")), ft.get("atr_pct")   # live mode: fresh venue mid or nothing
        ids = [k for k, _ in members]; good = [k for k in ids if S[k]["status"] in ("selected", "candidate")]
        mk = {k: entries[(k, c)][0] for k in ids if entries.get((k, c)) and entries[(k, c)][1] == side}
        created = max(mk.values(), key=pd.Timestamp) if mk else None      # newest member entry (see not_expired above)
        tfk = dict(members)                                               # a member is new only inside its OWN lifetime (never a late entry)
        fresh = {k: t for k, t in mk.items() if now <= pd.Timestamp(t) + pd.Timedelta(minutes=P["signal_ttl_bars"] * TF_MIN.get(tfk[k].get("tf"), 60))}
        ttl = P["signal_ttl_bars"] * max(TF_MIN.get(s.get("tf"), 60) for _, s in members)
        exp = (pd.Timestamp(created) + pd.Timedelta(minutes=ttl)) if created else None
        edge = [S[k]["expected_edge_bps"] for k in (good or ids) if S[k].get("expected_edge_bps") is not None]
        cost = members[0][1].get("estimated_cost_bps")
        net = round(sum(edge) / len(edge) - cost, 2) if edge and cost is not None else None
        own, opp = strength[(c, side)], strength.get((c, -side), 0.0)
        cscore = round(opp / (own + opp), 3) if opp > 0 else 0.0
        cwith = [k for k, _ in comp.get((c, -side), [])]
        ok_px = px is not None and atr is not None and atr > 0
        zone = dict(min=round(px * (1 - P["zone_atr"] * atr), 8), max=round(px * (1 + P["zone_atr"] * atr), 8)) if ok_px else None
        ex = pick_exit(ids, S, exits, rg.get("vol_bucket"))
        stop_atr = ex["rule"]["sl"] if ex else P["stop_atr"]
        inval = round(px * (1 - side * stop_atr * atr), 8) if ok_px else None
        notional = wallet["capital_usd"] * wallet.get("leverage", 1.0) / max(len(S), 1) * len(ids)
        mins = float((venue_spec.get(c) or {}).get("min_quote") or 0.0)
        risk_ok = ok_px and wallet.get("capital_usd", 0) > 0 and abs(px - inval) > 0
        le = loss_evidence(ids, S, exits, ex)
        from learn import xvenue as XV
        vx_ok, vx_why, vx_flags = XV.apply(lv, rg.get("venues_hourly"), side, cfg.get("venues"))
        from learn.entry import blocked
        k0 = ex["strategy"] if ex else sorted(ids, key=lambda k: (S[k]["status"] not in ("selected", "candidate"), ids.index(k)))[0]
        from learn.entry import agree_label
        bk_ = (buckets or {}).get(c)
        if bk_ is not None: bk_ = dict(bk_, agree=agree_label(len(ids), [k for k, _ in comp.get((c, -side), [])]))
        ef_block, ef_why = blocked(entry_filters, k0, bk_, "long" if side > 0 else "short")
        acc_ok = account_members is None or k0 in account_members                   # account replay membership (lib/learn/account.membership); None = not computed yet
        g = dict(strategy=bool(good), not_expired=exp is not None and now <= exp, net_edge=net is not None and net > 0,
                 market_data=ok_px and rg.get("data_quality") not in (None, "insufficient") and vx_ok,
                 regime=m_ok and rg.get("status") == "ok", conflict=cscore <= max_conf, min_order=notional >= mins, risk=bool(risk_ok), loss_size=le["ok"], entry_filter=not ef_block, account=acc_ok,
                 exposure=book is None or (c not in book.get("active_coins", ()) and book.get("open_risk_pct", 0) + book.get("risk_pct", 0) <= book.get("max_open_risk_pct", 1e9)))
        rej = []
        if not g["strategy"]: rej.append("선택·후보 전략 없음")
        if not g["net_edge"]: rej.append("비용 후 기대 엣지 없음" if net is not None else "엣지·비용 데이터 부족")
        if not ok_px: rej.append("실시간 가격 끊김 (15초 넘게 갱신 없음)" if lv is not None and lv.get("price") is None else "가격·ATR 데이터 부족")
        elif not vx_ok: rej.extend(vx_why)
        elif not g["market_data"]: rej.append("코인 국면 데이터 부족")
        if exp is None: rej.append("진입 시각 모름 (추적 시작 전부터 보유): 늦은 진입 금지")
        elif now > exp: rej.append("신호 만료")
        if not g["conflict"]: rej.append(f"반대 신호와 충돌 (충돌 점수 {cscore} > {max_conf})")
        if not g["min_order"]: rej.append(f"최소 주문 ${mins:.0f} 미달")
        if not g["risk"]: rej.append("위험 한도 계산 불가")
        if ef_block: rej.append(ef_why)
        if not acc_ok: rej.append(f"{k0} 계좌 편입 안 됨 (계좌 재생 편입 전략: {', '.join(account_members) or '없음'})")
        if not g["loss_size"]:
            if not le["n"]: rej.append("청산 성적 없음: 평균 손실 크기를 모름")
            elif le.get("cum") and (le["avg_loss_bp"] or 0) <= (le["avg_win_bp"] or 0):
                rej.append(f"누적 이익 없음: 앞 {le['cum']['is_sum_bp']}bp · 뒤 {le['cum']['oos_sum_bp']}bp ({le['source']})")
            else: rej.append(f"평균 손실 {le['avg_loss_bp']}bp > 평균 이익 {le['avg_win_bp']}bp ({le['source']})")
        if not g["exposure"]:
            rej.append(f"{c} 플랜 이미 진행 중" if c in (book or {}).get("active_coins", ()) else
                       f"열린 위험 {book.get('open_risk_pct', 0):.2f}% + {book.get('risk_pct', 0):.2f}% > 한도 {book.get('max_open_risk_pct')}%")
        if not g["regime"]:
            if not m_ok: rej.append(f"시장 국면 {market_regime.get('status', 'missing')}: 자동 승격 안 함")
            if rg.get("status") != "ok": rej.append(f"{c} 국면 {rg.get('status', 'missing')}: 자동 승격 안 함")
        flags = []
        if cwith: flags.append(f"conflict: 같은 코인 반대 방향 신호 ({', '.join(cwith)}) 충돌 점수 {cscore}")
        if rg.get("regime") == "liquidation_stress": flags.append("regime: liquidation_stress")
        if rg.get("data_quality") != "ok": flags.append(f"regime data {rg.get('data_quality', 'missing')}")
        if market_regime.get("status") in ("low_confidence", "ambiguous"): flags.append(f"market regime {market_regime['status']}")
        if lv and lv.get("ofi_5m") is not None and (lv.get("trades_5m") or 0) >= 20 and lv["ofi_5m"] * side <= -0.3:
            flags.append(f"주문흐름 반대 (5분 OFI {lv['ofi_5m']:+.2f}, {lv['trades_5m']}건)")
        if lv and lv.get("lighter_hl_bp") is not None and abs(lv["lighter_hl_bp"]) >= 10: flags.append(f"Lighter−HL {lv['lighter_hl_bp']:+.1f}bp")
        flags.extend(vx_flags)
        if not ex: flags.append("청산 규칙 미검증 (기본 1·2·3R)")
        sm = (rg.get("smart") or {})
        if sm.get("n", 0) >= 5 and (sm.get("bias") or 0) * side <= -0.7: flags.append("smart money 반대")
        dec = decide(g)
        conf = round(min(1.0, sum(S[k]["confidence"] for k in ids) / len(ids) * (1 + 0.1 * (len(ids) - 1))) * (1 - cscore), 3)
        codes = [f"strategy:{k}:{S[k]['status']}" for k in ids] + [f"market_regime:{market_regime.get('status')}", f"coin_regime:{rg.get('status')}",
                 f"conflict_score:{cscore}", f"net_edge_bps:{net}"] + [f"gate_fail:{k}" for k in GATES if not g[k]]
        sid = _id(c, side, ",".join(ids), created)
        out.append(dict(signal_id=sid, strategy_id=ids, strategy_version=[S[k]["strategy_version"] for k in ids], symbol=c, venue="lighter",
                        market_type="perp", side="long" if side > 0 else "short", confidence=conf, entry_zone=zone, invalidation_price=inval,
                        expected_edge_bps=round(sum(edge) / len(edge), 2) if edge else None, estimated_cost_bps=cost, expected_net_edge_bps=net,
                        max_leverage=wallet.get("leverage", 1.0), max_notional_usd=round(notional, 2), signal_created_at=created, member_entries=fresh,
                        signal_expires_at=None if exp is None else str(exp), expired=not g["not_expired"], reason_codes=codes,
                        risk_flags=flags, conflict_score=cscore, conflict_with=cwith, gates=g, decision=dec, plan_result=RESULT[dec],
                        final=dec == "plan", reject_reasons=rej, market_regime=market_regime.get("regime"),
                        market_regime_status=market_regime.get("status"), price_source=(lv or {}).get("price_source") or ("bar_close" if lv is None else None),
                        live=None if lv is None else {k: lv.get(k) for k in ("price", "ret_1m", "ret_5m", "ofi_1m", "ofi_5m", "trades_5m", "lighter_hl_bp", "spot_premium_bp",
                                                       "consensus_mid", "hl_vs_consensus_bp", "venues_fresh", "ofi_5m_all", "flow_venues", "vol_5m_all_usd", "hl_vol_share", "funding_gap_h")},
                        exit_rule=ex, loss_check=le, entry_filter=dict(strategy=k0, status=((entry_filters or {}).get(k0) or {}).get("status"), blocked=ef_block, why=ef_why), position_plan_id=None, _px=px, _atr=atr))
    return out


def sizing(plans: dict, cfg: dict, start_capital: float) -> dict:
    """Paper balance and risk step from the closed paper plans, replayed in close order (deterministic).
    Step up one rung after `window` closed trades on the current rung with Wilson win lower bound >= min_win_lo and sum R > 0;
    step down one rung after `consec_losses` losses in a row or a drawdown >= drawdown_pct from the peak balance."""
    from learn.exits import wilson_lo
    Z = cfg.get("sizing") or {}; steps = Z.get("risk_steps_pct") or [cfg["plan"]["risk_pct"] * 100]
    up, dn = Z.get("step_up") or {}, Z.get("step_down") or {}
    closed = sorted([p for p in plans.values() if p["state"] in DONE and p.get("filled", 0) > 0], key=lambda p: p["log"][-1]["at"])
    step = min(Z.get("start_step", 0), len(steps) - 1); bal = peak = start_capital; run, losses, hist = [], 0, []
    for p in closed:
        r = p.get("realized_r", 0.0); bal += r * p.get("risk_amount", 0.0); peak = max(peak, bal); run.append(r)
        losses = losses + 1 if r < 0 else 0
        dd = (peak - bal) / peak * 100 if peak > 0 else 0.0
        if (losses >= dn.get("consec_losses", 2) or dd >= dn.get("drawdown_pct", 3.0)) and step > 0:
            step -= 1; hist.append(dict(at=p["log"][-1]["at"], to=step, why=f"연속 손실 {losses}" if losses >= dn.get("consec_losses", 2) else f"낙폭 {dd:.1f}%"))
            run, losses = [], 0; peak = bal
        elif len(run) >= up.get("window", 20):
            w = sum(x > 0 for x in run); lo = wilson_lo(w, len(run))
            if lo >= up.get("min_win_lo", 0.55) and sum(run) > up.get("min_sum_r", 0.0) and step < len(steps) - 1:
                step += 1; hist.append(dict(at=p["log"][-1]["at"], to=step, why=f"{len(run)}건 승률 하한 {lo:.2f}, 합 {sum(run):+.2f}R")); run = []
    active = [p for p in plans.values() if p["state"] not in DONE]
    open_risk = sum(p.get("risk_amount", 0.0) * p.get("remaining", 1.0) for p in active if p["state"] != "pending") + \
                sum(p.get("risk_amount", 0.0) for p in active if p["state"] == "pending")
    w = sum(p.get("realized_r", 0) > 0 for p in closed)
    mode = Z.get("mode", "slice"); nsteps = Z.get("notional_steps_pct") or [5.0, 10.0, 15.0, 20.0]
    return dict(step=step, steps_pct=steps, risk_pct=steps[step], mode=mode, notional_steps_pct=nsteps if mode == "notional" else None,
                notional_pct=nsteps[min(step, len(nsteps) - 1)] if mode == "notional" else None, balance=round(bal, 2), start_capital=start_capital, peak=round(peak, 2),
                closed=len(closed), wins=w, win=round(w / len(closed), 4) if closed else None, win_lo=round(wilson_lo(w, len(closed)), 4) if closed else None,
                sum_r=round(sum(p.get("realized_r", 0) for p in closed), 4), on_rung=len(run), need_on_rung=up.get("window", 20), history=hist[-20:],
                open_risk_usd=round(open_risk, 2), open_risk_pct=round(open_risk / bal * 100, 3) if bal > 0 else None,
                active_coins=sorted({p["symbol"] for p in active}), max_open_risk_pct=Z.get("max_open_risk_pct", 2.0))


def nominal_risk_pct(sig: dict, cfg: dict, SZ: dict, mult: float = 1.0) -> float | None:
    """The risk % of the balance a new plan for this signal takes, before the leverage / gain caps (the open-risk gate):
    mode slice / risk = the ladder rung x the multiplier; mode notional = the rung's notional % x the multiplier x the stop
    distance. Both capped at sizing.max_trade_risk_pct."""
    Z = cfg.get("sizing") or {}; mtr = Z.get("max_trade_risk_pct", 1.0)
    if Z.get("mode", "slice") != "notional": return min(SZ["risk_pct"] * mult, mtr)
    px, inv = sig.get("_px"), sig.get("invalidation_price")
    if not px or inv is None: return None
    return min((SZ.get("notional_pct") or 0.0) * mult * abs(px - inv) / px, mtr)


FIT_MIN = 0.25    # same as lib/learn/account.FIT_MIN


def fit_share(rp: float | None, open_pct: float, max_open: float, fit_on: bool) -> float | None:
    """Share of a new plan's risk that goes in: 1.0 when it fits under max_open; with open_fit, the room left as a share of
    the plan's risk when that is >= FIT_MIN (the plan is made that much smaller); else None (no plan this time)."""
    if rp is None: return None
    if open_pct + rp <= max_open: return 1.0
    room = max_open - open_pct
    return (room / rp) if fit_on and rp > 0 and room >= FIT_MIN * rp else None


def make_plan(sig: dict, capital: float, cfg: dict, now: pd.Timestamp, risk_pct: float | None = None, notional_pct: float | None = None) -> dict | None:
    """Size modes (config sizing.mode, chosen by the account replay lib/learn/account.py): slice = risk % / stop distance, capped
    at the signal's per-strategy slice max_notional_usd (start capital x leverage / scored strategies; the live behaviour until
    2026-10-21, kept as the default); risk = the same without the slice; notional = notional_pct % of the balance (ladder rung x
    multiplier), so dollars move with the per-unit returns the exit rules were validated on. All modes: risk <= max_trade_risk_pct,
    leverage, one trade gains <= max_trade_gain_pct_of_balance."""
    P = cfg["plan"]; Z = cfg.get("sizing") or {}; px, atr = sig.get("_px"), sig.get("_atr")
    if px is None or atr is None: return None
    side = 1 if sig["side"] == "long" else -1
    entry = px; stop = sig["invalidation_price"]; R = abs(entry - stop)
    mode = Z.get("mode", "slice"); caps = []
    if mode == "notional" and notional_pct is not None:
        size = capital * notional_pct / 100 / entry if R > 0 else 0.0
        mtr = Z.get("max_trade_risk_pct", 1.0) / 100
        if R > 0 and size * R > capital * mtr: size = capital * mtr / R; caps.append(f"1회 위험 {Z.get('max_trade_risk_pct', 1.0)}% 한도")
        rp = size * R / capital if capital > 0 else 0.0
    else:
        rp = (risk_pct / 100) if risk_pct is not None else P["risk_pct"]
        risk = capital * rp; size = (risk / R if mode == "risk" else min(risk / R, sig["max_notional_usd"] / entry)) if R > 0 else 0.0
    lev_cap = capital * Z.get("max_leverage", 1e9) / entry
    if size > lev_cap: size = lev_cap; caps.append(f"레버리지 {Z.get('max_leverage')}배 한도")
    rl = ((sig.get("exit_rule") or {}).get("rule")) or {}
    first_tp = (rl["tp"] * atr * entry) if rl.get("tp") else (P["tp_r"][-1] * R if not rl else None)   # largest single gain this plan can book
    if first_tp:
        g_cap = capital * Z.get("max_trade_gain_pct_of_balance", 1e9) / 100 / first_tp
        if size > g_cap: size = g_cap; caps.append(f"1회 이익 잔고의 {Z.get('max_trade_gain_pct_of_balance')}% 한도")
    risk = size * R
    tps = [round(entry + side * r * R, 8) for r in P["tp_r"]]
    ex = sig.get("exit_rule"); rl = (ex or {}).get("rule")
    pid = _id("plan", sig["signal_id"])
    if rl:                                                      # the validated rule exactly as tested: one take profit, no BE / trailing
        tp = None if rl["tp"] is None else round(entry + side * rl["tp"] * atr * entry, 8)
        return dict(position_plan_id=pid, signal_id=sig["signal_id"], symbol=sig["symbol"], venue=sig["venue"], side=sig["side"], mode="observe", size_caps=caps, risk_pct=round(rp * 100, 4),
                    gain_pct_of_margin=None if not first_tp else round(first_tp / entry * Z.get("max_leverage", 1.0) * 100, 3), exit_rule=ex, entry_zone=sig["entry_zone"], entry_ref=entry, initial_stop=stop, stop=stop, risk_amount=round(risk, 4),
                    position_size=round(size, 8), take_profit_1=tp, take_profit_2=None, take_profit_3=None, partial_exit_ratio=[1.0], tp_r=[rl["tp"] / rl["sl"] if rl["tp"] else None],
                    break_even_trigger=None, trailing_stop_rule=None, exit_on_signal=bool(rl["sig"]),
                    lock_profit=None if rl.get("be") is None else dict(at_atr=rl["be"], trigger=round(entry + side * rl["be"] * atr * entry, 8),
                                                                    stop_to=round(entry * (1 + side * ((sig.get("estimated_cost_bps") or 0) + LOCK_BP) / 1e4), 8),
                                                                    rule=f"{rl['be']}×ATR 이익이 나면 손절을 진입가 + 비용 + {LOCK_BP}bp 로"),
                    time_stop=dict(bars=rl["T"], at=str(now + pd.Timedelta(minutes=15 * rl["T"]))),
                    emergency_exit=["입력 데이터 30분 이상 지연", "거래소 호가 없음"],
                    invalidation_condition=f"가격이 {stop} {'아래' if side > 0 else '위'}로 (손절 {rl['sl']}×ATR)",
                    state="pending", filled=0.0, remaining=1.0, realized_r=0.0, bars=0, created=str(now),
                    expires_at=sig["signal_expires_at"], log=[dict(at=str(now), frm=None, to="pending", reason=f"계획 생성 · 청산 규칙 {ex['source']}")])
    return dict(position_plan_id=pid, signal_id=sig["signal_id"], symbol=sig["symbol"], venue=sig["venue"], side=sig["side"], mode="observe",
                size_caps=caps, risk_pct=round(rp * 100, 4), gain_pct_of_margin=None if not first_tp else round(first_tp / entry * Z.get("max_leverage", 1.0) * 100, 3),
                entry_zone=sig["entry_zone"], entry_ref=entry, initial_stop=stop, stop=stop, risk_amount=round(risk, 4), position_size=round(size, 8),
                take_profit_1=tps[0], take_profit_2=tps[1], take_profit_3=tps[2], partial_exit_ratio=P["tp_ratio"],
                tp_r=P["tp_r"], break_even_trigger=dict(at_r=P["break_even_at_r"], price=round(entry + side * P["break_even_at_r"] * R, 8),
                                                        rule=f"{P['break_even_at_r']}R 이상 익절이 체결되면 손절을 진입가로"),
                trailing_stop_rule=dict(after="take_profit_2", atr_mult=P["trail_atr"], atr=round(atr * entry, 8),
                                        rule=f"2차 익절 뒤 손절 = 최고가(숏은 최저가) ∓ {P['trail_atr']}×ATR, 되돌아가지 않음"),
                time_stop=dict(bars=P["time_stop_bars"], at=str(now + pd.Timedelta(minutes=15 * P["time_stop_bars"]))),
                emergency_exit=["입력 데이터 30분 이상 지연", "거래소 호가 없음"],
                invalidation_condition=f"종가가 {stop} {'아래' if side > 0 else '위'}로 마감",
                state="pending", filled=0.0, remaining=1.0, realized_r=0.0, bars=0, created=str(now),
                expires_at=sig["signal_expires_at"], log=[dict(at=str(now), frm=None, to="pending", reason="계획 생성")])


def _go(p, to, at, price, reason):
    if p["state"] != to: p["log"].append(dict(at=str(at), frm=p["state"], to=to, price=price, reason=reason)); p["state"] = to


def step_plan(p: dict, bar: dict, emergency: str | None = None) -> dict:
    """Advance one closed bar {at, high, low, close}. Paper only: fills at the zone mid, exits at the level."""
    if p["state"] in DONE: return p
    side = 1 if p["side"] == "long" else -1; at = bar["at"]
    if emergency and p["state"] not in ("pending",):
        _go(p, "emergency_exit", at, bar["close"], emergency); return p
    if p["state"] == "pending":
        z = p["entry_zone"]
        if p.get("expires_at") and pd.Timestamp(at) > pd.Timestamp(p["expires_at"]):
            _go(p, "fully_exited", at, None, "만료: 진입 가격대 미도달"); return p
        if bar["low"] <= z["max"] and bar["high"] >= z["min"]:
            p["entry"] = round(bar["close"] if bar.get("tick") else (z["min"] + z["max"]) / 2, 8); p["filled"] = 1.0
            if bar.get("tick"):                                         # live: the time stop counts from the fill
                p["time_stop"]["at"] = str(pd.Timestamp(at) + pd.Timedelta(minutes=15 * p["time_stop"]["bars"]))
            _go(p, "open", at, p["entry"], "진입 가격대 도달" + (" (실시간 가격)" if bar.get("tick") else ""))
        elif side * (bar["close"] - p["initial_stop"]) <= 0:
            _go(p, "invalidated", at, bar["close"], "진입 전 무효화 가격 넘어 마감")
        return p
    tick = bool(bar.get("tick"))
    if not tick: p["bars"] += 1
    e = p["entry"]; R = abs(e - p["initial_stop"])
    hi, lo = (bar["high"], bar["low"]) if side > 0 else (-bar["low"], -bar["high"])
    se, sstop = side * e, side * p["stop"]
    if lo <= sstop:                                            # stop first when both are touched
        px_out = bar["close"] if tick else p["stop"]           # live: out at the tick that crossed (a gap costs), bars: at the level
        r = side * (px_out - e) / R * p["remaining"]; p["realized_r"] = round(p["realized_r"] + r, 4); p["remaining"] = 0.0
        first = p["stop"] == p["initial_stop"]
        _go(p, "stopped" if first else "fully_exited", at, px_out, "손절" if first else "손익분기·추적 손절"); return p
    for i, key in enumerate(("take_profit_1", "take_profit_2", "take_profit_3")):
        lvl = p[key]; done = p.get(f"tp{i + 1}_done")
        if lvl is None: continue
        if not done and hi >= side * lvl:
            q = min(p["partial_exit_ratio"][i], p["remaining"]) if i < min(2, len(p["partial_exit_ratio"])) else p["remaining"]
            p["realized_r"] = round(p["realized_r"] + side * (lvl - e) / R * q, 4); p["remaining"] = round(p["remaining"] - q, 6); p[f"tp{i + 1}_done"] = True
            if p["remaining"] <= 1e-9: _go(p, "fully_exited", at, lvl, f"{i + 1}차 익절, 전량 청산"); return p
            be = bool(p.get("break_even_trigger")) and not p.get("be_done") and (p.get("tp_r") or [1.0, 2.0, 3.0])[i] >= p["break_even_trigger"]["at_r"]
            if be and side * e > side * p["stop"]: p["stop"] = e
            if be: p["be_done"] = True
            if i == 0: _go(p, "breakeven", at, lvl, "1차 익절, 손절을 진입가로") if be else _go(p, "partial_exit", at, lvl, "1차 익절 (부분 청산)")
            elif i == 1: _go(p, "trailing", at, lvl, "2차 익절, 추적 손절 시작" + (", 손절을 진입가로" if be else ""))
            else: _go(p, "fully_exited", at, lvl, "3차 익절, 전량 청산"); return p
    lk = p.get("lock_profit")
    if lk and not p.get("lock_done") and hi >= side * lk["trigger"]:      # applies from the next bar / tick, like the replay
        if side * lk["stop_to"] > side * p["stop"]: p["stop"] = lk["stop_to"]
        p["lock_done"] = True; p["log"].append(dict(at=str(at), frm=p["state"], to=p["state"], px=lk["trigger"], reason=f"이익 잠금: 손절을 {lk['stop_to']} 로"))
    if p["state"] == "trailing" and p.get("trailing_stop_rule"):
        a = p["trailing_stop_rule"]["atr"] * p["trailing_stop_rule"]["atr_mult"]
        new = bar["high"] - a if side > 0 else bar["low"] + a
        if side * new > side * p["stop"]: p["stop"] = round(new, 8)
    if tick:
        p["mark"] = bar["close"]; p["unrealized_r"] = round(side * (bar["close"] - e) / R * p["remaining"], 4); p["mark_at"] = str(at)
    if (pd.Timestamp(at) >= pd.Timestamp(p["time_stop"]["at"]) if tick else p["bars"] >= p["time_stop"]["bars"]) and p["state"] not in DONE:
        r = side * (bar["close"] - e) / R * p["remaining"]; p["realized_r"] = round(p["realized_r"] + r, 4); p["remaining"] = 0.0
        _go(p, "time_exit", at, bar["close"], f"{p['time_stop']['bars']}봉 보유 시간 종료"); return p
    if p["state"] in ("open", "losing") and not tick:  # partial_exit / breakeven / trailing keep their state; ticks only mark
        _go(p, "losing" if side * (bar["close"] - e) < 0 else "open", at, bar["close"], "평가손" if side * (bar["close"] - e) < 0 else "평가익")
    return p


def plan_for(sig: dict, capital: float, cfg: dict, now: pd.Timestamp, risk_pct: float | None = None, notional_pct: float | None = None) -> dict | None:
    """The only way judge makes a plan: every gate passed (decision plan). Anything else returns None (plan_result says why).
    A plan whose one take profit would exceed max_trade_gain_pct_of_margin of the margin is not made (owner priority 6)."""
    if sig.get("decision") != "plan" or not all((sig.get("gates") or {}).get(k) for k in GATES): return None
    p = make_plan(sig, capital, cfg, now, risk_pct, notional_pct)
    lim = (cfg.get("sizing") or {}).get("max_trade_gain_pct_of_margin")
    if p and lim is not None and p.get("gain_pct_of_margin") and p["gain_pct_of_margin"] > lim: return None
    return p


def review_pending(p: dict, sig_now: dict | None, at) -> dict:
    """A plan not yet entered follows its signal: gone -> invalidated, conflict -> conflict, rejected -> rejected."""
    if p["state"] != "pending": return p
    if sig_now is None: _go(p, "invalidated", at, None, "신호 사라짐 (전략 포지션 종료)")
    elif sig_now["decision"] == "conflict": _go(p, "conflict", at, None, "반대 신호 충돌 " + str(sig_now["conflict_score"]))
    elif sig_now["decision"] == "reject": _go(p, "rejected", at, None, " · ".join(sig_now["reject_reasons"]) or "탈락")
    return p


def summary(sig: list, plans: dict, made: list) -> dict:
    """What the 판단 tab shows about plans. Zero plans is a normal state, written as such."""
    from collections import Counter
    live = [x for x in sig if not x["expired"]]; active = [p for p in plans.values() if p["state"] not in DONE]
    return dict(stored=len(plans), active=len(active), made_now=len(made), states=dict(Counter(p["state"] for p in plans.values())),
                results=dict(Counter(x["plan_result"] for x in sig)), decisions=dict(Counter(x["decision"] for x in sig)),
                gate_fail_live=dict(Counter(k for x in live for k in GATES if not x["gates"][k])), signals_live=len(live),
                signals_expired=len(sig) - len(live),
                note="플랜 0건: 정상. 모든 조건을 통과한 신호가 없음" if not active else f"진행 중 플랜 {len(active)}건 (종이 추적)")


def step_tick(p: dict, at, px: float, emergency: str | None = None) -> dict:
    """Advance on one live price (paper): touches fill / stop / take profit at the moment they happen, not at the bar close."""
    return step_plan(p, dict(at=str(at), high=px, low=px, close=px, tick=True), emergency)


def review_open(p: dict, sig_now: dict | None, at, px: float | None) -> dict:
    """An entered plan whose validated rule exits with the strategy (sig) closes when the strategy's position is gone."""
    if p["state"] in DONE or p["state"] == "pending" or not p.get("exit_on_signal") or sig_now is not None or px is None: return p
    side = 1 if p["side"] == "long" else -1; R = abs(p["entry"] - p["initial_stop"])
    p["realized_r"] = round(p["realized_r"] + side * (px - p["entry"]) / R * p["remaining"], 4); p["remaining"] = 0.0
    _go(p, "fully_exited", at, px, "전략 청산 신호 (검증된 규칙: 신호 청산 포함)"); return p


def position_view(zoo: dict, entries: dict, coins: dict, exits: dict | None, scores: list, now: pd.Timestamp) -> list:
    """Every position the paper strategies hold now, with when to close it under that strategy's validated exit rule."""
    from learn.exits import rule_for
    S = {x["strategy_id"]: x for x in scores}; out = []
    for k, z in zoo.items():
        for c, p in (z.get("pos") or {}).items():
            if not p or c == "PAIR": continue
            side = 1 if p > 0 else -1; rg = coins.get(c) or {}; ft = rg.get("features") or {}; lv = rg.get("live") or {}
            px = lv.get("price") if rg.get("live") is not None else ft.get("close"); atr = ft.get("atr_pct")
            ent = entries.get((k, c)); e_px = ent[2] if ent and len(ent) > 2 and ent[1] == side else None
            e_at = ent[0] if ent and ent[1] == side else None
            rl, src = rule_for(exits, k, rg.get("vol_bucket"))
            x = (exits or {}).get(k) or {}; b = (x.get("by_vol") or {}).get(rg.get("vol_bucket") or "")
            ev = ((b if b and b.get("status") == "validated" else x if x.get("status") == "validated" else (x.get("fallback") or {})).get("oos") if rl
                  else ((x.get("original") or {}).get("oos"))) or {}
            from learn.exits import loss_ok
            lc = dict(ok=bool(ev.get("n")) and loss_ok(ev), avg_win_bp=ev.get("avg_win_bp"), avg_loss_bp=ev.get("avg_loss_bp"), n=ev.get("n"))
            row = dict(strategy=k, loss_check=lc, status=(S.get(k) or {}).get("status"), symbol=c, side="long" if side > 0 else "short", entry_at=e_at, entry_px=e_px,
                       price=px, price_source=lv.get("price_source") or "bar_close", rule=rl, rule_source=src)
            if e_px and px:
                row["pnl_bp"] = round(side * (px / e_px - 1) * 1e4, 1)
            if not e_px:
                row.update(action="unknown", why="진입가 모름 (추적 시작 전부터 보유): 원래 전략 신호로만 청산")
            elif not rl:
                row.update(action="hold_original", why="검증된 청산 규칙 없음: 원래 전략 신호로 청산")
            elif px is None or atr is None:
                row.update(action="unknown", why="실시간 가격 또는 ATR 없음")
            else:
                tp = None if rl["tp"] is None else e_px * (1 + side * rl["tp"] * atr); sl = e_px * (1 - side * rl["sl"] * atr)
                mins = (now - pd.Timestamp(e_at)).total_seconds() / 60 if e_at else None
                row.update(take_profit=None if tp is None else round(tp, 8), stop=round(sl, 8), time_limit_min=15 * rl["T"], held_min=None if mins is None else round(mins))
                if tp is not None and side * (px - tp) >= 0: row.update(action="take_profit", why=f"익절 구간 도달 ({rl['tp']}×ATR)")
                elif side * (px - sl) <= 0: row.update(action="stop", why=f"손절 구간 ({rl['sl']}×ATR)")
                elif mins is not None and mins >= 15 * rl["T"]: row.update(action="time_exit", why=f"보유 {round(mins)}분 ≥ {15 * rl['T']}분: 시간 청산")
                else: row.update(action="hold", why="규칙 안에서 보유")
            out.append(row)
    return out
