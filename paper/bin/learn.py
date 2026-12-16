#!/usr/bin/env python3
"""learn: the loop that keeps backtesting, snapshots the market at every live entry, learns where strategies lose, and scores
progress on the owner's goal ladder (win rate -> daily profit -> return rate). PAPER ONLY: reads public data and state files.

  learn.py fit       1-year backtest trade journal (+ market snapshot at each decision) -> patterns.json, filters.json (validated only)
  learn.py rolling   every basket strategy re-run on the last weeks of live HL data, Lighter costs -> rolling.csv (one row per
                     strategy x window per day: the backtests keep rolling)
  learn.py snap      market buckets now per coin (now.json, features.csv) + live journal of zoo entries/exits with their snapshot
  learn.py ladder    goal ladder per shadow wallet and engine book -> ladder.json
  learn.py entry     entry filters for win rate on top of each strategy's exit, validated out of sample -> entry_filters.json
  learn.py holdx     holdout re-check (Oct 2026 ->) of the adopted exit rules and entry filters -> holdout_x.json
  learn.py judge     (CLI fallback; the live job com.swan.paper.live runs it every minute on live prices) OBSERVATION: market regime per coin, 10 scores per strategy (config/scoring.json), merged signals with
                     entry zone / invalidation / expiry, paper-tracked position plans -> judge.json, plans.json
  learn.py board     opportunity board (strategy / carry / basis / smart money, each verified) + position overlay
  learn.py run       loop: snap + live journal every 5 min, ladder hourly, fit + rolling daily (00:20 UTC)
"""
import argparse, json, os, sys, time, traceback
import numpy as np, pandas as pd
SW = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
sys.path.insert(0, os.path.join(SW, "lib"))
from learn import features as FT, journal as J, patterns as P, ladder as LD   # noqa: E402

LIVE = False
ST = f"{SW}/state/learn"; os.makedirs(ST, exist_ok=True)
COINS = ["BTC", "ETH", "SOL", "XRP", "DOGE", "SUI"]
WINDOWS = (7, 14, 30)


def log(m): print(f"{time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())} {m}", flush=True)


def _j(p, d=None):
    try: return json.load(open(p))
    except Exception: return d   # noqa: BLE001


def jdump(o, p):
    t = p + ".tmp"; json.dump(o, open(t, "w"), indent=1, default=str); os.replace(t, p)


# ---------------- fit (1-year backtest journal) ----------------
def fit():
    from zoo import registry as R, evaluate as E
    from learn import freeze as FZ
    fz = FZ.state(SW)
    if fz["frozen"]:                       # observation freeze: monitor the adopted rules, fit nothing new
        holdx(); sealed()
        log(f"fit: skipped ({fz['why']}); holdx + sealed report only"); return
    j = J.build(R.load()); j.to_pickle(f"{ST}/journal_bt.pkl")
    res = P.fit(j, E.BL.SPLIT)
    jdump(dict(at=str(pd.Timestamp.now("UTC")), split=str(E.BL.SPLIT), trades=len(j), rule=P.__doc__, strategies=res), f"{ST}/patterns.json")
    exits(j)
    entry_filters(j)
    holdx()
    tilts()
    account()
    jdump(dict(at=str(pd.Timestamp.now("UTC")), filters={s: dict(rules=r["rules"], oos_before=r["base_oos"], oos_after=r["filt_oos"])
                                                         for s, r in res.items() if r["validated"]}), f"{ST}/filters.json")
    cascade_report(j, E.BL.SPLIT)
    log(f"fit: {len(j)} trades, validated filters: {[s for s, r in res.items() if r['validated']]}")


def exits(j=None):
    """Exit rules per strategy and volatility bucket, chosen for win rate with profit guards, validated out of sample."""
    from zoo import evaluate as E
    from learn import exits as X
    j = pd.read_pickle(f"{ST}/journal_bt.pkl") if j is None else j
    res = X.fit(j, E.BL.load, lambda c: E.BL.SLIPPAGE[c] * E.slip_mult("lighter", c), E.BL.SPLIT, (_j(f"{SW}/config/scoring.json", {}) or {}).get("plan"))
    jdump(dict(at=str(pd.Timestamp.now("UTC")), split=str(E.BL.SPLIT), rule=X.__doc__, grid=dict(tp=X.TP, sl=X.SL, T=X.TB, sig=X.SIG),
               strategies=res), f"{ST}/exits.json")
    log(f"exits: validated {[k for k, v in res.items() if v['status'] == 'validated']}, by volatility "
        f"{[(k, b) for k, v in res.items() for b, x in v['by_vol'].items() if x['status'] == 'validated']}")


def entry_filters(j=None, ex=None):
    """Entry filters for win rate on top of the exit each strategy uses (lib/learn/entry.py), validated out of sample."""
    from zoo import evaluate as E
    from learn import entry as N
    j = pd.read_pickle(f"{ST}/journal_bt.pkl") if j is None else j
    ex = ((_j(f"{ST}/exits.json", {}) or {}).get("strategies") or {}) if ex is None else ex
    res = N.fit(j, E.BL.load, lambda c: E.BL.SLIPPAGE[c] * E.slip_mult("lighter", c), E.BL.SPLIT, ex, E.BL.CLEAN)
    jdump(dict(at=str(pd.Timestamp.now("UTC")), split=str(E.BL.SPLIT), rule=N.__doc__, strategies=res), f"{ST}/entry_filters.json")
    log(f"entry filters: validated {[(k, [r['label'] for r in v['rules']]) for k, v in res.items() if v['status'] == 'validated']}")


def _entry_fresh():
    """Refit the entry filters when exits.json or the journal changed after them (the live job hot-reloads this code, so the
    filters follow a new exit refit the same day without restarting com.swan.paper.learn)."""
    p = f"{ST}/entry_filters.json"
    src = [f"{ST}/exits.json", f"{ST}/journal_bt.pkl"]
    if not os.path.exists(p) or any(os.path.exists(q) and os.path.getmtime(q) > os.path.getmtime(p) for q in src):
        _bg("entry", entry_filters)


def holdx():
    """Holdout re-check (Oct 2026 ->, never fitted on) of the adopted exit rules and entry filters (lib/learn/holdx.py)."""
    from zoo import evaluate as E, registry as R, holdout as HO
    from learn import holdx as HX
    ex = (_j(f"{ST}/exits.json", {}) or {}).get("strategies") or {}; ef = (_j(f"{ST}/entry_filters.json", {}) or {}).get("strategies") or {}
    reg = R.load(); keys = HX.scope(ex, ef)
    res = {}
    if keys:
        fr = HO.frames(sorted({reg[k]["tf"] for k in keys if k in reg} | {"15m"}))
        j = HX.trades(reg, keys, fr, HO.START)
        res = HX.check(j, fr["15m"], lambda c: E.BL.SLIPPAGE[c] * E.slip_mult("lighter", c), ex, ef) if len(j) else {}
    jdump(dict(at=str(pd.Timestamp.now("UTC")), start=str(HO.START), rule=HX.__doc__, strategies=res), f"{ST}/holdout_x.json")
    log(f"holdout re-check: {[(k, v['status'], v['n']) for k, v in res.items()]}")


def _bg(name, fn):
    """Run a refit in a background thread, one at a time per name (marker file, 30 min): the minute judge never waits for it."""
    import threading
    mark = f"{ST}/.{name}_running"
    if os.path.exists(mark) and time.time() - os.path.getmtime(mark) < 1800: return
    open(mark, "w").write(str(time.time()))
    def go():
        try: fn()
        except Exception: log(f"{name} failed\n" + traceback.format_exc()[-600:])
        finally:
            try: os.remove(mark)
            except OSError: pass
    threading.Thread(target=go, daemon=True, name=name).start()


def _holdx_fresh():
    """Run the holdout re-check in a background thread when it is missing, older than 20 h, or older than the exit rules /
    entry filters it checks (one at a time; the judge never waits for it)."""
    import threading
    p, mark = f"{ST}/holdout_x.json", f"{ST}/.holdx_running"
    if os.path.exists(mark) and time.time() - os.path.getmtime(mark) < 1800: return
    src = [f"{ST}/exits.json", f"{ST}/entry_filters.json"]
    if os.path.exists(p) and time.time() - os.path.getmtime(p) < 72000 and not any(os.path.exists(q) and os.path.getmtime(q) > os.path.getmtime(p) for q in src): return
    open(mark, "w").write(str(time.time()))
    def go():
        try: holdx()
        except Exception: log("holdout re-check failed\n" + traceback.format_exc()[-600:])
        finally:
            try: os.remove(mark)
            except OSError: pass
    threading.Thread(target=go, daemon=True, name="holdx").start()


def tilts():
    """Conditional sizing (lib/learn/tilt.py) for strategies with an extra-coin journal -> state/learn/tilts.json."""
    from zoo import evaluate as E
    from learn import entry as N, tilt as TL
    ex = (_j(f"{ST}/exits.json", {}) or {}).get("strategies") or {}
    j = pd.read_pickle(f"{ST}/journal_bt.pkl"); out = {}
    prev = (_j(f"{ST}/tilts.json", {}) or {}).get("strategies") or {}
    for k in sorted(j.strategy.unique()):
        o = N.other_coins(k, ex)
        if o is None: continue
        ret, rows, _ = N.returns(j[j.strategy == k], E.BL.load, lambda c: E.BL.SLIPPAGE[c] * E.slip_mult("lighter", c), ex, k)
        is_m = np.asarray(pd.DatetimeIndex(rows.entry) < E.BL.SPLIT)
        out[k] = TL.fit_one({"is": (ret[is_m], rows[is_m]), "oos": (ret[~is_m], rows[~is_m]), "other": o})
        if (prev.get(k) or {}).get("applied"): out[k]["applied"] = prev[k]["applied"]      # the forward ladder keeps its place
    jdump(dict(at=str(pd.Timestamp.now("UTC")), rule=TL.__doc__, strategies=out), f"{ST}/tilts.json")
    log(f"tilts: {[(k, v['status'], (v.get('tilt') or {}).get('label')) for k, v in out.items()]}")


