"""Everything the dashboard shows, read from state files only (no network, no writes). PAPER ONLY."""
from __future__ import annotations
import csv, json, os, subprocess, sys, time
from datetime import datetime, timedelta, timezone

SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
KST = timezone(timedelta(hours=9))
MAXPTS = 400


def _j(p):
    try: return json.load(open(p))
    except Exception: return None   # noqa: BLE001  a missing or half-written file must not break the page


def _kst(s):
    try:
        d = datetime.fromisoformat(str(s).replace("Z", "+00:00").replace(" ", "T"))
        if d.tzinfo is None: d = d.replace(tzinfo=timezone.utc)
        return d.astimezone(KST).strftime("%m-%d %H:%M")
    except Exception: return str(s)   # noqa: BLE001


def _thin(t, v):
    if len(t) <= MAXPTS: return t, v
    step = len(t) / MAXPTS; idx = sorted({int(i * step) for i in range(MAXPTS)} | {len(t) - 1})
    return [t[i] for i in idx], [v[i] for i in idx]


def _series(path, tcol, key, val, base):
    out = {}
    if not os.path.exists(path): return out
    for r in csv.DictReader(open(path)):
        try: out.setdefault(r[key], ([], []));  out[r[key]][0].append(_kst(r[tcol])); out[r[key]][1].append(round((float(r[val]) / base - 1) * 100, 4))
        except Exception: pass   # noqa: BLE001
    return {k: dict(zip(("t", "v"), _thin(*tv))) for k, tv in out.items()}


def series():
    eng = {}
    for name, path, tcol in (("micro_scalp", "state/micro_scalp/equity.csv", "bar"), ("hedge_volume", "state/hedge_volume/equity.csv", "hour"),
                             ("quant", "state/quant/equity.csv", "bar5")):
        for book, s in _series(f"{SW}/{path}", tcol, "book", "equity", 100.0).items(): eng[f"{name}:{book}"] = s
    zoo = _series(f"{SW}/state/zoo/equity.csv", "time", "strategy", "eq_lighter", 1.0)
    wal = {}
    p = f"{SW}/state/zoo/wallets.csv"
    if os.path.exists(p):
        tmp = {}
        for r in csv.DictReader(open(p)):
            if r["live_ret_pct"] in ("", "None"): continue
            tmp.setdefault(r["wallet"], ([], [])); tmp[r["wallet"]][0].append(_kst(r["time"])); tmp[r["wallet"]][1].append(float(r["live_ret_pct"]))
        wal = {k: dict(zip(("t", "v"), _thin(*tv))) for k, tv in tmp.items()}
    return dict(engines=eng, zoo=zoo, wallets=wal)


def venues():
    from swanperp import points as PT
    vol = {}
    def add(v, x): vol[v] = vol.get(v, 0.0) + float(x or 0)
    h = _j(f"{SW}/state/hedge_volume/status.json") or {}
    for b in (h.get("books") or {}).values():
        for v, x in b["volume"].items(): add(v, x)
    for path in (f"{SW}/state/micro_scalp/trades.jsonl", f"{SW}/state/quant/trades.jsonl"):
        if os.path.exists(path):
            for line in open(path):
                try: t = json.loads(line); add(t.get("venue", "lighter"), t["notional"] + t["qty"] * t["exit_px"])
                except Exception: pass   # noqa: BLE001
    out = [dict(venue=v, volume=round(vol.get(v, 0.0), 2), points_live=bool(PT.PROGRAMS.get(v, {}).get("live")),
                rule=PT.PROGRAMS.get(v, {}).get("rule", "-"), ends=PT.PROGRAMS.get(v, {}).get("ends", "-"))
           for v in sorted(set(vol) | {k for k, p in PT.PROGRAMS.items() if p["live"]})]
    return sorted(out, key=lambda r: (-r["points_live"], -r["volume"]))


def engines():
    rows = []
    m = _j(f"{SW}/state/micro_scalp/status.json") or {}
    for b in m.get("books", []):
        rows.append(dict(engine="micro_scalp", book=b["book"], equity=b["equity"], ret_pct=b["ret_pct"], trades=b["trades"], dd=b["max_dd_pct"],
                         note=f"{b['bp_per_trade']:+.1f}bp/건 · PF {b['pf']} · 보유 {len(b['open'])}", halted=bool(b["halts"].get("drawdown"))))
    h = _j(f"{SW}/state/hedge_volume/status.json") or {}
    for n, b in (h.get("books") or {}).items():
        pos = b.get("pos")
        rows.append(dict(engine="hedge_volume", book=n, equity=b["equity"], ret_pct=b["ret_pct"], trades=b["rotations"], dd=b["max_dd_pct"],
                         note=f"Extended ${b['volume']['extended']:,.0f} · 펀딩 ${b['funding_usd']:+.3f} · 기준차 ${b['basis_usd']:+.3f} · " + (f"{pos['coin']} {pos['held_h']}h" if pos else "포지션 없음"),
                         halted=bool(b["halts"].get("drawdown"))))
    q = _j(f"{SW}/state/quant/status.json") or {}
    for b in q.get("books", []):
        rows.append(dict(engine="quant", book=b["book"], equity=b["equity"], ret_pct=b["ret_pct"], trades=b["trades"], dd=b["max_dd_pct"],
                         note=f"{b['bp_per_trade']:+.1f}bp/건 · 보유 {len(b['open'])}", halted=bool(b["halts"].get("drawdown"))))
    return rows, dict(micro_scalp=m.get("updated"), hedge_volume=h.get("updated"), quant=q.get("updated"))


def _age_min(ts) -> float | None:
    try:
        import pandas as pd
        t = pd.Timestamp(ts, unit="s", tz="UTC") if isinstance(ts, (int, float)) else pd.Timestamp(ts)
        if t.tzinfo is None: t = t.tz_localize("UTC")
        return round((pd.Timestamp.now("UTC") - t).total_seconds() / 60, 1)
    except Exception: return None   # noqa: BLE001


def focus_cfg() -> list:
    """The 1~2 wallets real money would go to (owner 2026-11-01 "지갑 1개~2개로 진행, 검증·추적은 다양한 곳에서 계속").
    config/focus.json lists their scoreboard keys; every other book stays a verification track and is never summed into them."""
    return [f for f in ((_j(f"{SW}/config/focus.json") or {}).get("wallets") or []) if f.get("key")][:2]