def account():
    """Whole-account replay (lib/learn/account.py) -> state/learn/account.json; an adopted size policy is written into
    config/scoring.json sizing (backup next to it, one line in state/learn/account_history.jsonl). The live judge reads the
    config every minute: no restart."""
    from zoo import evaluate as E
    from learn import account as A, plan as PL
    cfp = f"{SW}/config/scoring.json"; cfg = _j(cfp, {}) or {}
    j = pd.read_pickle(f"{ST}/journal_bt.pkl")
    ex = (_j(f"{ST}/exits.json", {}) or {}).get("strategies") or {}; ef = (_j(f"{ST}/entry_filters.json", {}) or {}).get("strategies") or {}
    tl = (_j(f"{ST}/tilts.json", {}) or {}).get("strategies") or {}; scores = (_j(f"{ST}/judge.json", {}) or {}).get("scores") or []
    from learn import xcoins as XC
    BASE = set(E.BL.COINS)
    cs = lambda c: E.BL.SLIPPAGE[c] * E.slip_mult("lighter", c) if c in BASE else XC.cost_side(c)
    ld = lambda c, tf: E.BL.load(c, tf) if c in BASE else XC.load(c, tf)
    n_sc = len(scores) or 19
    jx = pd.read_pickle(XC.journal_path(XC.STRAT)).assign(strategy=XC.OBS_ID) if os.path.exists(XC.journal_path(XC.STRAT)) else j.iloc[:0]
    T = A.trades(pd.concat([j, jx], ignore_index=True), ld, cs, ex, sorted(j.strategy.unique()) + ([XC.OBS_ID] if len(jx) else []), cfg["plan"])
    S = {x["strategy_id"]: x for x in scores}; U = A.universes(scores, T[T.strategy != XC.OBS_ID], E.BL.SPLIT)
    gate = {k: PL.loss_evidence([k], S, ex, PL.pick_exit([k], S, ex, None)) for k in U["live"]}
    U["plannable"] = [k for k in U["live"] if gate[k]["ok"]]
    cands = U["plannable"] + ([XC.OBS_ID] if XC.STRAT in U["plannable"] and len(jx) else [])   # the fade on the 15 extra coins, same rules
    Th = _account_holdout(cands, ex, cfg, cs)
    mem = A.membership(T, cfg, E.BL.SPLIT, cands, tl, ef, n_sc, hold=Th); U["kept"] = mem["kept"]; U["candidates"] = cands
    fade_c = [k for k in cands if k.split("@")[0] == XC.STRAT]                     # event cap study: the fade on 6 and on 6 + 15 coins
    try: evs = A.event_cap_study(T, cfg, E.BL.SPLIT, fade_c, tl, ef, n_sc, hold=Th) if len(fade_c) > 1 else None
    except Exception: evs = dict(status="error", why=traceback.format_exc()[-300:])   # noqa: BLE001
    pol = A.policy_of(cfg); runs = {}
    for name, keys in (("kept", U["kept"]), ("plannable", U["plannable"]), ("live", U["live"]), ("is_pick", U["is_pick"])):
        X_ = T[T.strategy.isin(keys)]
        if not len(X_): runs[name] = dict(strategies=keys, empty=True); continue
        full = A.simulate(X_, cfg, pol, tl, ef, A.START_CAPITAL, n_sc, curve=True)
        H_ = Th[Th.strategy.isin(keys)] if Th is not None and set(keys) <= set(cands) else None
        runs[name] = dict(strategies=keys, full={k: v for k, v in full.items() if k not in ("by_strategy",)} | dict(by_strategy=full["by_strategy"]),
                          is_=A._slim(A.simulate(X_[X_.entry < E.BL.SPLIT], cfg, pol, tl, ef, A.START_CAPITAL, n_sc)),
                          oos=A._slim(A.simulate(X_[X_.entry >= E.BL.SPLIT], cfg, pol, tl, ef, A.START_CAPITAL, n_sc)),
                          hold=A._slim(A.simulate(H_, cfg, pol, tl, ef, A.START_CAPITAL, n_sc)) if H_ is not None and len(H_) else None)
    X_ = T[T.strategy.isin(U["kept"])]
    srch = A.search(X_, cfg, E.BL.SPLIT, tl, ef, n_sc, hold=Th[Th.strategy.isin(U["kept"])] if Th is not None else None) if len(X_) else dict(status="keep", why="계획 가능한 전략 없음")
    applied = None
    from learn import freeze as FZ
    fz = FZ.state(SW, cfg)
    if srch["status"] == "adopt" and fz["frozen"]:   # observation freeze: record the proposal, keep config as is
        srch = dict(srch, status="proposal", why=f"{srch.get('why')} · {fz['why']}, 적용 안 함")
        with open(f"{ST}/account_history.jsonl", "a") as fh:
            fh.write(json.dumps(dict(at=str(pd.Timestamp.now("UTC")), proposal=srch.get("chosen"), frm=srch.get("current"), why=srch["why"]), default=str, ensure_ascii=False) + "\n")
    if srch["status"] == "adopt":
        import shutil
        stamp = time.strftime("%Y%m%d%H%M", time.gmtime()); shutil.copy(cfp, f"{cfp}.bak-account-{stamp}")
        new = A.apply_policy(cfg, srch["chosen"])
        t = cfp + ".tmp"; json.dump(new, open(t, "w"), indent=1, ensure_ascii=False); os.replace(t, cfp)
        applied = dict(at=str(pd.Timestamp.now("UTC")), frm=srch["current"], to=srch["chosen"], why=srch["why"], backup=f"{cfp}.bak-account-{stamp}",
                       oos=dict(before=srch["base"]["oos"]["ret_pct"], after=srch["chosen_oos"]["ret_pct"]))
        with open(f"{ST}/account_history.jsonl", "a") as fh: fh.write(json.dumps(applied, default=str, ensure_ascii=False) + "\n")
    jdump(dict(at=str(pd.Timestamp.now("UTC")), split=str(E.BL.SPLIT), rule=A.__doc__, capital=A.START_CAPITAL, policy=pol, universes=U,
               gate={k: {kk: v for kk, v in g.items()} for k, g in gate.items()}, membership=mem, runs=runs, search=srch, applied=applied,
               exit_compare=A.exit_compare(T, E.BL.SPLIT), mode_label=A.MODE_LABEL, event_cap=evs), f"{ST}/account.json")
    if evs and evs.get("status") in ("worth_proposing", "not_better"):
        try:
            from learn import forward as FW
            FW.lab_module("chronicle").append(SW, "study", "fade_event_cap", dict(status=evs["status"], best_x=evs.get("best_x"), why=evs.get("why"),
                                                                                  rows=[{k: r.get(k) for k in ("max_x", "all_kept", "kept", "year")} for r in evs["rows"]]))
        except Exception: pass   # noqa: BLE001
    log(f"account: plannable {U['plannable']}, kept {U['kept']}, search {srch['status']} ({srch.get('why')}), applied {bool(applied)}")


def _committee_positions(plans, ZP, CMV, scores):
    """Bot opinions on what is held now: active paper plans, open shadow programs and the open zoo positions of the
    selected / candidate strategies. Reference only."""
    from learn import committee as CM, orderprog as OP, plan as PL
    out = []
    for p in (plans or {}).values():
        if p.get("state") in PL.DONE: continue
        sd = 1 if p["side"] == "long" else -1
        out.append(dict(kind="종이 플랜", who=p.get("position_plan_id"), symbol=p["symbol"], side=sd, **CM.opinions(ZP, p["symbol"], sd, CMV)))
    for p in ((_j(OP.STORE, {}) or {}).get("programs") or {}).values():
        if p.get("state") in ("open", "sent"):
            out.append(dict(kind="그림자 주문", who=p["id"], symbol=p["symbol"], side=p["side"], **CM.opinions(ZP, p["symbol"], p["side"], CMV, {p.get("strategy")})))
    st_ = {x["strategy_id"]: x.get("status") for x in scores or []}
    for k in sorted(ZP, key=lambda k: (st_.get(k) not in ("selected", "candidate"), k)):     # every bot's open paper position
        for c, v in (ZP.get(k) or {}).items():
            if v and c != "PAIR":
                sd = 1 if v > 0 else -1
                out.append(dict(kind="후보 전략 보유" if st_.get(k) in ("selected", "candidate") else "전략 봇 보유", who=k, status=st_.get(k), symbol=c, side=sd,
                                **CM.opinions(ZP, c, sd, CMV, {k})))
    for x in out: x["members"] = x["members"][:12]
    return out


def _account_holdout(keys, ex, cfg, cs):
    """Holdout trades (2026-10-01 ->, never fitted on) of the account candidates on HL 15m paths, the same exits as the
    replay. Frames cached in state/learn/holdout_frames.pkl for 12 h (fetching the 6 base + 15 extra coins takes ~2 min)."""
    import pickle
    from zoo import registry as R, holdout as HO
    from learn import account as A, holdx as HX, xcoins as XC
    if not keys: return None
    reg = R.load(); base = [k for k in keys if "@" not in k]
    cx = [c for c in XC.COINS if (XC.cost_side(c) or 1.0) * 2e4 <= XC.MAX_RT_COST_BP]
    p = f"{ST}/holdout_frames.pkl"; H = None
    try:
        H = pickle.load(open(p, "rb")) if os.path.exists(p) and time.time() - os.path.getmtime(p) < 12 * 3600 else None
    except Exception: H = None   # noqa: BLE001
    tfs = sorted({reg[k]["tf"] for k in base if k in reg} | {"15m"})
    if H is None or not set(tfs) <= set(H["base"]) or (XC.OBS_ID in keys and not H.get("x")):
        H = dict(base=HO.frames(tfs), x=HO.frames(["15m"], cx) if XC.OBS_ID in keys else {}, at=str(pd.Timestamp.now("UTC")))
        pickle.dump(H, open(p + ".tmp", "wb")); os.replace(p + ".tmp", p)
    parts = [HX.trades(reg, base, H["base"], HO.START)]
    if XC.OBS_ID in keys and H.get("x"): parts.append(HX.trades(reg, [XC.STRAT], H["x"], HO.START).assign(strategy=XC.OBS_ID))
    jh = pd.concat([x for x in parts if len(x)], ignore_index=True) if any(len(x) for x in parts) else None
    if jh is None: return None
    fr15 = {**H["base"]["15m"], **((H.get("x") or {}).get("15m") or {})}
    return A.trades(jh, lambda c, tf: fr15[c], cs, ex, keys, cfg["plan"])