def scoreboard(wallets: list, zoo_live: dict, zoo_upd) -> dict:
    """Profit and win rate first (owner 2026-10-22 "내가 원하는 것은 수익이다 그리고 승률이다"): every paper book in dollars,
    one total, one win rate over the closed trades that record a result, and whether each book is actually running.
    Machine records only; a book that does not record wins shows none (never an estimate)."""
    from learn import apy as AP
    rows = []; park = AP.hurdle(SW); t0 = AP.started(SW); tnow = time.time()
    idle = (AP.idle_load(SW).get("books") or {})
    def add(group, name, start, now, trades, wins, upd, stale_min, note="", src=None, busy=0.0, halted=None):
        age = _age_min(upd); fresh = age is not None and age <= stale_min; s0 = t0.get(src); key = f"{src}:{name}"
        run = fresh and not halted                                  # audit F08: a risk-halted book is fresh but takes no trades
        intr = (idle.get(key) or {}).get("usd")
        rows.append(dict(key=key, busy=round(busy, 3), interest_usd=None if intr is None else round(intr, 4), group=group, name=name, start=round(start, 2), now=round(now, 2), pnl=round(now - start, 2), ret_pct=round((now / start - 1) * 100, 3) if start else None,
                         trades=trades, wins=wins, win=None if not trades or wins is None else round(wins / trades, 3), running=run, fresh=fresh,
                         halted=halted or None, age_min=age, note=note,
                         **AP.annualize(start, now, None if s0 is None else (tnow - s0) / 86400, park["apy_pct"])))
    for w in wallets or []:
        cap = 1000.0; r = w.get("live_ret_pct") or 0.0
        ms = [zoo_live.get(m.get("id") if isinstance(m, dict) else m) or {} for m in w.get("members") or []]
        busy = sum(1 for m in ms if any(v for v in (m.get("pos") or {}).values())) / max(len(ms), 1)
        rec = [m for m in ms if "closed" in m]                       # per-trade results exist once the zoo loop runs the 2026-10-22 code
        n_cl = sum(m["closed"] for m in rec); n_w = sum(m.get("wins", 0) for m in rec)
        add("지갑 (전략 묶음)", w.get("label") or w.get("id"), cap, cap * (1 + r / 100), (n_cl if rec else sum(m.get("trades", 0) for m in ms)) or None,
            n_w if rec and n_cl else None, zoo_upd, 20, f"전략 {w.get('n_members')}개 평균", "zoo", busy,
            (w.get("halted") or {}).get("reason") or ("낙폭 한도로 수익 동결" if w.get("halted") else None))
    for f, eng in (("micro_scalp", "단타 엔진"), ("quant", "퀀트 엔진")):
        st = _j(f"{SW}/state/{f}/status.json") or {}
        for b in st.get("books") or []:
            n = b.get("trades") or 0; wr = b.get("win_rate")
            add(eng, b["book"], 100.0, b["equity"], n, None if wr is None else round(wr * n), st.get("updated"), 30, f"{b.get('bp_per_trade', 0):+.1f}bp/건", f, 1.0 if b.get("open") else 0.0,
                (b.get("halts") or {}).get("drawdown") or (b.get("halts") or {}).get("daily"))
    hv = _j(f"{SW}/state/hedge_volume/status.json") or {}
    for nm, b in (hv.get("books") or {}).items():
        hv_at = os.path.getmtime(f"{SW}/state/hedge_volume/status.json")    # 'updated' is the cycle start; a catch-up cycle can run 40 min
        add("거래량 엔진", nm, 100.0, b["equity"], b.get("rotations") or 0, None, hv_at, 90, f"Extended 거래량 ${((b.get('volume') or {}).get('extended') or 0):,.0f}", "hedge_volume", 1.0 if b.get("pos") else 0.0,
            (b.get("halts") or {}).get("drawdown") or (b.get("halts") or {}).get("daily"))
    ps = (_j(f"{SW}/state/exec/programs.json") or {}).get("programs") or {}
    cl = [p for p in ps.values() if p.get("state") == "closed"]
    add("Lighter $100 그림자 주문", "청산 페이드", 100.0, 100.0 + sum(p.get("pnl_usd") or 0 for p in cl), len(cl), sum((p.get("ret_bp") or 0) > 0 for p in cl),
        (_j(f"{SW}/state/live/now.json") or {}).get("at"), 5, "판정 전략의 실제 주문 순서를 종이로", "shadow",
        1.0 if any(p.get("state") in ("open", "resting", "sent") for p in ps.values()) else 0.0)
    tot_start = sum(r["start"] for r in rows); tot_now = sum(r["now"] for r in rows)
    wr = [r for r in rows if r["win"] is not None]; tw = sum(r["trades"] for r in wr); ww = sum(r["wins"] for r in wr)
    led = (_j(f"{SW}/state/learn/ledger.json") or {}).get("rows") or {}
    ro = [r["rule_out"]["ret_bp"] for r in led.values() if r.get("rule_out")]
    zc = [v for v in (zoo_live or {}).values() if v.get("closed")]
    uw = [r for r in wr if r["key"].split(":")[0] != "zoo"]
    ut = sum(v["closed"] for v in zc) + sum(r["trades"] for r in uw); uwin = sum(v.get("wins", 0) for v in zc) + sum(r["wins"] for r in uw)
    stopped = [f"{r['group']} {r['name']}" for r in rows if not r["fresh"]]
    halted = [dict(key=r["key"], name=f"{r['group']} {r['name']}", why=r["halted"]) for r in rows if r["fresh"] and r["halted"]]
    names = {k: (v.get("name") or k) for k, v in ((_j(f"{SW}/state/zoo/backtest.json") or {}).get("strategies") or {}).items()}
    strat = sorted([dict(id=k, name=names.get(k, k), ret_pct=round(((v.get("eq") or {}).get("lighter", 1.0) - 1) * 100, 3), trades=v.get("trades", 0), since=v.get("started"),
                         closed=v.get("closed"), win=None if not v.get("closed") else round(v.get("wins", 0) / v["closed"], 3),
                         bp=None if not v.get("closed") else round(v.get("sum_bp", 0.0) / v["closed"], 1))
                    for k, v in (zoo_live or {}).items() if v.get("trades")], key=lambda x: -x["ret_pct"])
    return dict(rows=rows, start=round(tot_start, 2), now=round(tot_now, 2), pnl=round(tot_now - tot_start, 2), ret_pct=round((tot_now / tot_start - 1) * 100, 3) if tot_start else None,
                trades=sum(r["trades"] or 0 for r in rows), win_trades=tw, wins=ww, win=round(ww / tw, 3) if tw else None,
                signals=dict(n=len(ro), win=round(sum(x > 0 for x in ro) / len(ro), 3) if ro else None, mean_bp=round(sum(ro) / len(ro), 2) if ro else None),
                win_unique=dict(trades=ut, wins=uwin, win=round(uwin / ut, 3) if ut else None,
                                note="zoo 전략 종료는 한 번만 (지갑 A·B·C 가 같은 전략을 공유), 단타·퀀트·그림자 장부는 장부별"),
                stopped=stopped, halted=halted, running=sum(r["running"] for r in rows), books=len(rows), strategies=strat,
                focus=focus_cfg(),
                annual=AP.total(rows, park["apy_pct"]), park=park,
                interest_usd=round(sum(r["interest_usd"] or 0 for r in rows), 4) if any(r["interest_usd"] is not None for r in rows) else None)


def _ts(x):
    import pandas as pd
    try:
        t = pd.Timestamp(x, unit="s", tz="UTC") if isinstance(x, (int, float)) else pd.Timestamp(x)
        return (t if t.tzinfo else t.tz_localize("UTC")).timestamp()
    except Exception: return None   # noqa: BLE001


def nowview(judge: dict, opp: dict) -> dict:
    """The 'right now' panel (owner 2026-10-22 "기회를 바로 계속해서 볼 수 있는 상태"): live signals with what the gates said, the
    carry pairs the opportunity screen calls 기회, and one feed of closed trades from every book (newest first), each with its
    result. Machine records only."""
    feed = []
    for eng, lab in (("quant", "퀀트"), ("micro_scalp", "단타")):
        for r in _jl(f"{SW}/state/{eng}/trades.jsonl")[-200:]:
            feed.append(dict(at=_ts(r.get("exit_at")), src=lab, book=r.get("book"), what=f"{r.get('strategy')} {r.get('coin')} {'롱' if (r.get('side') or 0) > 0 else '숏'}",
                             why=r.get("exit_reason"), usd=r.get("pnl"), bp=r.get("net_bp")))
    for r in _jl(f"{SW}/state/hedge_volume/events.jsonl")[-200:]:
        if r.get("ev") != "close": continue
        usd = (r.get("price_pnl") or 0) + (r.get("funding") or 0) - (r.get("fees") or 0)
        feed.append(dict(at=_ts(r.get("at")), src="거래량", book=r.get("book"), what=f"{r.get('coin')} 쌍 {r.get('held_h')}시간", why=r.get("reason"), usd=round(usd, 4), bp=None))
    for p in ((_j(f"{SW}/state/exec/programs.json") or {}).get("programs") or {}).values():
        if p.get("state") != "closed": continue
        feed.append(dict(at=p.get("closed_at"), src="그림자 주문", book="Lighter $100", what=f"{'청산 페이드' if p.get('strategy') in (None, 'liquidation_cascade_fade') else p.get('strategy')} {p.get('symbol')} {'롱' if p.get('side', 0) > 0 else '숏'}",
                         why=p.get("exit_leg"), usd=p.get("pnl_usd"), bp=p.get("ret_bp")))
    for r in ((_j(f"{SW}/state/learn/forward.json") or {}).get("rows") or {}).values():
        if r.get("done"): feed.append(dict(at=_ts(r.get("exit_bar")), src="실전 관찰", book=r.get("family"), what=f"{r.get('coin')} {'롱' if r.get('side', 0) > 0 else '숏'}", why="가설 청산", usd=None, bp=r.get("ret_bp")))
    feed = sorted([f for f in feed if f["at"]], key=lambda f: -f["at"])[:40]
    for f in feed:
        v = f["usd"] if f["usd"] is not None else f["bp"]; f["win"] = None if v is None else v > 0
    day = [f for f in feed if f["at"] >= time.time() - 86400]
    sig = []
    for x in (judge.get("signals") or []):
        if x.get("expired"): continue
        sig.append(dict(symbol=x.get("symbol"), side=x.get("side"), strategy=", ".join(x.get("strategy_id") or []), edge=x.get("expected_net_edge_bps"),
                        decision=x.get("decision"), why=x.get("reject_reasons") or [k for k, v in (x.get("gates") or {}).items() if not v], at=_ts(x.get("signal_created_at")),
                        expires=_ts(x.get("signal_expires_at"))))
    carry = [dict(name=c.get("name"), net7=c.get("net7"), net30=c.get("net30"), be=c.get("breakeven_h"), flags=c.get("flags") or [])
             for c in (opp.get("carry") or []) if c.get("verdict") == "기회"]
    strat = [dict(name=x.get("name"), win=x.get("win"), bp=x.get("mean_bp")) for x in (opp.get("strategies") or []) if x.get("verdict") == "기회"]
    return dict(at=time.time(), feed=feed, day=dict(n=len(day), wins=sum(1 for f in day if f["win"]), usd=round(sum(f["usd"] or 0 for f in day), 2)),
                signals=sig, carry=sorted(carry, key=lambda c: -(c["net7"] or 0))[:8], strategies=strat,
                carry_age_h=next((c.get("age_h") for c in (opp.get("carry") or []) if c.get("age_h") is not None), None))


def _score_hist():
    import sys
    sys.path.insert(0, f"{SW}/lib")
    import importlib
    from learn import score as SC
    importlib.reload(SC)                                   # the dashboard never restarts; read the history rules as edited
    return dict(SC.summary(SW), periods=SC.periods(SW))


def _safe(fn):
    try: return fn()
    except Exception as e: return dict(error=f"{type(e).__name__}: {e}")   # noqa: BLE001  one panel failing keeps the page


def execview():
    """Execution and tracking: venues, shadow wallets, deploy readiness, shadow fills, smart money, yield, real accounts."""
    from exec import venues as VN, readiness as R
    from exec.ledger import read
    acc = _j(f"{SW}/config/accounts.json") or {}; wcfg = {w["id"]: w for w in (_j(f"{SW}/config/wallets.json") or {}).get("wallets", [])}
    bt = (_j(f"{SW}/state/zoo/backtest.json") or {}).get("strategies", {}); gov = _j(f"{SW}/state/zoo/governance.json") or {}
    specs = (_j(f"{SW}/state/onchain/specs.json") or {}).get("venues", {}); depth = (_j(f"{SW}/state/onchain/depth.json") or {}).get("rows", [])
    fills = read(f"{SW}/state/exec/fills.jsonl"); st = _j(f"{SW}/state/exec/shadow_status.json") or {}
    eng_status = {e: _j(f"{SW}/state/{e}/status.json") or {} for e in ("micro_scalp", "quant", "hedge_volume")}
    venues = [dict(id=k, label=v["label"], kind=VN.KIND_LABEL.get(v["kind"], v["kind"]), chain=v["chain"] or "-", live=v["live"], track=v["track"],
                   shadow=v["shadow"], note=v["note"], specs=len(specs.get(k, {}))) for k, v in VN.VENUES.items()]
    ready = []
    sus = gov.get("suspended") or {}
    for wid, a in (acc.get("wallets") or {}).items():
        if wid not in wcfg: continue
        a = dict(a, id=wid); w = wcfg[wid]
        mem = [k for k, v in sorted(bt.items()) if v["tier"] in w["zoo_tiers"] and k not in sus]
        n = len(mem) + len(w.get("engines", []))
        for k in mem:
            c = R.zoo_member(k, bt[k], w, a, n, specs, depth, fills); s, why = R.status(c)
            ready.append(dict(wallet=wid, mode=a.get("mode"), member=k, name=bt[k]["name"], tier=bt[k]["tier"], status=s, why=why,
                              checks={x: dict(ok=y[0], text=y[1]) for x, y in c.items()}))
        for e in w.get("engines", []):
            c = R.engine_member(e, eng_status, a, fills); s, why = R.status(c)
            ready.append(dict(wallet=wid, mode=a.get("mode"), member=e, name=e, tier="엔진", status=s, why=why,
                              checks={x: dict(ok=y[0], text=y[1]) for x, y in c.items()}))
    eq = {}
    p = f"{SW}/state/exec/shadow_equity.csv"
    if os.path.exists(p):
        for r in csv.DictReader(open(p)):
            d = eq.setdefault(r["wallet"], ([], [])); d[0].append(_kst(r["time"])); d[1].append(round(float(r["net"]), 4))
    sm = _j(f"{SW}/state/exec/smart.json") or {}
    cons = [dict(coin=k, **{x: (round(y, 2) if isinstance(y, float) else y) for x, y in v.items()}) for k, v in list((sm.get("consensus") or {}).items())[:20]]
    smw = [dict(address=w["address"], account=round(w.get("equity") or w["account"]), month_pnl=round(w["month_pnl"]), month_roi=round(w["month_roi"] * 100, 1),
                week_pnl=round(w["week_pnl"]), turnover=w["turnover"], lev=w.get("gross_lev"), n_pos=len(w.get("positions") or []),
                top=sorted(w.get("positions") or [], key=lambda p: -abs(p["value"]))[:3]) for w in (sm.get("wallets") or [])[:15]]
    y = _j(f"{SW}/state/exec/yield.json") or {}
    yc = [dict(label=c["label"], chain=c["sub"], apy=c["apy"], base=c.get("base"), mean30=c.get("mean30"), tvl=c.get("tvl_usd"), reward=c.get("reward_share"),
               cost=round((c.get("cost") or {}).get("total") or 0, 2), extra30=round(c.get("extra30") or 0, 1), breakeven=c.get("breakeven_days"),
               steady=c.get("steady"), app=c.get("app"), href=c.get("href")) for c in (y.get("candidates") or []) if c.get("verdict") == "clears"][:15]
    return dict(venues=venues, wallets=st.get("wallets") or {}, shadow_at=_kst(st.get("at")), ready=ready,
                fills=[dict(f, t=_kst(__import__("datetime").datetime.fromtimestamp(f["ts"], timezone.utc).isoformat())) for f in fills[-60:]][::-1],
                n_fills=len(fills), equity={k: dict(t=v[0][-MAXPTS:], v=v[1][-MAXPTS:]) for k, v in eq.items()},
                smart=dict(at=_kst(sm.get("at")), rule=sm.get("rule"), consensus=cons, wallets=smw, n=len(sm.get("wallets") or [])),
                yields=dict(at=_kst(y.get("at")), amount=y.get("amount"), counts=y.get("counts"), rows=yc, idle_min=(acc.get("yield") or {}).get("idle_usd_min")),
                accounts=(_j(f"{SW}/state/exec/accounts.json") or {}).get("accounts") or {},
                registered={wid: {v: ids for v, ids in (a.get("accounts") or {}).items()} for wid, a in (acc.get("wallets") or {}).items()},
                modes={wid: dict(mode=a.get("mode"), capital=a.get("capital_usd"), venue=a.get("venue")) for wid, a in (acc.get("wallets") or {}).items()})