def sealed():
    """Clean holdout report (2026-11-01 ->, zoo.holdout.SEALED): the kept account strategies under the current config, on
    data no fit, search, membership or lab check ever reads. Writes state/learn/sealed.json; nothing selects on it."""
    from zoo import evaluate as E, registry as R, holdout as HO
    from learn import account as A, holdx as HX
    cfg = _j(f"{SW}/config/scoring.json", {}) or {}; acc = _j(f"{ST}/account.json", {}) or {}
    keys = [k for k in ((acc.get("universes") or {}).get("kept") or []) if "@" not in k]
    ex = (_j(f"{ST}/exits.json", {}) or {}).get("strategies") or {}; tl = (_j(f"{ST}/tilts.json", {}) or {}).get("strategies") or {}
    ef = (_j(f"{ST}/entry_filters.json", {}) or {}).get("strategies") or {}
    out = dict(at=str(pd.Timestamp.now("UTC")), start=str(HO.SEALED), strategies=keys, policy=A.policy_of(cfg), rule=sealed.__doc__)
    now = pd.Timestamp.now("UTC"); reg = R.load()
    if now <= HO.SEALED + pd.Timedelta(days=1) or not keys:
        out.update(status="waiting", why="봉인 구간 시작 전" if now <= HO.SEALED else ("데이터 1일 미만" if keys else "편입 전략 없음"))
    else:
        fr = HO.sealed_frames(sorted({reg[k]["tf"] for k in keys if k in reg} | {"15m"}))
        jh = HX.trades(reg, keys, fr, HO.SEALED)
        cs = lambda c: E.BL.SLIPPAGE[c] * E.slip_mult("lighter", c)
        T = A.trades(jh, lambda c, tf: fr["15m"][c], cs, ex, keys, cfg["plan"]) if len(jh) else None
        T = T[T.entry >= HO.SEALED] if T is not None and len(T) else T
        if T is None or not len(T): out.update(status="no_trades", why="봉인 구간에서 계좌 거래 없음")
        else:
            n_sc = len((_j(f"{ST}/judge.json", {}) or {}).get("scores") or []) or 19
            out.update(status="ok", result=A._slim(A.simulate(T, cfg, A.policy_of(cfg), tl, ef, A.START_CAPITAL, n_sc)))
    jdump(out, f"{ST}/sealed.json"); log(f"sealed: {out['status']} {out.get('result', {}).get('n', '')}")


def _account_fresh():
    """Re-run the account replay in the background when its inputs changed after it (the judge never waits)."""
    p = f"{ST}/account.json"
    src = [f"{ST}/exits.json", f"{ST}/entry_filters.json", f"{ST}/tilts.json", f"{ST}/journal_bt.pkl", f"{SW}/config/scoring.json"]
    if not os.path.exists(p) or any(os.path.exists(q) and os.path.getmtime(q) > os.path.getmtime(p) + 1 for q in src):
        _bg("account", account)


def _tilts_fresh():
    """Refit when inputs changed; every judge, move the applied weights on the forward ladder (decision ledger)."""
    from learn import tilt as TL
    import glob
    p = f"{ST}/tilts.json"; src = [f"{ST}/exits.json", f"{ST}/journal_bt.pkl"] + glob.glob(f"{SW}/state/xcoins/journal_*.pkl")
    if not os.path.exists(p) or any(os.path.exists(q) and os.path.getmtime(q) > os.path.getmtime(p) for q in src):
        _bg("tilts", tilts)
    d = _j(p, {}) or {}; led = (_j(f"{ST}/ledger.json", {}) or {}).get("rows") or {}; changed = False
    for k, v in (d.get("strategies") or {}).items():
        if v.get("status") != "adopted": continue
        ap = TL.ladder(v, v.get("applied"), led, k)
        if {x: y["weight"] for x, y in ap.items()} != {x: y.get("weight") for x, y in (v.get("applied") or {}).items()}:
            log(f"tilt ladder {k}: " + ", ".join(f"{y['label']} x{y['weight']} ({y['why']})" for y in ap.values()))
        if ap != v.get("applied"): v["applied"] = ap; changed = True
    if changed: jdump(d, p)


def _x_orders(sigs: list, at: pd.Timestamp) -> int:
    """Fresh extra-coin entries straight from the observation thread into the shadow order program (2026-10-30: through the
    next judge they reached it ~88 s after the close, lab.latency ~-8bp a minute). The same ledger row the judge adds later
    (same signal id; the order program keeps one program per id). Returns signals queued."""
    from learn import xcoins as XC, ledger as LG, orderprog as OP
    from learn.exits import rule_for
    xr = rule_for((_j(f"{ST}/exits.json", {}) or {}).get("strategies") or {}, XC.STRAT, None)[0]; n = 0
    for x in sigs:
        t_sig = pd.Timestamp(x["bar"]) + pd.Timedelta("15min")
        if at - t_sig > pd.Timedelta("5min"): continue
        s = XC.as_ledger_sig(x, None, xr); tmp = {}
        if LG.add(tmp, s, t_sig, x.get("buckets")): OP.queue_signal(s["signal_id"], dict(tmp[s["signal_id"]])); n += 1
    return n


def _xcoins_fresh(orders: bool = False):
    """Extra-coin fade observation (lib/learn/xcoins.py, verdict state/xcoins/verdict.json): every 15 min in a background
    thread -> state/xcoins/live_signals.json. Only while the verdict is observe_only or adopted; never makes a plan.
    Runs once per closed 15m bar, at the first judge after the close (2026-10-30: was every ~14 min at any phase, median 9.8 min
    after the signal close, lib/lab/latency.py)."""
    import threading
    v = _j(f"{SW}/state/xcoins/verdict.json", {}) or {}
    vx = (_j(f"{SW}/config/scoring.json", {}) or {}).get("verdict_x") or {}           # the pre-registered forward verdict on these coins
    if v.get("status") not in ("observe_only", "adopted") and not vx.get("strategy"): return   # 2026-10-22: verdict_x keeps the observation
    if vx.get("coins"): v = dict(v, coins=vx["coins"])                                 # alive whatever the backtest status: rows never make a plan
    p, mark = f"{SW}/state/xcoins/live_signals.json", f"{SW}/state/xcoins/.running"
    if os.path.exists(mark) and time.time() - os.path.getmtime(mark) < 900: return
    last = (_j(p, {}) or {}).get("at")
    if last and pd.Timestamp(last) >= pd.Timestamp.now("UTC").floor("15min"): return   # this bar's close already read
    os.makedirs(os.path.dirname(mark), exist_ok=True)              # 2026-12-15: state/xcoins was removed on 12-08 and the judge crashed here
    open(mark, "w").write(str(time.time()))
    def go():
        from learn import xcoins as XC
        try:
            r = XC.live_signals_proc(v.get("coins") or [])   # own interpreter: in this thread ~33 s, alone ~1 s
            old = (_j(p, {}) or {}).get("seen", [])
            r["seen"] = (old + [dict(x, at=r["at"]) for x in r["signals"]])[-500:]
            r["crash_seen"] = ((_j(p, {}) or {}).get("crash_seen", []) + [dict(x, at=r["at"]) for x in r.get("crash") or []])[-500:]
            jdump(r, p)
            if orders and r["signals"]: _x_orders(r["signals"], pd.Timestamp(r["at"]))
        except Exception: log("xcoins observation failed\n" + traceback.format_exc()[-500:])
        finally:
            try: os.remove(mark)
            except OSError: pass
    threading.Thread(target=go, daemon=True, name="xcoins").start()


def _dossier(scores, EX, EF, HXR, decay, at):
    """Strategy dossier (lib/learn/dossier.py): rebuilt when its inputs changed or every hour; history rows on every change."""
    from learn import dossier as DS
    from zoo import evaluate as E
    p = f"{ST}/dossier.json"; src = [f"{ST}/{x}" for x in ("exits.json", "entry_filters.json", "holdout_x.json", "journal_bt.pkl", "tilts.json")] + [f"{SW}/state/lab/state.json"]
    old = _j(p, {}) or {}
    st_now = {x["strategy_id"]: x["status"] for x in scores}
    st_old = {k: v.get("status") for k, v in (old.get("strategies") or {}).items() if v.get("kind") == "zoo"}
    fresh = os.path.exists(p) and time.time() - os.path.getmtime(p) < 3600 and not any(os.path.exists(q) and os.path.getmtime(q) > os.path.getmtime(p) for q in src)
    if fresh and st_now == st_old and all(((decay or {}).get(k) or {}).get("status") == (v.get("decay")) for k, v in (old.get("strategies") or {}).items() if v.get("kind") == "zoo" and k in (decay or {})):
        return old
    j = pd.read_pickle(f"{ST}/journal_bt.pkl") if os.path.exists(f"{ST}/journal_bt.pkl") else None
    d = DS.build(scores, j, E.BL.SPLIT, EX, EF, HXR, decay, _j(f"{SW}/state/lab/state.json", {}) or {}, (_j(f"{ST}/tilts.json", {}) or {}).get("strategies") or {})
    n = DS.record(d, p, f"{ST}/dossier_history.jsonl", at)
    if n: log(f"dossier: {n} change(s) recorded")
    return _j(p, {}) or {}


def cascade_report(j, split, key="liquidation_cascade_fade"):
    """Liquidation-cascade fade by cascade state (IS / OOS): count, win rate, mean PnL after costs, and the gross move in
    the trade direction 1, 4 and 16 bars (15 min, 1 h, 4 h) after the signal bar. Plus the latest OOS events."""
    d = j[j.strategy == key]
    def agg(x):
        return {st: dict(n=int(len(g)), win=round(float(g.win.mean()), 4), mean_bp=round(float(g.pnl.mean()) * 1e4, 2),
                         fwd1=round(float(g.fwd1.mean()) * 1e4, 2), fwd4=round(float(g.fwd4.mean()) * 1e4, 2), fwd16=round(float(g.fwd16.mean()) * 1e4, 2))
                for st, g in x.groupby("f_cascade")}
    ev = d[d.entry >= split].sort_values("entry").tail(40)
    jdump(dict(at=str(pd.Timestamp.now("UTC")), strategy=key, rule=FT.__doc__, is_=agg(d[d.entry < split]), oos=agg(d[d.entry >= split]),
               events=[dict(event_id=r.event_id, coin=r.coin, side=int(r.side), state=r.f_cascade, decided=str(r.decided), oi_change=r.oi_change,
                            forced_flow_usd=r.forced_flow_usd, fwd1=r.fwd1, fwd4=r.fwd4, fwd16=r.fwd16, pnl=r.pnl, win=int(r.win)) for r in ev.itertuples()]),
          f"{ST}/cascade.json")