def learnview():
    """Learning loop and goal ladder: 1-year journal patterns, rolling backtests, live journal, ladder, market state now."""
    from exec.ledger import read
    pat = _j(f"{SW}/state/learn/patterns.json") or {}; bt = (_j(f"{SW}/state/zoo/backtest.json") or {}).get("strategies", {})
    roll = _j(f"{SW}/state/learn/rolling.json") or {}; lad = _j(f"{SW}/state/learn/ladder.json") or {}
    lj = read(f"{SW}/state/learn/live_journal.jsonl"); blocked = read(f"{SW}/state/learn/blocked.jsonl")
    rl = {}
    for r in roll.get("rows") or []: rl.setdefault(r["strategy"], {})[str(r["window"])] = r
    live = {}
    for e in lj:
        x = live.setdefault(e["strategy"], dict(entries=0, exits=0, wins=0, pnl=0.0))
        if e["ev"] == "entry": x["entries"] += 1
        elif e.get("pnl") is not None: x["exits"] += 1; x["wins"] += e["win"]; x["pnl"] += e["pnl"]
    rows = []
    for k, r in (pat.get("strategies") or {}).items():
        b, f = r["base_oos"], r["filt_oos"]; lv = live.get(k) or {}
        rows.append(dict(id=k, name=(bt.get(k) or {}).get("name", k), tier=(bt.get(k) or {}).get("tier", "-"), n=b["n"], win=b["win"], mean_bp=b["mean_bp"],
                         wilson=r.get("wilson_oos"), pf=b["pf"], f_win=f["win"], f_mean=f["mean_bp"], f_n=f["n"], validated=r["validated"],
                         rules=r["rules"], trap=bool((b["win"] or 0) >= 0.55 and (b["mean_bp"] or 0) < 0),
                         roll={w: (rl.get(k) or {}).get(w) for w in ("7", "14", "30")}, live=lv,
                         buckets=[x for x in r["buckets"] if x["n"] >= 10]))
    rows.sort(key=lambda x: (-(x["win"] or 0)))
    hist = {}
    p = f"{SW}/state/learn/rolling.csv"
    if os.path.exists(p):
        for r in csv.DictReader(open(p)):
            if r["window"] != "14" or r["win"] in ("", "None"): continue
            h = hist.setdefault(r["strategy"], dict(t=[], v=[])); h["t"].append(r["day"]); h["v"].append(round(float(r["win"]) * 100, 1))
    return dict(at=_kst(pat.get("at")), trades=pat.get("trades"), split=pat.get("split"), rows=rows, roll_at=_kst(roll.get("at")),
                ladder=dict(at=_kst(lad.get("at")), items=lad.get("items") or {}), now=(_j(f"{SW}/state/learn/now.json") or {}),
                live_events=len(lj), blocked=blocked[-30:][::-1], hist=hist)


_KEEP = sys.__dict__.setdefault("_swan_dash_keep", {})   # survives the importlib.reload before each build
_OPPS = [0.0, None]   # (at, rows): one build reads it twice (now_panel, opp) and smart() costs ~2 s, so /api/all took 2x (2026-10-31)


def _opps() -> dict:
    """state/learn/opportunities.json with the carry rows re-judged now (learn.opportunity.carry reads two small files): the
    learn loop that writes the file does not hot-reload, the dashboard does, so a carry or smart rule edit shows at once (2026-10-29 park rule)."""
    import importlib
    if _OPPS[1] is not None and time.time() - _OPPS[0] < 30: return _OPPS[1]
    o = _j(f"{SW}/state/learn/opportunities.json") or {}
    try:
        from learn import opportunity as OP
        OP = importlib.reload(OP); o = dict(o, carry=OP.carry(SW))
        k = os.path.getmtime(f"{SW}/state/learn/smart_hist.csv"); c = _KEEP.get("smart")   # 2~3 s on the 15 MB csv: again only when it changes
        if not c or c[0] != k: c = _KEEP["smart"] = (k, OP.smart(SW))                       # (the 판단 tab polls every 5 s)
        o["smart"] = c[1]   # the market control (2026-10-30) shows before the learn loop restarts
    except Exception: pass   # noqa: BLE001  keep the file's rows
    _OPPS[:] = [time.time(), o]
    return o


def oppview():
    o = _opps(); p = _j(f"{SW}/state/learn/positions.json") or {}
    return dict(at=_kst(o.get("at")), strategies=o.get("strategies") or [], carry=o.get("carry") or [], basis=o.get("basis") or [],
                smart=o.get("smart") or {}, positions=p.get("positions") or [], pos_at=_kst(p.get("at")))


HEALTH = [("zoo 전략 루프", "state/zoo/state.json", 5), ("micro_scalp", "state/micro_scalp/status.json", 15), ("quant", "state/quant/status.json", 5),
          ("hedge_volume", "state/hedge_volume/status.json", 60), ("그림자 운용", "state/exec/shadow_status.json", 5),
          ("거래소 규격", "state/onchain/specs.json", 360), ("호가 품질", "state/onchain/depth.json", 10), ("시장 상태", "state/learn/now.json", 60),
          ("기회판", "state/learn/opportunities.json", 5), ("스마트머니", "state/exec/smart.json", 60), ("예치 후보", "state/exec/yield.json", 60),
          ("연속 백테스트", "state/learn/rolling.json", 1440), ("학습", "state/learn/patterns.json", 1440),
          ("캐리 스캐너", "money/compound_all/state/opps_latest.json", 60), ("신호 루프", "money/backtest/state/signals_loop.log", 15),
          ("실시간 가격·판단", "state/live/now.json", 1)]


def _fit_frozen(now: float) -> str | None:
    """The daily fit skipped on purpose (observation freeze): bin/learn.py logs 'fit: skipped (관찰 동결: ...)' each day."""
    try:
        with open(f"{SW}/logs/learn.log", "rb") as f:
            f.seek(0, 2); f.seek(max(0, f.tell() - 200_000)); tail = f.read().decode("utf-8", "ignore").splitlines()
    except OSError: return None
    for ln in reversed(tail):
        if "fit: skipped (관찰 동결" in ln:
            try: t = time.mktime(time.strptime(ln[:20], "%Y-%m-%dT%H:%M:%SZ")) - time.timezone
            except ValueError: return None
            return ln[ln.index("(") + 1: ln.index(")")] if now - t < 26 * 3600 else None
    return None


def health_now() -> list:
    now = time.time(); out = []
    for name, path, every in HEALTH:
        p = f"{SW}/{path}"; age = (now - os.path.getmtime(p)) / 60 if os.path.exists(p) else None
        st = "없음" if age is None else "정상" if age <= 2 * every else "지연" if age <= 4 * every else "멈춤"
        why = None
        if st != "정상" and path == "state/learn/patterns.json":
            why = _fit_frozen(now); st = "동결" if why else st
        out.append(dict(name=name, path=path, every_min=every, age_min=None if age is None else round(age, 1), state=st, why=why))
    return out


def briefview():
    import importlib
    from dash import brief as BF
    return importlib.reload(BF).build(SW, health_now())


def riskview():
    """Data health (age vs expected interval), exposure by underlying across every book, shadow execution quality
    (slippage, markouts 5/30 min, reject rate per venue), risk events, liquidation-cascade states."""
    from exec.ledger import read
    now = time.time(); health = []
    for name, path, every in HEALTH:
        p = f"{SW}/{path}"; age = (now - os.path.getmtime(p)) / 60 if os.path.exists(p) else None
        health.append(dict(name=name, path=path, every_min=every, age_min=None if age is None else round(age, 1),
                           state="없음" if age is None else "정상" if age <= 2 * every else "지연" if age <= 4 * every else "멈춤"))
    pos = (_j(f"{SW}/state/learn/positions.json") or {}).get("positions") or []
    zoo = (_j(f"{SW}/state/zoo/state.json") or {}).get("strategies", {}); bt = (_j(f"{SW}/state/zoo/backtest.json") or {}).get("strategies", {})
    ex = {}
    grp = lambda o: "실거래 대상" if o.startswith(("그림자", "실계좌")) else "엔진 장부"
    for p in pos:
        e = ex.setdefault((grp(p["owner"]), p["coin"]), dict(long=0.0, short=0.0, venues={}, owners=set()))
        n = p["notional"]; e["long" if p["side"] > 0 else "short"] += n; e["venues"][p["venue"]] = e["venues"].get(p["venue"], 0.0) + p["side"] * n
        e["owners"].add(p["owner"])
    dirn = {}
    for k, x in zoo.items():
        for c, v in (x.get("pos") or {}).items():
            if v and c != "PAIR": dirn.setdefault(c, []).append(((bt.get(k) or {}).get("tier", "-"), k, 1 if v > 0 else -1))
    exposure = [dict(group=g, coin=c, long=round(e["long"], 2), short=round(e["short"], 2), net=round(e["long"] - e["short"], 2), gross=round(e["long"] + e["short"], 2),
                     venues={v: round(x, 2) for v, x in e["venues"].items()}, owners=sorted(e["owners"]), zoo=dirn.get(c, [])) for (g, c), e in ex.items()]
    for c, z in dirn.items():
        if not any(k[1] == c for k in ex): exposure.append(dict(group="zoo 신호만", coin=c, long=0, short=0, net=0, gross=0, venues={}, owners=[], zoo=z))
    exposure.sort(key=lambda x: (x["group"] != "실거래 대상", -x["gross"]))
    fills = read(f"{SW}/state/exec/fills.jsonl"); mk = read(f"{SW}/state/exec/markouts.jsonl")
    q = {}
    for f in fills:
        v = q.setdefault(f["venue"], dict(n=0, filled=0, rejected=0, unfilled=0, slip=[], fee=0.0, vol=0.0, m5=[], m30=[]))
        v["n"] += 1
        if f["status"] in ("filled", "partial"): v["filled"] += 1; v["slip"].append(f.get("slip_bp") or 0); v["fee"] += f.get("fee_usd", 0); v["vol"] += (f.get("qty") or 0) * (f.get("vwap") or 0)
        elif f["status"] == "rejected": v["rejected"] += 1
        else: v["unfilled"] += 1
    for m in mk:
        v = q.get(m["venue"])
        if v: v["m5" if m["h"] == 5 else "m30"].append(m["bp"])
    avg = lambda x: round(sum(x) / len(x), 3) if x else None
    quality = [dict(venue=k, n=v["n"], fill_rate=round(v["filled"] / v["n"], 3) if v["n"] else None, rejected=v["rejected"], unfilled=v["unfilled"],
                    slip_bp=avg(v["slip"]), fee_bp=round(v["fee"] / v["vol"] * 1e4, 3) if v["vol"] else None, m5=avg(v["m5"]), m30=avg(v["m30"]),
                    n_m5=len(v["m5"]), n_m30=len(v["m30"])) for k, v in q.items()]
    events = read(f"{SW}/state/exec/risk_events.jsonl")[-40:][::-1]
    acc = _j(f"{SW}/config/accounts.json") or {}
    modes = {w: a.get("mode") for w, a in (acc.get("wallets") or {}).items()}
    known = {"paper", "shadow", "candidate", "live_micro", "live_limited", "live_paused", "emergency_stop"}
    # engine liq_fade trades by cascade state, with the PnL decomposition (backtest 29d + live) and post-entry marks
    eng_c = []
    for kind, path in (("백테스트 29일", "state/micro_scalp/backtest_api_29d_side1_trades.jsonl"), ("실시간 micro_scalp", "state/micro_scalp/trades.jsonl"),
                       ("실시간 quant", "state/quant/trades.jsonl")):
        g = {}
        for t in read(f"{SW}/{path}"):
            if t.get("strategy") != "liq_fade" or t.get("book") not in ("lighter_kai", "lighter_quant"): continue
            st_ = t.get("cascade_state") or "기록 전"; x = g.setdefault(st_, dict(n=0, win=0, bp=0.0, attrib={}))
            x["n"] += 1; x["win"] += t["pnl"] > 0; x["bp"] += t["net_bp"]
            for k2, v in (t.get("attrib") or {}).items(): x["attrib"][k2] = x["attrib"].get(k2, 0.0) + v
        for st_, x in g.items():
            eng_c.append(dict(kind=kind, state=st_, n=x["n"], win=round(x["win"] / x["n"], 3), mean_bp=round(x["bp"] / x["n"], 2),
                              attrib={k2: round(v, 4) for k2, v in x["attrib"].items()}))
    post = {}
    for eng in ("micro_scalp", "quant"):
        for r in read(f"{SW}/state/{eng}/post_event.jsonl"):
            x = post.setdefault(r.get("state") or "unknown", {})
            for o, v in (r.get("bp") or {}).items():
                if v is not None: x.setdefault(o, []).append(v)
    post_ev = [dict(state=k, n=max((len(v) for v in x.values()), default=0), **{f"s{o}": round(sum(v) / len(v), 2) for o, v in x.items()}) for k, x in post.items()]
    return dict(health=health, exposure=exposure, quality=quality, events=events, cascade=_j(f"{SW}/state/learn/cascade.json") or {},
                eng_cascade=eng_c, post_event=post_ev,
                modes=modes, bad_modes=[w for w, m in modes.items() if m not in known])