# ---------------- live data ----------------
def hl_frame(coin, tf, days, fund, oi):
    from learn import candles as KC                             # cached, topped up (2026-11-01: the full 40 days fed HL 429s)
    from zoo import live as L
    df = L.frame(KC.get(coin, tf, days), tf, fund, oi)
    df["ret"] = df.close.pct_change().fillna(0.0)
    return df


def live_inputs():
    from micro_scalp import data as D
    now_ms = int(time.time() * 1000)
    fund, oi = {}, {}
    for c in COINS:
        fund[c] = D.hl_funding(c, now_ms - 45 * 86_400_000); time.sleep(0.3)
        try: oi[c] = D.binance_oi(c, now_ms - 29 * 86_400_000, now_ms)
        except Exception as e: log(f"oi {c}: {e}"); oi[c] = None   # noqa: BLE001
    return fund, oi


# ---------------- rolling backtests ----------------
DAYS = {"5m": 17, "15m": 45, "1h": 45, "4h": 45}


def rolling():
    from zoo import registry as R, evaluate as E
    reg = R.load(); fund, oi = live_inputs(); frames = {}
    for tf in sorted({s["tf"] for s in reg.values()}):
        for c in COINS:
            try: frames[(tf, c)] = hl_frame(c, tf, DAYS[tf], fund[c], oi[c])
            except Exception as e: log(f"candles {tf} {c}: {e}")   # noqa: BLE001
            time.sleep(0.3)
    now = pd.Timestamp.now("UTC"); day = str(now.date()); rows = []
    for key, s in reg.items():
        if s["kind"] != "basket": continue
        tr = []
        for c in COINS:
            df = frames.get((s["tf"], c))
            if df is None or len(df) < 50: continue
            try:
                pos = s["fn"](df, c, **s["params"]); extra = 0.0; price = not isinstance(pos, tuple)
                if isinstance(pos, tuple): pos, (_, extra) = pos; df = df.assign(ret=0.0)
                _, comp = E.BL.run(df, pos, c, slip_mult=E.slip_mult("lighter", c), fee=0.0, extra_cost=extra)
                tr += [dict(t, coin=c) for t in J.trades_of(comp, df.index, **J.price_args(df, price))]
            except Exception as e: log(f"rolling {key} {c}: {type(e).__name__}: {e}")   # noqa: BLE001
        for w in WINDOWS:
            x = [t for t in tr if t["exit"] >= now - pd.Timedelta(days=w)]
            n = len(x); wins = sum(t["pnl"] > 0 for t in x)
            avail = min(DAYS[s["tf"]], w)
            rows.append(dict(day=day, strategy=key, tf=s["tf"], window=w, data_days=avail, n=n, win=round(wins / n, 4) if n else None,
                             mean_bp=round(float(np.mean([t["pnl"] for t in x])) * 1e4, 3) if n else None,
                             total=round(float(sum(t["pnl"] for t in x)), 5)))
    p = f"{ST}/rolling.csv"; new = not os.path.exists(p)
    pd.DataFrame(rows).to_csv(p, mode="a", header=new, index=False)
    jdump(dict(at=str(now), rows=rows), f"{ST}/rolling.json")
    log(f"rolling: {len(rows)} rows for {day}")


# ---------------- snapshots and live journal ----------------
def snap(st):
    hour = time.strftime("%Y-%m-%dT%H", time.gmtime())
    if st.get("feat_hour") != hour:
        fund, oi = {}, {}
        from micro_scalp import data as D
        now_ms = int(time.time() * 1000); out = {}
        for c in COINS:
            try:
                f = _incr(st, "_sfund", c, lambda t: D.hl_funding(c, t), 40 * 86_400_000, now_ms); o = D.binance_oi_recent(c, 40)
                df = hl_frame(c, "15m", 40, f, o); out[c] = FT.now_buckets(df)
            except Exception as e: log(f"features {c}: {type(e).__name__}: {e}")   # noqa: BLE001
            time.sleep(0.4)
        if out:
            jdump(dict(at=str(pd.Timestamp.now("UTC")), coins=out), f"{ST}/now.json"); st["feat_hour"] = hour
            p = f"{ST}/features.csv"; _csv_header(p, ["hour", "coin", *FT.FEATURES])
            with open(p, "a") as fh:
                for c, b in out.items(): fh.write(f"{hour},{c}," + ",".join(str(b.get(k, 'na')) for k in FT.FEATURES) + "\n")
    live_journal(st)


def _csv_header(p, cols):
    """Create p with this header, or rewrite it when the columns changed: rows written before get "na" in the new columns
    (2026-10-21 cascade was appended to features.csv rows under the old 9-column header; pandas could not read the file)."""
    if not os.path.exists(p):
        with open(p, "w") as fh: fh.write(",".join(cols) + "\n")
        return
    with open(p) as fh: lines = fh.read().splitlines()
    if lines and lines[0].split(",") == list(cols): return
    old = lines[0].split(",") if lines else []
    if old != list(cols[:len(old)]): raise ValueError(f"{p}: columns {old} are not a prefix of {list(cols)}")
    rows = [r + ",na" * (len(cols) - len(r.split(","))) for r in lines[1:]]
    tmp = p + ".tmp"
    with open(tmp, "w") as fh: fh.write("\n".join([",".join(cols), *rows]) + "\n")
    os.replace(tmp, p)


def hl_mids():
    from micro_scalp import data as D
    return {k: float(v) for k, v in D._post({"type": "allMids"}).items() if k in COINS}


def live_journal(st):
    """Zoo live positions: an entry (0 -> side or a flip) is written with the market buckets of that moment, its exit with the
    result after Lighter costs (measured slippage + latency allowance each side, the backtest cost model)."""
    from zoo import evaluate as E
    zoo = (_j(f"{SW}/state/zoo/state.json", {}) or {}).get("strategies", {})
    now = (_j(f"{ST}/now.json", {}) or {}).get("coins", {})
    seen = st.setdefault("zoo_pos", {}); open_ = st.setdefault("open", {}); rows = []; mids = None
    for k, s in zoo.items():
        for c, p in (s.get("pos") or {}).items():
            if c not in COINS: continue
            key = f"{k}|{c}"; p = float(p or 0.0)
            if key not in seen: seen[key] = p; continue      # first sight: a position already in progress is not an entry
            prev = seen[key]
            if np.sign(p) == np.sign(prev): seen[key] = p; continue
            mids = mids or hl_mids(); px = mids.get(c)
            cost = 2 * (E.LIGHTER_SLIP_BPS[c] + E.LATENCY_BPS) / 1e4
            if prev and key in open_:
                o = open_.pop(key); r = o["side"] * (px / o["px"] - 1) - cost if px else None
                rows.append(dict(ev="exit", strategy=k, coin=c, side=o["side"], entry=o["at"], exit=str(pd.Timestamp.now("UTC")), px_in=o["px"],
                                 px_out=px, pnl=r, win=None if r is None else int(r > 0), **{f"f_{x}": o["snap"].get(x, "na") for x in FT.FEATURES}))
            if p and px:
                snap = dict(now.get(c, {}), cascade="na")    # hourly snapshot is too coarse for a 15m cascade state: micro_scalp/quant record it at the bar
                open_[key] = dict(side=int(np.sign(p)), px=px, at=str(pd.Timestamp.now("UTC")), snap=snap)
                rows.append(dict(ev="entry", strategy=k, coin=c, side=int(np.sign(p)), at=open_[key]["at"], px=px, **{f"f_{x}": snap.get(x, "na") for x in FT.FEATURES}))
            seen[key] = p
    if rows:
        with open(f"{ST}/live_journal.jsonl", "a") as fh:
            for r in rows: fh.write(json.dumps(r, default=str) + "\n")
        log(f"live journal: {len(rows)} events")


# ---------------- ladder ----------------
def ladder():
    from exec import ledger as L
    acc = _j(f"{SW}/config/accounts.json", {}) or {}; wl = {w["id"]: w for w in (_j(f"{SW}/config/wallets.json", {}) or {}).get("wallets", [])}
    fills = L.read(f"{SW}/state/exec/fills.jsonl"); rt = L.round_trips(fills, mode="shadow")
    out = {}
    eq = pd.read_csv(f"{SW}/state/exec/shadow_equity.csv") if os.path.exists(f"{SW}/state/exec/shadow_equity.csv") else pd.DataFrame()
    for wid, a in (acc.get("wallets") or {}).items():
        if a.get("mode") != "shadow": continue
        tr = [t for t in rt if t["wallet"] == wid][-30:]
        daily = []
        if len(eq):
            e = eq[eq.wallet == wid].copy()
            if len(e):
                e["day"] = pd.to_datetime(e.time).dt.date; last = e.groupby("day").net.last()
                daily = [(str(d), float(v)) for d, v in last.diff().fillna(last.iloc[0]).items()]
        out[f"wallet:{wid}"] = dict(kind="그림자 지갑", **LD.evaluate(tr, daily, a.get("capital_usd", 1000), (wl.get(wid) or {}).get("max_dd_pct")))
    for eng in ("micro_scalp", "quant"):
        p = f"{SW}/state/{eng}/trades.jsonl"; trades = {}
        if os.path.exists(p):
            for line in open(p):
                t = json.loads(line); trades.setdefault(t["book"], []).append(dict(pnl=t["pnl"], win=int(t["pnl"] > 0)))
        ep = f"{SW}/state/{eng}/equity.csv"; daily = {}
        if os.path.exists(ep):
            e = pd.read_csv(ep); tcol = e.columns[0]; e["day"] = pd.to_datetime(e[tcol], utc=True, format="mixed").dt.date
            for b, g in e.groupby("book"):
                last = g.groupby("day").equity.last(); daily[b] = [(str(d), float(v)) for d, v in last.diff().fillna(last.iloc[0] - 100).items()]
        for b in set(trades) | set(daily):
            out[f"{eng}:{b}"] = dict(kind="엔진 장부", **LD.evaluate(trades.get(b, [])[-30:], daily.get(b, []), 100.0, None))
    jdump(dict(at=str(pd.Timestamp.now("UTC")), rule=LD.__doc__, items=out), f"{ST}/ladder.json")
    log(f"ladder: {', '.join(f'{k} stage {v['stage']}' for k, v in out.items())}")