def liveview():
    """Live prices, trades flow and feed health (state/live/now.json, written every 2 s by com.swan.paper.live)."""
    x = _j(f"{SW}/state/live/now.json") or {}
    if not x: return dict(empty=True)
    return dict(age_s=round(time.time() - x["at"], 1), at=_kst(x.get("at_iso")), feeds=x.get("feeds") or {}, coins=x.get("coins") or {},
                plans_active=x.get("plans_active") or [], judge=x.get("judge") or {}, stale_after_s=x.get("stale_after_s"))


def _dossier():
    """Strategy dossier (state/learn/dossier.json) and the last 40 history rows (state/learn/dossier_history.jsonl)."""
    d = _j(f"{SW}/state/learn/dossier.json") or {}
    hp = f"{SW}/state/learn/dossier_history.jsonl"
    h = [json.loads(x) for x in open(hp).readlines()[-40:]] if os.path.exists(hp) else []
    return dict(at=d.get("at"), strategies=d.get("strategies") or {}, history=h[::-1])


def _lab():
    """Strategy lab (state/lab/state.json): per family the last result, the reflection and the next step."""
    s = _j(f"{SW}/state/lab/state.json") or {}
    fam = {k: dict(hypothesis=f.get("hypothesis"), tf=f.get("tf"), status=(f.get("last") or {}).get("status"), params=(f.get("last") or {}).get("params"),
                   is_=(f.get("last") or {}).get("is_"), oos=(f.get("last") or {}).get("oos"), other=(f.get("last") or {}).get("other"),
                   holdout=(f.get("last") or {}).get("holdout"), checks=(f.get("last") or {}).get("checks"), why=(f.get("last") or {}).get("why"),
                   reflection=f.get("reflection"), runs=len(f.get("runs") or []), refined=f.get("refined"), last_at=f.get("last_at"),
                   cum=(f.get("last") or {}).get("cum"), split=(f.get("last") or {}).get("split"))
           for k, f in (s.get("families") or {}).items()}
    return dict(at=s.get("at"), trials=s.get("trials"), families=fam)


def _bridge():
    """Approval request file and phone alert outbox (state/bridge): last rows and whether sending is on."""
    rq = [json.loads(x) for x in open(f"{SW}/state/bridge/perp_requests.jsonl")][-10:] if os.path.exists(f"{SW}/state/bridge/perp_requests.jsonl") else []
    ob = [json.loads(x) for x in open(f"{SW}/state/bridge/outbox.jsonl")][-10:] if os.path.exists(f"{SW}/state/bridge/outbox.jsonl") else []
    return dict(requests=rq, outbox=ob, notify=_j(f"{SW}/config/notify.json") or {})


def _forward():
    """Lab hypotheses observed forward (lib/learn/forward.py): pre-registered criteria and the sample so far."""
    try:
        import sys
        sys.path.insert(0, f"{SW}/lib")
        import importlib
        from learn import forward as FW
        if os.path.getmtime(FW.__file__) != getattr(FW, "_dash_mtime", None):      # this process lives for days: re-read a changed module
            FW = importlib.reload(FW); FW._dash_mtime = os.path.getmtime(FW.__file__)
        st = _j(f"{SW}/state/learn/forward.json") or {}
        return dict(at=st.get("at"), verdicts=FW.verdicts(SW))
    except Exception as e:   # noqa: BLE001
        return dict(error=f"{type(e).__name__}: {e}"[:120])


def _committee():
    """Strategy-bot committee research (state/learn/committee.json): per strategy, win rate when the bots agree / oppose."""
    c = _j(f"{SW}/state/learn/committee.json") or {}
    if not c: return {}
    keep = ("liquidation_cascade_fade", "oi_funding_squeeze", "funding_rate_contrarian_momentum", "orb_opening_range_breakout", "volatility_breakout_larry_williams")
    return dict(at=c.get("at"), proposals=c.get("proposals") or [], voices={k: v for k, v in (c.get("voices") or {}).items() if v.get("w")},
                study={k: dict(status=v.get("status"), why=v.get("why"), buckets=v.get("buckets")) for k, v in (c.get("study") or {}).items() if k in keep},
                trust={k: dict(status=v.get("status"), why=v.get("why"), is_=v.get("is_"), oos=v.get("oos"), base=v.get("base")) for k, v in (c.get("trust") or {}).items()})


def _account():
    """Whole-account replay (state/learn/account.json) + the last policy changes (state/learn/account_history.jsonl)."""
    a = _j(f"{SW}/state/learn/account.json") or {}
    if not a: return {}
    hp = f"{SW}/state/learn/account_history.jsonl"
    h = [json.loads(x) for x in open(hp).readlines()[-10:]] if os.path.exists(hp) else []
    live = set((a.get("universes") or {}).get("live") or [])
    return dict(at=_kst(a.get("at")), split=a.get("split"), capital=a.get("capital"), policy=a.get("policy"), universes=a.get("universes"), gate=a.get("gate"),
                runs=a.get("runs"), membership=a.get("membership"), search=a.get("search"), applied=a.get("applied"), mode_label=a.get("mode_label"), history=h[::-1],
                event_cap=a.get("event_cap"),
                exit_compare={k: v for k, v in (a.get("exit_compare") or {}).items() if k in live})


def judgeview():
    """Observation-only judgement: regime, strategy scores, signals, plans (state/learn/judge.json, plans.json)."""
    j = _j(f"{SW}/state/learn/judge.json") or {}; p = (_j(f"{SW}/state/learn/plans.json") or {}).get("plans") or {}
    if not j: return dict(empty=True)
    age = (time.time() - os.path.getmtime(f"{SW}/state/learn/judge.json")) / 60
    return dict(at=_kst(j.get("at")), age_min=round(age, 1), observe=j.get("observe"), note=j.get("note"), config=j.get("config"),
                regime=j.get("regime"), scores=j.get("scores") or [], signals=j.get("signals") or [], expired=j.get("expired") or [],
                post=j.get("post_event_liq_fade") or {}, plan_summary=j.get("plan_summary") or {}, mode=j.get("mode"),
                sizing=j.get("sizing"), priorities=j.get("priorities") or [], positions=j.get("positions"), exits=j.get("exits") or {}, entry_filters=j.get("entry_filters") or {}, buckets_now=j.get("buckets_now"), venues_hourly=j.get("venues_hourly"), ledger=j.get("ledger"), decay=j.get("decay") or {}, xcoins=j.get("xcoins") or {}, lab=_lab(), dossier=_dossier(), tilts=j.get("tilts") or {}, holdout_x=j.get("holdout_x") or {}, buckets_live=j.get("buckets_live") or {},
                committee_positions=j.get("committee_positions") or [], committee=_committee(), forward=_forward(),
                bridge=_bridge(), account=_account(), readiness=(_j(f"{SW}/state/learn/readiness.json") or {}).get("snapshot") or {},
                board=_j(f"{SW}/state/learn/board.json") or {},
                plans=sorted(p.values(), key=lambda x: x["created"], reverse=True)[:20])