def board():
    from learn import opportunity as OP, overlay as OV
    sm = _j(f"{SW}/state/exec/smart.json", {}) or {}
    if sm.get("at") and sm["at"] != _j(f"{ST}/learn_state.json", {}).get("smart_logged"):
        try:
            OP.smart_log(SW, sm, hl_mids_all())
            st = _j(f"{ST}/learn_state.json", {}) or {}; st["smart_logged"] = sm["at"]; jdump(st, f"{ST}/learn_state.json")
        except Exception as e: log(f"smart log: {e}")   # noqa: BLE001
    jdump(dict(at=str(pd.Timestamp.now("UTC")), rule=OP.__doc__, **OP.board(SW)), f"{ST}/opportunities.json")
    jdump(dict(at=str(pd.Timestamp.now("UTC")), rule=OV.__doc__, positions=OV.diagnose(SW)), f"{ST}/positions.json")
    b = _j(f"{ST}/opportunities.json", {})
    log(f"board: strategies {sum(x['verdict'] == '기회' for x in b['strategies'])} opportunities, carry {sum(x['verdict'] == '기회' for x in b['carry'])}, positions {len(_j(f'{ST}/positions.json', {})['positions'])}")


# ---------------- judge (observation only: regime, strategy scores, signals, position plans) ----------------
def _jl_(p):
    out = []
    if os.path.exists(p):
        for line in open(p):
            try: out.append(json.loads(line))
            except ValueError: pass
    return out


def _incr(st, key, coin, fetch, keep_ms, now_ms=None):
    """A cached series per coin (st[key][coin]) topped up from its last point minus 2 hours instead of refetched whole, then
    trimmed to keep_ms. fetch(start_ms) -> pd.Series. 2026-10-30: the judge spent ~30 s of each new 15m bar (most of it
    rate-limit backoff) refetching 40 days of funding and 29 days of OI, after the zoo signal and before the plan."""
    now_ms = now_ms or int(time.time() * 1000); start = now_ms - keep_ms; c = st.setdefault(key, {}); s = c.get(coin)
    if s is not None and len(s):
        new = fetch(max(start, int(s.index[-1].timestamp() * 1000) - 7_200_000))
        s = pd.concat([s, new]) if new is not None and len(new) else s
        s = s[~s.index.duplicated(keep="last")].sort_index()
    else:
        s = fetch(start)
    s = s[s.index >= pd.Timestamp(start, unit="ms", tz="UTC")]
    c[coin] = s
    return s


def regime_inputs(st):
    """15m frames per coin (HL candles + funding, Binance OI) cached per closed 15m bar; funding and OI topped up (_incr).
    OI is the value at the bar close (lib/zoo/live.frame default), as in the backtest journal. Binance publishes the :00/:30
    snapshot up to ~3 min late (2026-11-01): until it is there the last bar's OI is NaN, not the snapshot 15 min older (that made
    the last OI change 0 and the cascade state absorption / unknown), and the next judge reads that coin's OI again."""
    from micro_scalp import data as D
    if not getattr(D, "OI_NO_PROGRESS_STOP", False):           # bin/live.py does not reload lib/micro_scalp: pick up the binance_oi fix
        import importlib; D = importlib.reload(D)
    bar = str(pd.Timestamp.now("UTC").floor("15min"))
    now_ms = int(time.time() * 1000)
    oi = lambda c: _incr(st, "_oi_c", c, lambda t: D.binance_oi(c, t, now_ms), 29 * 86_400_000, now_ms)
    if st.get("_frames_bar") == bar and st.get("_frames"):
        fr = st["_frames"]
        for c in list(st.get("_frames_oi_wait") or []):
            try:
                df = fr.get(c)
                if df is None or not len(df): st["_frames_oi_wait"].remove(c); continue
                o = oi(c)
                if _oi_done(df, o):
                    fr[c] = hl_frame(c, "15m", 40, st["_fund_c"][c], o); st["_frames_oi_wait"].remove(c)
                    log(f"regime OI {c} in at close +{time.time() - pd.Timestamp(bar).timestamp():.0f}s")
            except Exception as e: log(f"regime OI {c}: {type(e).__name__}: {e}")   # noqa: BLE001
        return fr
    fr = {}; T = {}; t0 = time.time(); wait = []
    def tm(k, fn):                                              # seconds per call, logged when the frames are slow (2026-11-01: 183.8 s at :00/:30)
        a = time.time()
        try: return fn()
        finally: T[k] = round(time.time() - a, 1)
    for c in COINS:
        try:
            f = tm(f"{c}.fund", lambda: _incr(st, "_fund_c", c, lambda t: D.hl_funding(c, t), 40 * 86_400_000, now_ms))
            o = tm(f"{c}.oi", lambda: oi(c))
            df = tm(f"{c}.k", lambda: hl_frame(c, "15m", 40, f, o))
            if len(df) and not _oi_done(df, o):
                df.loc[df.index[-1], "oi"] = np.nan; wait.append(c)
            fr[c] = df
        except Exception as e: log(f"regime frame {c}: {type(e).__name__}: {e}")   # noqa: BLE001
        time.sleep(0.1)
    if time.time() - t0 > 20: log(f"frames slow {time.time() - t0:.0f}s: " + " ".join(f"{k} {v}" for k, v in T.items() if v >= 1))
    if wait: log(f"regime OI at the close not published yet: {' '.join(wait)} (NaN until the next judge reads it)")
    st["_frames"], st["_frames_bar"], st["_frames_oi_wait"] = fr, bar, wait
    return fr


def _oi_done(df, o) -> bool:
    """The OI snapshot at the last bar's close is in."""
    return o is not None and len(o) > 0 and o.index[-1] >= df.index[-1] + pd.Timedelta("15min")


def scoring_inputs(market_regime):
    from learn import opportunity as OP
    from zoo import evaluate as E
    I = dict(bt=(_j(f"{SW}/state/zoo/backtest.json", {}) or {}).get("strategies", {}),
             patterns=(_j(f"{ST}/patterns.json", {}) or {}).get("strategies", {}), market_regime=market_regime.get("regime"),
             market_regime_status=market_regime.get("status"), regime_usable=market_regime.get("status") == "ok")
    I["rolling"] = {}
    for r in (_j(f"{ST}/rolling.json", {}) or {}).get("rows", []): I["rolling"].setdefault(r["strategy"], {})[r["window"]] = r
    live = {}
    for t in _jl_(f"{SW}/money/backtest/state/paper_trades_v2.jsonl"):
        k = OP.SIG_MAP.get(t.get("strategy"))
        if k: live.setdefault(k, []).append(float((t.get("net_bps") or {}).get("lighter", t.get("gross_bps", 0))))
    for e in _jl_(f"{ST}/live_journal.jsonl"):
        if e.get("ev") == "exit" and e.get("pnl") is not None: live.setdefault(e["strategy"], []).append(e["pnl"] * 1e4)
    I["live"] = live
    mk = {}
    for m in _jl_(f"{SW}/state/exec/markouts.jsonl"):
        if m["h"] == 5: mk[m["intent"]] = m["bp"]
    ex = {}
    for f in _jl_(f"{SW}/state/exec/fills.jsonl"):
        for k in (f.get("members") or {}):
            x = ex.setdefault(k, dict(n=0, ok=0, m5=[]))
            x["n"] += 1; x["ok"] += f["status"] in ("filled", "partial")
            if f["intent"] in mk: x["m5"].append(mk[f["intent"]])
    I["execution"] = {k: dict(n=x["n"], fill_rate=x["ok"] / x["n"], m5=float(np.mean(x["m5"])) if len(x["m5"]) >= 3 else None) for k, x in ex.items()}
    rows = (_j(f"{SW}/state/onchain/depth.json", {}) or {}).get("rows", [])
    sl = [r["slip_bp"].get("1000") for r in rows if r["venue"] == "lighter" and r["slip_bp"].get("1000") is not None]
    I["cost_bp"] = round(2 * (float(np.mean(sl)) + E.LATENCY_BPS), 3) if sl else None
    nowb = ((_j(f"{ST}/now.json", {}) or {}).get("coins") or {})
    bk = {}
    for dim in ("vol", "trend7", "day1", "fund", "oi4"):
        vals = [b.get(dim) for b in nowb.values() if b.get(dim) not in (None, "na")]
        if vals: bk[dim] = max(set(vals), key=vals.count)
    I["buckets"] = bk
    efs = (_j(f"{ST}/entry_filters.json", {}) or {}).get("strategies") or {}; hxs = (_j(f"{ST}/holdout_x.json", {}) or {}).get("strategies") or {}
    from learn import decay as DC                               # edge decay: forward win rate vs the out-of-sample expectation
    exs = (_j(f"{ST}/exits.json", {}) or {}).get("strategies") or {}; led_ = (_j(f"{ST}/ledger.json", {}) or {}).get("rows") or {}
    I["decay"] = {}
    for k in set(hxs) | {r_ for x_ in led_.values() for r_ in (x_.get("strategies") or [])}:
        e_, x_ = efs.get(k) or {}, exs.get(k) or {}
        exp = (((x_.get("original") or {}).get("oos") or {}).get("win") if (hxs.get(k) or {}).get("status") == "fail" else   # rule rejected: original exit in use
               ((e_.get("after") or {}).get("oos") or {}).get("win") if (hxs.get(k) or {}).get("has_filter") else
               (x_.get("oos") or {}).get("win") if x_.get("status") == "validated" else ((x_.get("original") or {}).get("oos") or {}).get("win"))
        I["decay"][k] = DC.judge(k, exp, DC.forward(k, hxs, led_))
    I["adopted"] = {}                                           # exit rule / entry filter that passed in sample, out of sample AND the holdout
    for k, h in hxs.items():
        if h.get("status") != "pass": continue
        e = efs.get(k) or {}
        o = (e.get("after") or {}).get("oos") if h.get("has_filter") else (e.get("before") or {}).get("oos")
        if o and o.get("mean_bp") is not None: I["adopted"][k] = dict(oos=o, holdout=h, what="청산 규칙 + 진입 필터" if h.get("has_filter") and h.get("has_exit") else "진입 필터" if h.get("has_filter") else "청산 규칙")
    age = lambda p: time.time() - os.path.getmtime(p) if os.path.exists(p) else 1e12
    I["fresh"] = all(age(f"{SW}/{p}") <= lim for p, lim in (("state/zoo/state.json", 900), ("state/onchain/depth.json", 1800),
                                                              (f"state/learn/now.json", 7200), ("state/learn/rolling.json", 172800)))
    zs = _j(f"{SW}/state/zoo/state.json", {}) or {}; I["zoo"] = zs.get("strategies", {})
    ent = {}
    for e in _jl_(f"{ST}/live_journal.jsonl"):
        key = (e["strategy"], e["coin"])
        if e["ev"] == "entry": ent[key] = (e["at"], e["side"], e.get("px"))
        elif e["ev"] == "exit": ent.pop(key, None)
    I["entries"] = ent
    nowt = pd.Timestamp.now("UTC")
    I["entry_age_min"] = {}
    for (k, c), (at, *_) in ent.items():
        a = (nowt - pd.Timestamp(at)).total_seconds() / 60
        I["entry_age_min"][k] = min(a, I["entry_age_min"].get(k, a))
    I["suspended"] = set(((_j(f"{SW}/state/zoo/governance.json", {}) or {}).get("suspended") or {}).keys())
    acc = _j(f"{SW}/config/accounts.json", {}) or {}; wl = {w["id"]: w for w in (_j(f"{SW}/config/wallets.json", {}) or {}).get("wallets", [])}
    mem = set()
    for wid, a_ in (acc.get("wallets") or {}).items():
        if a_.get("mode") == "shadow" and wid in wl:
            mem |= {k for k, v in I["bt"].items() if v.get("tier") in wl[wid]["zoo_tiers"]}
    I["shadow_members"] = mem
    I["curves"] = {}
    for k, v in I["bt"].items():
        c = np.asarray(v.get("oos_curve") or [], dtype=float)
        if len(c) > 20: I["curves"][k] = np.diff(np.log(c))
    return I