def build():
    import sys
    if f"{SW}/lib" not in sys.path: sys.path.insert(0, f"{SW}/lib")
    from zoo import wallets as W
    bt = _j(f"{SW}/state/zoo/backtest.json") or {}; live = _j(f"{SW}/state/zoo/state.json") or {}
    gov = _j(f"{SW}/state/zoo/governance.json") or {}; sus = gov.get("suspended") or {}
    zoo = []
    for k, v in (bt.get("strategies") or {}).items():
        x = (live.get("strategies") or {}).get(k) or {}; ho = (v.get("holdout") or {}).get("lighter") or {}
        L, Hh = v["lighter"], v["hyperliquid"]
        zoo.append(dict(id=k, name=v["name"], tier=v["tier"], tier_base=v.get("tier_base", v["tier"]), demoted=v.get("demoted"), suspended=k in sus,
                        tf=v["tf"], source=v["source"], params=v["params"],
                        live=round((x.get("eq", {}).get("lighter", 1.0) - 1) * 100, 3), live_hl=round((x.get("eq", {}).get("hyperliquid", 1.0) - 1) * 100, 3),
                        live_mdd=round(x.get("mdd", 0.0) * 100, 3), live_bars=x.get("bars", 0), live_trades=x.get("trades", 0),
                        open=sum(1 for p in (x.get("pos") or {}).values() if p),
                        is_net=round((L["is"]["net"] or 0) * 100, 2), oos=round((L["oos"]["net"] or 0) * 100, 2), oos_mdd=round((L["oos"]["mdd"] or 0) * 100, 2),
                        oos_sharpe=L["oos"]["sharpe"], oos_trades=L["oos"]["trades"], oos_win=L["oos"]["win"], hl_oos=round((Hh["oos"]["net"] or 0) * 100, 2),
                        holdout=None if ho.get("net") is None else round(ho["net"] * 100, 2), holdout_mdd=None if ho.get("mdd") is None else round(ho["mdd"] * 100, 2),
                        holdout_trades=ho.get("trades"), oos_curve=v.get("oos_curve", []), is_curve=v.get("is_curve", [])[::2]))
    zoo.sort(key=lambda z: (z["tier"], -(z["oos"] or 0)))
    eng, eng_upd = engines()
    try:
        jobs = [dict(pid=l.split()[0], status=l.split()[1], label=l.split()[2]) for l in subprocess.run(["launchctl", "list"], capture_output=True, text=True, timeout=5).stdout.splitlines() if "com.swan.paper" in l]
    except Exception: jobs = []   # noqa: BLE001
    ks = _j(f"{SW}/config/killswitch.json") or {}
    return dict(now=datetime.now(KST).strftime("%Y-%m-%d %H:%M:%S KST"), paused=os.path.exists(f"{SW}/state/PAUSED"),
                killswitch={k: v for k, v in ks.items() if not k.startswith("_")},
                wallets=W.rollup(gov), zoo=zoo, venues=venues(), engines=eng, updated=dict(zoo=_kst(live.get("updated")), **{k: _kst(v) for k, v in eng_upd.items()}),
                backtest=dict(ran_at=_kst(bt.get("ran_at")), holdout_ran_at=_kst(bt.get("holdout_ran_at")), rule=bt.get("tier_rule"), costs=bt.get("costs"),
                              split=bt.get("split")),
                events=(gov.get("events") or [])[-20:], series=series(), jobs=jobs,
                latency=_safe(lambda: _j(f"{SW}/state/lab/latency.json") or {}),
                makerlag=_safe(lambda: _j(f"{SW}/state/lab/maker_lag.json") or {}),
                edrift=_safe(lambda: {k: v for k, v in (_j(f"{SW}/state/lab/edge_drift.json") or {}).items() if k != "rule"}),
                wreplay=_safe(lambda: {k: v for k, v in (_j(f"{SW}/state/lab/wallet_replay.json") or {}).items() if k != "rule"}),
                onewallet=_safe(lambda: _j(f"{SW}/state/lab/one_wallet.json")),
                brief=_safe(briefview),
                score=_safe(lambda: dict(scoreboard(W.rollup(gov), live.get("strategies") or {}, live.get("updated")), history=_score_hist())),
                now_panel=_safe(lambda: nowview(_j(f"{SW}/state/learn/judge.json") or {}, _opps())), onchain=_safe(onchain), exec=_safe(execview), learn=_safe(learnview), opp=_safe(oppview), risk=_safe(riskview), judge=_safe(judgeview), live=_safe(liveview))


# ---------------- on-chain precision view ----------------
def _jl(p):
    out = []
    if os.path.exists(p):
        for line in open(p):
            try: out.append(json.loads(line))
            except Exception: pass   # noqa: BLE001
    return out


ATTR = ("mid", "basis", "slippage", "tick", "fees", "funding", "liq_fee")


def _attrib(trades):
    """Sum of the PnL parts in USD. Trades written before 2026-10-21 have no `attrib`: their parts are rebuilt from fees,
    funding and slippage bps (counted in `est`)."""
    s = {k: 0.0 for k in ATTR}; est = 0; vol = 0.0
    for t in trades:
        a = t.get("attrib")
        if not a:
            est += 1
            sl = -(t.get("slip_in_bps", 0) + t.get("slip_out_bps", 0)) / 1e4 * t.get("notional", 0)
            a = dict(fees=-t.get("fees", 0), funding=t.get("funding", 0), slippage=sl)
            a["mid"] = t.get("pnl", 0) - sum(a.values())
        for k in ATTR: s[k] += float(a.get(k, 0) or 0)
        vol += t.get("notional", 0) + t.get("qty", 0) * t.get("exit_px", 0)
    return dict({k: round(v, 4) for k, v in s.items()}, net=round(sum(s.values()), 4), n=len(trades), est=est, volume=round(vol, 2))