def judge(st, live=None, plans=None, lock=None, out=None):
    """live: {"at": epoch, "snap": {coin: lib/live/feed snapshot}} from bin/live.py; plans/lock: the live process owns the plans
    (ticks move them, this adds and reviews them). Without live this is the CLI mode on closed 15m bars."""
    from learn import regime as RG, scoring as SC, plan as PL
    import contextlib
    lock = lock or contextlib.nullcontext(); out = out or ST
    cfg = _j(f"{SW}/config/scoring.json", {}); rc = cfg.get("regime") or {}
    cmin, mmin = rc.get("coin_min_confidence", RG.COIN_MIN_CONF), rc.get("market_min_confidence", RG.MARKET_MIN_CONF)
    now = pd.Timestamp.now("UTC")
    t0_ = time.time(); PH = {}                                  # phase seconds, logged when a judge is slow (2026-11-01: 15m judges took ~230 s)
    ph = lambda k: PH.__setitem__(k, round(time.time() - t0_ - sum(PH.values()), 1))
    fr = regime_inputs(st); ph("frames")
    depth = {r["coin"]: r for r in (_j(f"{SW}/state/onchain/depth.json", {}) or {}).get("rows", []) if r["venue"] == "hyperliquid"}
    for r in depth.values(): r["depth10"] = r.get("depth_bid_usd", 0) + r.get("depth_ask_usd", 0)
    book = {r["coin"] for r in (_j(f"{SW}/state/onchain/depth.json", {}) or {}).get("rows", []) if r["venue"] == "lighter" and r.get("mid")}
    bh = {}
    p = f"{SW}/state/onchain/depth.csv"
    if os.path.exists(p):
        d = pd.read_csv(p)
        for (v, c), g in d[d.venue != "hyperliquid"].groupby(["venue", "coin"]): bh.setdefault(c, []).append([float(x) for x in g.basis_bp.dropna().tail(144)])
    sm = (_j(f"{SW}/state/exec/smart.json", {}) or {}).get("consensus", {})
    coins = {}
    for c in COINS:
        df = fr.get(c)
        if df is None or len(df) < 200:
            coins[c] = RG.classify(c, {}, now, cmin); continue
        x = RG.coin_features(df, depth.get(c), bh.get(c), fr.get("BTC").close if fr.get("BTC") is not None else None)
        coins[c] = RG.classify(c, x, now, cmin)
        s_ = sm.get(c) or {}; n_ = s_.get("n", 0)
        coins[c]["smart"] = dict(n=n_, bias=round((s_.get("n_long", 0) - s_.get("n_short", 0)) / n_, 2) if n_ else None)
    if live:                                                    # live prices: the plan price is the fresh venue mid, never a stale bar
        for c in COINS: coins[c]["live"] = (live.get("snap") or {}).get(c) or dict(price=None, stale=["hyperliquid", "lighter", "spot"])
    nowv = ((_j(f"{ST}/now.json", {}) or {}).get("coins") or {})
    for c in COINS: coins[c]["vol_bucket"] = (nowv.get(c) or {}).get("vol")
    from learn import xvenue as XV                              # 16 venues, newest hour (cached 10 min): flags next to the HL base price
    if not st.get("xv") or time.time() - st["xv"].get("at", 0) > 600: st["xv"] = XV.hourly(COINS)
    for c in COINS: coins[c]["venues_hourly"] = (st["xv"].get("coins") or {}).get(c)
    ph("regime")
    EX = (_j(f"{ST}/exits.json", {}) or {}).get("strategies") or {}
    _entry_fresh(); EF = (_j(f"{ST}/entry_filters.json", {}) or {}).get("strategies") or {}
    _holdx_fresh(); HXR = (_j(f"{ST}/holdout_x.json", {}) or {}).get("strategies") or {}
    from learn import tilt as TL
    _tilts_fresh(); TLS = (_j(f"{ST}/tilts.json", {}) or {}).get("strategies") or {}
    _account_fresh(); ph("fresh")
    for k, h in HXR.items():                                    # a rule / filter that failed the holdout is not used
        if k in EX and h.get("has_exit"): EX[k] = dict(EX[k], holdout_status=h["status"])
        if k in EF and h.get("has_filter"): EF[k] = dict(EF[k], holdout_status=h["status"])
    nb_ok = os.path.exists(f"{ST}/now.json") and time.time() - os.path.getmtime(f"{ST}/now.json") <= 7200
    BK = {c: nowv.get(c) for c in COINS if nb_ok and nowv.get(c)}            # stale buckets = none: a validated filter then blocks
    snap_ = (live or {}).get("snap") or {}
    fh = lambda v: {c: (((snap_.get(c) or {}).get("venues") or {}).get(v) or {}).get("funding_h") for c in COINS}
    XR = XV.live_raw(COINS, fh("hyperliquid"), fh("binance")) if live else {}       # Binance 15m flow + funding gap, same as the backtest
    for c in list(BK): BK[c] = dict(BK[c], **{k: v for k, v in (XR.get(c) or {}).items() if k in ("xofi_15m", "xofi_1h", "fgap_h")})
    for c in list(BK):                                          # cascade state of the last closed 15m bar (now.json is hourly)
        df = fr.get(c); BK[c]["cascade"] = str(FT.cascade_state(df)[-1]) if df is not None and len(df) > 200 and pd.notna(df["oi"].iloc[-1]) else None
    ph("live_raw")
    mkt = RG.market(list(coins.values()), now, mmin)
    I = scoring_inputs(mkt); ph("inputs")
    scores = SC.score_all(I, cfg)
    acc = _j(f"{SW}/config/accounts.json", {}) or {}; wl = {w["id"]: w for w in (_j(f"{SW}/config/wallets.json", {}) or {}).get("wallets", [])}
    wid = cfg["plan"].get("wallet", "A")
    wallet = dict(capital_usd=((acc.get("wallets") or {}).get(wid) or {}).get("capital_usd", 1000), leverage=(wl.get(wid) or {}).get("zoo_leverage", 1.0))
    vspec = ((_j(f"{SW}/state/onchain/specs.json", {}) or {}).get("venues") or {}).get("lighter", {})
    own = plans is None
    if own: plans = (_j(f"{out}/plans.json", {}) or {}).get("plans", {})
    with lock: SZ = PL.sizing(plans, cfg, wallet["capital_usd"])       # paper balance and risk rung (owner priorities 3, 5)
    fit_on = bool((cfg.get("sizing") or {}).get("open_fit"))     # open_fit: a plan that does not fit is made smaller (judged per signal below)
    book = dict(active_coins=SZ["active_coins"], open_risk_pct=SZ["open_risk_pct"] or 0.0, risk_pct=0.0 if fit_on else SZ["risk_pct"], max_open_risk_pct=SZ["max_open_risk_pct"])
    ACM = (_j(f"{ST}/account.json", {}) or {}).get("membership")
    sig = PL.signals(now, I["zoo"], scores, coins, I["entries"], wallet, vspec, cfg, mkt, EX, book, EF, BK, ACM.get("kept") if ACM else None)
    from learn import committee as CM                               # strategy-bot opinions (reference only: 1-year study found no win-rate gain)
    ph("signals"); CMV = CM.live_voices(SW); ZP = {k: (z or {}).get("pos") or {} for k, z in (I["zoo"] or {}).items()}
    for s_ in sig:
        o_ = CM.opinions(ZP, s_["symbol"], 1 if s_["side"] == "long" else -1, CMV, set(s_["strategy_id"]))
        s_["committee"] = dict(o_, members=o_["members"][:12])
    made = []; extra = 0.0
    with lock:                                                  # the live process ticks the same plans
        for s_ in sig:                                              # a plan only when every gate passed (decision plan); never from a fixture
            if s_["decision"] != "plan": continue
            pid = PL._id("plan", s_["signal_id"]); s_["position_plan_id"] = pid
            if pid not in plans and any(p_["symbol"] == s_["symbol"] and p_.get("side") == s_["side"] and p_["state"] not in PL.DONE for p_ in plans.values()):
                s_.update(decision="wait", plan_result="no_plan", final=False, position_plan_id=None)   # a joiner on a held coin: one plan per coin and side (2026-10-29)
                s_["reject_reasons"].append("같은 코인·방향 플랜 진행 중"); continue
            if pid not in plans:
                tm, tw = TL.multiplier(TLS, (s_.get("exit_rule") or {}).get("strategy") or s_["strategy_id"][0], BK.get(s_["symbol"]))
                rp_ = PL.nominal_risk_pct(s_, cfg, SZ, tm)                # tilt, then the per-trade risk cap (size mode: config sizing.mode)
                fit_ = PL.fit_share(rp_, book["open_risk_pct"] + extra, book["max_open_risk_pct"], fit_on)
                if fit_ is None or s_["symbol"] in {plans[m]["symbol"] for m in made}:
                    s_.update(decision="wait", plan_result="no_plan", final=False, position_plan_id=None)
                    s_["reject_reasons"].append("열린 위험 한도에 남은 자리가 이 플랜 위험의 25% 미만" if fit_on else "이번 판단에서 이미 만든 플랜과 합친 위험이 한도 초과"); continue
                np_ = SZ["notional_pct"] * tm * fit_ if SZ.get("notional_pct") is not None else None
                if fit_ < 1.0: tw = (tw + " · " if tw else "") + f"열린 위험 한도에 맞춰 {fit_:.0%} 크기"
                rp_ = rp_ * fit_
                pl = PL.plan_for(s_, SZ["balance"], cfg, now, rp_, np_)
                if pl:
                    if tw: pl["tilt"] = tw; pl["log"][0]["reason"] += f" · {tw}"
                    plans[pid] = pl; made.append(pid); extra += rp_
                else: s_.update(decision="reject", plan_result="rejected", final=False, position_plan_id=None); s_["reject_reasons"].append("1회 이익이 증거금의 10% 초과")
        from learn import ledger as LG                              # decision ledger: every live signal on paper, whatever the decision
        led = (_j(f"{out}/ledger.json", {}) or {}).get("rows", {})
        vk = (cfg.get("verdict") or {}).get("strategy")
        closes_ = {c: d.close for c, d in fr.items() if c in COINS and d is not None and "close" in d}   # observation: market context
        for s_ in sig:                                              # at the signal bar (LG.market_ctx, lab.discrim)
            mk_ = LG.market_ctx(closes_, s_["symbol"], pd.Timestamp(s_.get("signal_created_at") or now).floor("15min") - pd.Timedelta("15min"))
            if LG.add(led, s_, now, BK.get(s_["symbol"]), TL.multiplier(TLS, (s_.get("exit_rule") or {}).get("strategy") or s_["strategy_id"][0], BK.get(s_["symbol"]))[0], mkt=mk_) \
                    and vk in (s_.get("strategy_id") or []) and out == ST:      # measured book cost at the signal (lib/learn/execcost.py), off the judge's path
                import threading
                from learn import execcost as EC
                threading.Thread(target=EC.record, args=(dict(led[s_["signal_id"]]), s_["symbol"]), daemon=True, name="execcost").start()
                from learn import timing as TM                          # price path after the signal (entry timing study, measurement only)
                t_c = pd.Timestamp(s_.get("signal_created_at") or now).floor("15min")   # the signal bar's close, as the extra-coin rows
                df_ = fr.get(s_["symbol"]); b_ = t_c - pd.Timedelta("15min")         # (was at=now, lag 0: hid the 150~216 s of 10-29/30)
                TM.record(s_["signal_id"], s_["symbol"], 1 if s_["side"] == "long" else -1, vk, str(t_c), lag_s=(now - t_c).total_seconds(),
                          ref_px=float(df_.close[b_]) if df_ is not None and b_ in df_.index else None)
                from learn import orderprog as OP                       # Lighter $100 order program in shadow (config/live_lighter.json)
                x_ = snap_.get(s_["symbol"]) or {}
                OP.signal_or_queue(s_["signal_id"], dict(led[s_["signal_id"]]), dict(bid=x_.get("lighter_bid"), ask=x_.get("lighter_ask"),
                             ts=(live or {}).get("at", 0) - ((x_.get("age_s") or {}).get("lighter") or 1e9)) if live else None)
        ph("plans_orders"); _xcoins_fresh(orders=out == ST)       # extra coins: observation rows (decision observe_extra), fresh ones to the order program
        if out == ST:
            from learn import forward as FW                         # lab hypotheses observed forward (config/forward_watch.json, every 15 min, background)
            FW.kick(SW); FW.kick_fast(SW)                           # 5m families: rows + seconds-level entry path right after each 5m bar
        xs_ = _j(f"{SW}/state/xcoins/live_signals.json", {}) or {}
        if xs_.get("seen"):
            from learn import xcoins as XC
            from learn.exits import rule_for
            xr_ = rule_for(EX, XC.STRAT, None)[0]
            mids_ = None
            for x_ in xs_["seen"][-60:]:
                if now - pd.Timestamp(x_["at"]) <= pd.Timedelta("30min"):   # entry = that bar's close, followed from the next bar
                    xsig_ = XC.as_ledger_sig(x_, None, xr_); t_sig = pd.Timestamp(x_["bar"]) + pd.Timedelta("15min")
                    if LG.add(led, xsig_, t_sig, x_.get("buckets"), mkt=LG.market_ctx(closes_, x_["coin"], pd.Timestamp(x_["bar"]), _xclose(x_["coin"]))) and out == ST:
                        try:                                            # observed entry: HL mid when the row is made (px = the bar close,
                            if mids_ is None: mids_ = hl_mids_all()  # no latency; 2026-11-01: 29 old rows +78.8bp at the close, +49.5 at the mid)
                            m_ = mids_.get(x_["coin"])
                            if m_: led[xsig_["signal_id"]].update(px_obs=float(m_), obs_lag_s=round((now - t_sig).total_seconds(), 1))
                        except Exception: pass   # noqa: BLE001
                        from learn import timing as TM                  # same signal type on the extra coins: more timing samples
                        TM.record(xsig_["signal_id"], x_["coin"], x_["side"], XC.OBS_ID, str(t_sig), lag_s=(now - t_sig).total_seconds())
                        if now - t_sig <= pd.Timedelta("5min"):         # owner 2026-10-30: extra coins into the shadow order program,
                            from learn import orderprog as OP           # fresh signals only (lab.latency: 3 min late costs ~15bp)
                            OP.queue_signal(xsig_["signal_id"], dict(led[xsig_["signal_id"]]))
        for x_ in (xs_.get("crash_seen") or [])[-60:]:            # market crash-day fade on the extended coins: observation rows
            if now - pd.Timestamp(x_["at"]) > pd.Timedelta("30min"): continue   # + one alert with the 5-year expectation
            from learn import xcoins as XC
            t_sig = pd.Timestamp(x_["bar"]) + pd.Timedelta("15min"); cs_ = XC.as_ledger_sig(x_, None, None, XC.CRASH_ID)
            eng_ = any(b_.get("book") == "lighter_crash" for b_ in ((_j(f"{SW}/state/micro_scalp/status.json", {}) or {}).get("books") or []))
            if LG.add(led, cs_, t_sig, x_.get("buckets"), mkt=dict(z=x_.get("z"), btc_1h=x_.get("btc_1h"))) and out == ST and not eng_:   # the engine
                                                                    # trades these once its crash book runs and sends its own entry alert
                try:
                    e_ = ((_j(f"{SW}/config/crash_ev.json", {}) or {}).get("extended") or {}); a_ = e_.get("all") or {}; c_ = (e_.get("by_coin") or {}).get(x_["coin"]) or {}
                    from learn import notify as N
                    N.send([dict(kind="milestone", text=f"[SWAN 관찰] 시장 폭락 날 페이드 (확장 코인) · {x_['coin']} 롱 신호 @{x_['close']:g} · z {x_.get('z')} · BTC 1시간 {100 * (x_.get('btc_1h') or 0):+.2f}%"
                                 + (f"\n5년 확장 코인 {a_.get('n')}건: 거래당 {a_.get('mean_bp'):+.1f}bp · 승률 {a_.get('win', 0):.0%} · 하위 10% {a_.get('p10_bp')}bp · 최악 {a_.get('worst_bp')}bp" if a_ else "")
                                 + (f"\n{x_['coin']} 5년 {c_.get('n')}건 평균 {c_.get('mean_bp'):+.1f}bp" if c_.get("n") else "") + "\n관찰 기록만 (모의 장부 없음, 1시간 뒤 정산)")], SW)
                except Exception: pass   # noqa: BLE001
        need_ = lambda r: not r["done"] or (not r.get("stale") and (r.get("orig_out") is None or (r.get("px_obs") and r.get("orig_obs") is None and now - pd.Timestamp(r["at"]) < pd.Timedelta("28D"))))
        xo_ = sorted({r["symbol"] for r in led.values() if r.get("decision") == "observe_extra" and need_(r)
                      and r["symbol"] not in fr})                       # also rows settled before orig_out existed (2026-10-27)
        if xo_:                                                      # extra coins settle too: the judge frames are base coins only (2026-10-22)
            bar_ = str(now.floor("15min"))
            if st.get("_xfr_bar") != bar_ or set(xo_) - set(st.get("_xfr") or {}):
                from learn import xcoins as XC
                old_ = min((pd.Timestamp(r["at"]) for r in led.values() if r["symbol"] in xo_ and need_(r)), default=now)   # cover the oldest row to settle
                st["_xfr"], st["_xfr_bar"] = XC.frames_15m(xo_, days=min(30, max(4, (now - old_).days + 2))), bar_
            fr = dict(fr, **{c: d for c, d in (st.get("_xfr") or {}).items() if c in xo_})
        LG.settle(led, fr, now); LS = LG.summary(led); ph("ledger")
        jdump(dict(at=str(now), rule=LG.__doc__, rows=led), f"{out}/ledger.json")
        if out == ST:                                               # live readiness card + decision / bad-news alerts (every 5 min, lib/learn/readiness.py)
            from learn import readiness as RD
            RD.run(SW)
        by_id = {s_["signal_id"]: s_ for s_ in sig}; by_cs = {(s_["symbol"], s_["side"]): s_ for s_ in sig if not s_["expired"]}
        for pl in plans.values():                                   # paper tracking on closed 15m bars after the plan was made
            df = fr.get(pl["symbol"])
            if pl["state"] in PL.DONE: continue
            sn = by_id.get(pl["signal_id"]) or by_cs.get((pl["symbol"], pl["side"]))
            PL.review_pending(pl, sn, now)
            lpx = ((coins.get(pl["symbol"]) or {}).get("live") or {}).get("price") if live else (float(df.close.iloc[-1]) if df is not None else None)
            PL.review_open(pl, sn, now, lpx)
            if not own or df is None or pl["state"] in PL.DONE: continue     # live mode: ticks move the plans (bin/live.py)
            last = pd.Timestamp(pl.get("last_bar") or pl["created"])
            stale = (now - (df.index[-1] + pd.Timedelta("15min"))) > pd.Timedelta("30min")
            emerg = "입력 데이터 30분 이상 지연" if stale else ("거래소 호가 없음" if pl["symbol"] not in book else None)
            for t, r in df[df.index > last].iterrows():
                PL.step_plan(pl, dict(at=str(t + pd.Timedelta("15min")), high=float(r.high), low=float(r.low), close=float(r.close)), emerg)
                pl["last_bar"] = str(t)
            if emerg and pl["state"] not in PL.DONE and pl["state"] != "pending": PL.step_plan(pl, dict(at=str(now), high=0, low=0, close=float(df.close.iloc[-1])), emerg)
        if out == ST:                                               # plan events (made here, or moved by live ticks) -> approval request file + phone alert text (nothing sent while off)
            from learn import bridge as BR, notify as NT
            ev = BR.export(plans, by_id, HXR, f"{SW}/state/bridge", now)
            if ev: NT.send(ev, SW)
        if own:
            plans = dict(sorted(plans.items(), key=lambda kv: kv[1]["created"])[-200:])
            jdump(dict(at=str(now), plans=plans), f"{out}/plans.json")
        plan_summary = PL.summary(sig, plans, made)
    ph("review"); post = {}
    for eng in ("micro_scalp", "quant"):
        for r in _jl_(f"{SW}/state/{eng}/post_event.jsonl"):
            for o, v in (r.get("bp") or {}).items():
                if v is not None: post.setdefault(o, []).append(v)
    post_ev = {o: (dict(n=len(post[o]), mean_bp=round(float(np.mean(post[o])), 3)) if post.get(o) else "insufficient_data") for o in ("1", "5", "30", "60", "300")}
    clean = lambda s_: {k: v for k, v in s_.items() if not k.startswith("_")}
    jdump(dict(at=str(now), mode="live" if live else "cli", observe=True, note="관찰 모드: 이 결과는 어떤 주문·목표 포지션·그림자 운용도 바꾸지 않는다", rule=dict(regime=RG.__doc__, scoring=SC.__doc__, plan=PL.__doc__),
               config=cfg, regime=dict(market=mkt, coins=coins), scores=scores, signals=[clean(s_) for s_ in sig if not s_["expired"]],
               expired=[dict(signal_id=s_["signal_id"], symbol=s_["symbol"], side=s_["side"], strategy_id=s_["strategy_id"], reason=s_["reject_reasons"]) for s_ in sig if s_["expired"]],
               plan_summary=plan_summary, post_event_liq_fade=post_ev, sizing=SZ, committee_positions=_committee_positions(plans, ZP, CMV, scores),
               priorities=["1 승률", "2 1회당 위험 대비 기대 이익", "3 금액을 조금씩 늘림", "4 투입 대비 이익 %는 높지 않게", "5 잔고가 순차적으로 늘어남",
                           "6 1회 이익 10% 이하", "7 무리하지 않는 보유, 빠른 익절"],
               positions=PL.position_view(I["zoo"], I["entries"], coins, EX, scores, now),
               exits={k: dict(status=v["status"], rule=v.get("rule"), why=v.get("why"), oos=v.get("oos"), original_oos=v["original"]["oos"],
                              n_is=v.get("n_is"), n_oos=v.get("n_oos"), verdict=v.get("verdict"),
                              by_vol={b: dict(rule=x.get("rule"), oos=x.get("oos"), original_oos=(x.get("original") or {}).get("oos"))
                                      for b, x in (v.get("by_vol") or {}).items() if x.get("status") == "validated"}) for k, v in EX.items()},
               entry_filters={k: dict(status=v["status"], mode=v.get("mode"), rules=v.get("rules"), why=v.get("why"), before=v["before"]["oos"], after=(v.get("after") or {}).get("oos"),
                                      verdict=v.get("verdict"), n_is=v.get("n_is"), n_oos=v.get("n_oos")) for k, v in EF.items()},
               venues_hourly=dict(error=st["xv"].get("error"), at=st["xv"].get("at"), coins={c: {k: v for k, v in x.items() if k != "venues"} for c, x in (st["xv"].get("coins") or {}).items()}),
               xvenue_now=XR, buckets_live=BK, decay=I.get("decay"), tilts=TLS, dossier_at=(_dossier(scores, EX, EF, HXR, I.get("decay"), str(now)) or {}).get("at"),
               xcoins=dict(verdict={k: (_j(f"{SW}/state/xcoins/verdict.json", {}) or {}).get(k) for k in ("status", "coins", "checks", "oos", "holdout", "is_", "left_out_cost", "note")},
                           live={k: (_j(f"{SW}/state/xcoins/live_signals.json", {}) or {}).get(k) for k in ("at", "signals", "status")}), ledger=LS, holdout_x={k: {x: v.get(x) for x in ("status", "n", "why", "original", "exit", "filtered", "has_exit", "has_filter", "first", "last")} for k, v in HXR.items()},
               buckets_now=dict(fresh=nb_ok, at=(_j(f"{ST}/now.json", {}) or {}).get("at"))), f"{out}/judge.json")
    log(f"judge: market {mkt['regime']} [{mkt['status']}] ({mkt['confidence']}), statuses {dict(__import__('collections').Counter(x['status'] for x in scores))}, signals {plan_summary['signals_live']} live / {plan_summary['signals_expired']} expired, decisions {plan_summary['decisions']}, plans active {plan_summary['active']} stored {plan_summary['stored']}")
    ph("write")
    if time.time() - t0_ > 20: log(f"judge slow {time.time() - t0_:.0f}s: " + " ".join(f"{k} {v}" for k, v in PH.items()))


def _xclose(coin: str):
    """An extra coin's 15m closes from the xcoins live cache (state/xcoins/live_cache.pkl 'k'), or None. Read when a row is made."""
    try:
        from learn import xcoins as XC
        k = (pd.read_pickle(XC.LIVE_CACHE) or {}).get("k", {}).get(coin)
        return None if k is None else k.close
    except Exception: return None   # noqa: BLE001


def hl_mids_all():
    from micro_scalp import data as D
    return {k: float(v) for k, v in D._post({"type": "allMids"}).items() if not k.startswith("@")}


def _mtime(p):
    try: return os.path.getmtime(p)
    except OSError: return None


def main():
    a = argparse.ArgumentParser(); a.add_argument("cmd", choices=["fit", "rolling", "snap", "ladder", "board", "judge", "exits", "entry", "holdx", "tilts", "account", "sealed", "run"]); a.add_argument("--force", action="store_true"); a.add_argument("--out"); a = a.parse_args()
    stp = f"{ST}/learn_state.json"; st = _j(stp, {}) or {}
    if a.cmd == "fit": fit(); return
    if a.cmd == "exits": exits(); return
    if a.cmd == "entry": entry_filters(); return
    if a.cmd == "holdx": holdx(); return
    if a.cmd == "tilts": tilts(); return
    if a.cmd == "account": account(); return
    if a.cmd == "sealed": sealed(); return
    if a.cmd == "rolling": rolling(); return
    if a.cmd == "ladder": ladder(); return
    if a.cmd == "board": board(); return
    if a.cmd == "judge":
        lv = _j(f"{SW}/state/live/now.json", {}) or {}
        if a.out: os.makedirs(a.out, exist_ok=True); judge(st, out=a.out); return
        if lv.get("at") and time.time() - lv["at"] < 30 and "--force" not in sys.argv:
            log("judge: com.swan.paper.live is running and owns judge.json / plans.json; not writing (use --force to override)"); return
        judge(st); jdump({k: v for k, v in st.items() if not k.startswith("_")}, stp); return
    if a.cmd == "snap": snap(st); jdump(st, stp); return
    log(f"learn PAPER loop start (LIVE={LIVE})")
    while True:
        now = pd.Timestamp.now("UTC")
        for name, fn, due in (("snap", lambda: snap(st), True),
                              ("ladder", ladder, st.get("ladder_hour") != str(now.floor("h"))),
                              ("board", board, True),
                              # judge runs in com.swan.paper.live every minute on live prices (one writer for judge.json / plans.json)
                              ("fit", fit, st.get("fit_day") != str(now.date()) and now.hour * 60 + now.minute >= 20),
                              ("rolling", rolling, st.get("roll_day") != str(now.date()) and now.hour * 60 + now.minute >= 25)):
            if not due: continue
            try:
                fn()
                if name == "ladder": st["ladder_hour"] = str(now.floor("h"))
                if name == "fit": st["fit_day"] = str(now.date())
                if name == "rolling": st["roll_day"] = str(now.date())
            except Exception: log(f"{name} error\n" + traceback.format_exc())   # noqa: BLE001
            jdump({k: v for k, v in st.items() if not k.startswith("_")}, stp)
        # 100 s after each 5-minute mark (after zoo and shadow); meanwhile a new zoo state is journaled at once (2026-11-01 owner
        # "진입 지연 개선"): the live judge only signals a zoo entry the journal has dated, and the journal waited for this +100 s
        # mark (fade signals 150~216 s after the bar close, lib/lab/latency.py)
        nxt = time.time() - time.time() % 300 + 400; zm = _mtime(f"{SW}/state/zoo/state.json")
        while time.time() < nxt:
            time.sleep(1)
            m = _mtime(f"{SW}/state/zoo/state.json")
            if m == zm: continue
            zm = m
            try: snap(st)                       # the hourly buckets first (the session bucket is by hour), then the journal
            except Exception: log("journal error\n" + traceback.format_exc())   # noqa: BLE001
            jdump({k: v for k, v in st.items() if not k.startswith("_")}, stp)


if __name__ == "__main__":
    main()