def onchain():
    oc = _j(f"{SW}/state/onchain/specs.json") or {}; dp = _j(f"{SW}/state/onchain/depth.json") or {}
    V = oc.get("venues") or {}
    watch = ["BTC", "ETH", "SOL", "XRP", "DOGE", "SUI"]
    grid = []
    for c in watch:
        for v in ("lighter", "hyperliquid", "extended", "binance", "okx", "bybit"):
            sp = (V.get(v) or {}).get(c)
            if not sp: continue
            grid.append(dict(venue=v, coin=c, tick="5 유효숫자" if sp.get("tick_rule") == "hl" else sp.get("tick"), lot=sp.get("step"),
                             min=(f"${sp['min_quote']:.0f}" if sp.get("min_quote") else f"{sp.get('min_base')} {c}"),
                             taker_bp=round(sp.get("taker", 0) * 1e4, 2), maker_bp=round(sp.get("maker", 0) * 1e4, 2),
                             max_lev=sp.get("max_lev"), mmf_pct=None if sp.get("mmf") is None else round(sp["mmf"] * 100, 2),
                             liq_pct=None if sp.get("liq_fee") is None else round(sp["liq_fee"] * 100, 2),
                             vol24=round(sp.get("vol24_usd") or 0), assumed=sp.get("assumed") or []))
    rows = dp.get("rows") or []
    depth = [dict(venue=r["venue"], coin=r["coin"], mid=r["mid"], spread_bp=round(r["spread_bp"], 3), slip=r["slip_bp"],
                  depth10=round(r["depth_bid_usd"] + r["depth_ask_usd"]), basis_bp=r.get("basis_bp")) for r in rows]
    # history: basis and $1k slippage per venue:coin (KST)
    hist = {}
    p = f"{SW}/state/onchain/depth.csv"
    if os.path.exists(p):
        for r in csv.DictReader(open(p)):
            k = f"{r['venue']}:{r['coin']}"; h = hist.setdefault(k, dict(t=[], basis=[], slip1k=[], spread=[]))
            h["t"].append(_kst(r["at"]))
            for col, key in (("basis_bp", "basis"), ("slip1k_bp", "slip1k"), ("spread_bp", "spread")):
                try: h[key].append(round(float(r[col]), 3))
                except (ValueError, TypeError): h[key].append(None)
    for k, h in hist.items():
        for key in ("basis", "slip1k", "spread"):
            h[key] = h[key][-MAXPTS:]
        h["t"] = h["t"][-MAXPTS:]
    # PnL attribution per engine book (live) and the micro_scalp 29-day backtest
    attrib = []
    for eng, path in (("micro_scalp", "state/micro_scalp/trades.jsonl"), ("quant", "state/quant/trades.jsonl")):
        by = {}
        for t in _jl(f"{SW}/{path}"): by.setdefault(t["book"], []).append(t)
        for book, ts in by.items(): attrib.append(dict(engine=eng, book=book, kind="실시간", **_attrib(ts)))
    bt = {}
    for t in _jl(f"{SW}/state/micro_scalp/backtest_api_29d_side1_trades.jsonl"): bt.setdefault(t["book"], []).append(t)
    for book, ts in bt.items(): attrib.append(dict(engine="micro_scalp", book=book, kind="백테스트 29일", **_attrib(ts)))
    hs = (_j(f"{SW}/state/hedge_volume/status.json") or {}).get("books") or {}
    for n, b in hs.items():
        # audit F09: basis_usd is P&L at fill prices, so slippage is already inside it. Split it out of basis, not on top of it,
        # so the parts add up to equity - 100 (an open leg's entry slippage sits in basis until it closes).
        a = dict(mid=0.0, basis=b.get("basis_usd", 0) + b.get("slippage_usd", 0), slippage=-b.get("slippage_usd", 0), tick=0.0, fees=-b.get("fees_usd", 0),
                 funding=b.get("funding_usd", 0), liq_fee=-b.get("liq_cost", 0), rebalance=-b.get("rebalance_cost", 0))
        attrib.append(dict(engine="hedge_volume", book=n, kind="실시간", n=b.get("rotations", 0), est=0,
                           volume=round(sum((b.get("volume") or {}).values()), 2), net=round(sum(a.values()), 4),
                           **{k: round(v, 4) for k, v in a.items()}))
    # margin: open positions and their distance to liquidation at the venue's maintenance margin
    mids = {(r["venue"], r["coin"]): r["mid"] for r in rows}
    margin = []
    for eng in ("micro_scalp", "quant"):
        st = _j(f"{SW}/state/{eng}/state.json") or {}
        for n, b in (st.get("books") or {}).items():
            ps = b.get("positions") or []
            if not ps: continue
            gross = sum(p["notional"] for p in ps)
            mm = sum(((V.get(b["venue"]) or {}).get(p["coin"], {}).get("mmf") or 0) * p["notional"] for p in ps)
            dist = (b["equity"] - mm) / gross * 100 if gross else None
            for p in ps:
                margin.append(dict(engine=eng, book=n, venue=b["venue"], coin=p["coin"], side=p["side"], qty=p["qty"], entry=p["entry_px"],
                                   now=mids.get((b["venue"], p["coin"])), notional=round(p["notional"], 2), mode="교차",
                                   mmf_pct=round(((V.get(b["venue"]) or {}).get(p["coin"], {}).get("mmf") or 0) * 100, 2),
                                   liq=None, dist_pct=None if dist is None else round(dist, 2), stop=p.get("stop_ref")))
    hst = _j(f"{SW}/state/hedge_volume/state.json") or {}
    from onchain.fill import liq_price
    for n, b in (hst.get("books") or {}).items():
        p = b.get("pos")
        if not p: continue
        for v, side in (("extended", p["dir"]), ("lighter", -p["dir"])):
            mmf = (V.get(v) or {}).get(p["coin"], {}).get("mmf")
            lp = liq_price(p["px"][v], side, p["qty"], b["legs"][v], mmf) if mmf else None
            now = mids.get((v, p["coin"])) or p.get("mid_last") or p["mid_in"]
            margin.append(dict(engine="hedge_volume", book=n, venue=v, coin=p["coin"], side=side, qty=p["qty"], entry=p["px"][v], now=now,
                               notional=round(p["qty"] * now, 2), mode="다리별", mmf_pct=round((mmf or 0) * 100, 2), liq=None if lp is None else round(lp, 4),
                               dist_pct=None if lp is None else round(abs(lp / now - 1) * 100, 2), margin=round(b["legs"][v], 4)))
    # traded volume per venue per KST day (on-chain points count filled notional)
    days = {}
    def addv(day, v, x): d = days.setdefault(day, {}); d[v] = d.get(v, 0.0) + x
    for path in ("state/micro_scalp/trades.jsonl", "state/quant/trades.jsonl"):
        for t in _jl(f"{SW}/{path}"):
            addv(_kst(t["exit_at"])[:5], t.get("venue", "lighter"), t["notional"] + t["qty"] * t["exit_px"])
    for e in _jl(f"{SW}/state/hedge_volume/events.jsonl"):
        if e.get("ev") in ("open", "close", "liquidation") and e.get("qty"):
            px = e.get("px") or {}
            for v in ("extended", "lighter"):
                x = px.get(v) if isinstance(px, dict) else px
                if x: addv(_kst(e["at"])[:5], v, e["qty"] * x)
    dl = sorted(days)[-30:]
    vol_days = dict(days=dl, venues={v: [round(days[d].get(v, 0.0), 2) for d in dl] for v in sorted({v for d in days.values() for v in d})})
    return dict(specs_at=_kst(oc.get("at")), depth_at=_kst(dp.get("at")), errors=dict(oc.get("errors") or {}, **(dp.get("errors") or {})),
                grid=grid, depth=depth, hist=hist, attrib=attrib, margin=margin, vol_days=vol_days)
