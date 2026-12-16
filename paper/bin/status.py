#!/usr/bin/env python3
import os, json, csv, datetime as dt, subprocess
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))); M = f"{SW}/money"; KST = dt.timezone(dt.timedelta(hours=9))
def kst(ts):
    try: return dt.datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone(KST).strftime("%m-%d %H:%M KST")
    except Exception: return ts
def mtime(p): return dt.datetime.fromtimestamp(os.path.getmtime(p), KST).strftime("%m-%d %H:%M KST") if os.path.exists(p) else "-"
def parked(name, p, days=2):
    """Ledgers whose loop has no launchd job (compound, evidence, micro100 stopped 10-21): one line, not a live-looking scoreboard."""
    if not os.path.exists(p) or dt.datetime.now().timestamp() - os.path.getmtime(p) < days * 86400: return False
    print(f"[{name}] 중단 (마지막 갱신 {mtime(p)}, launchd 잡 없음)"); return True
print(f"=== SWAN PAPER status {dt.datetime.now(KST):%Y-%m-%d %H:%M} KST (PAPER ONLY) ===")
print("kill-switch:", ("PAUSED - " + open(f"{SW}/state/PAUSED").read().strip()) if os.path.exists(f"{SW}/state/PAUSED") else "OK (running)", "|", json.dumps({k: v for k, v in json.load(open(f"{SW}/config/killswitch.json")).items() if not k.startswith("_")}))
try:
    import sys; sys.path.insert(0, f"{SW}/lib"); from learn import health as _HL
    _h = _HL.check(SW)
    print(f"[health] {_h['status']}" + (" | " + " · ".join(_HL.text(k, _h).replace("[SWAN 점검] ", "") for k in _h["bad"]) if _h["bad"] else "") + f" | live {_h['live_age_s']}s · " + " ".join(f"{f} {x['age_s']}s" for f, x in _h["feeds"].items()))
except Exception as e: print("[health] n/a", e)
try:
    import sys; sys.path.insert(0, f"{SW}/lib"); from learn import freeze as _FZ
    _f = _FZ.state(SW); _s = json.load(open(f"{SW}/state/learn/sealed.json")) if os.path.exists(f"{SW}/state/learn/sealed.json") else {}
    print(f"[freeze] {_f['why']} | sealed holdout (2026-11-01 ->) {_s.get('status', 'no report')}" + (f" n {_s['result']['n']} ret {_s['result']['ret_pct']}% win {_s['result']['win']}" if _s.get("result") else ""))
    from learn import verdict as _VD
    _v = _VD.state(SW); _c = _v.get("criteria") or {}
    print(f"[verdict] {_v['status']} | {_v['why']}" + (f" | 기준 n>={_c['n_min']} 평균>={_c['mean_bp_min']}bp 승률>={_c['win_min']:.0%} PF>={_c['pf_min']} 연패<={_c['max_consec_losses']} (등록 {_v.get('registered')})" if _c else ""))
    _p = _VD.pace(SW); print(f"[pace] {_p['status']} | {_p.get('why', '')}")
    from learn import execcost as _EC
    _e = _EC.summary(_EC.load(), (json.load(open(f"{SW}/state/learn/ledger.json")) or {}).get("rows"), _v.get("strategy"))
    print(f"[exec_cost] 신호 시점 실측 {_e['n']}건" + (f" | 가정 왕복 {_e['assumed_rt_bp']}bp | " + " ".join(f"{k} 중앙 {x['median_rt_bp']}bp 최악 {x['worst_rt_bp']}bp" for k, x in _e["venues"].items()) if _e["n"] else " (청산 페이드 신호 대기)")
          + (f" | 재계산 평균 {_e['repriced']['mean_bp']}bp -> Lighter 실측 {_e['repriced']['mean_bp_lighter']}bp ({_e['repriced']['n']}건)" if _e.get("repriced") else ""))
    from learn import orderprog as _OP
    _o = _OP.summary(None, (json.load(open(f"{SW}/state/learn/ledger.json")) or {}).get("rows")); _vl = _o.get("vs_ledger") or {}
    print(f"[lighter_shadow] 주문 프로그램 {_o['n']}건 {_o['states']}" + (f" | 거부 {_o['rejects']}" if _o["rejects"] else "")
          + (f" | 청산 {_o['closed']}건 승률 {_o['win']:.0%} 평균 {_o['mean_bp']:+.1f}bp ${_o['pnl_usd']:+.3f} 청산경로 {_o['exits']} 진입-기준가 {_o['entry_vs_ref_bp']:+.1f}bp" if _o.get("closed") else "")
          + (f" | 장부 대비 실행 손실 {_vl['drag_bp']:+.1f}bp ({_vl['n']}건)" if _vl else "") + f" | 실주문 전환 조건 {_OP.gate(_o)['status']}: {_OP.gate(_o)['why']}")
except Exception as e: print("[freeze] n/a", e)
# compound
rows = list(csv.DictReader(open(f"{M}/compound/state/equity_log.csv"))) if os.path.exists(f"{M}/compound/state/equity_log.csv") else []
if rows and not parked("compound", f"{M}/compound/state/equity_log.csv"):
    r = rows[-1]; st = json.load(open(f"{M}/compound/state/engine_state.json")); eqs = [float(x["equity"]) for x in rows]
    print(f"[compound] equity ${float(r['equity']):,.2f} ({float(r['equity'])/10000-1:+.3%}) | lending ${float(r['lending']):,.2f} funding ${float(r['funding']):,.2f} liq ${float(r['liq']):,.2f} | pair {r['pair']} | payout events {r['payout_events']} | per-event {float(r['per_event_bps']):.3f}bp | maxDD {min(e/max(eqs[:i+1])-1 for i,e in enumerate(eqs)):.3%} | sizing {st.get('sizing_mode')} | last cycle {kst(r['time'])} (file {mtime(f'{M}/compound/state/equity_log.csv')})")
# paper signals: strategy x venue scoreboard (money/backtest/state/paper_trades_v2.jsonl)
BS = f"{M}/backtest/state"; led = f"{BS}/paper_trades_v2.jsonl"
rows = [json.loads(l) for l in open(led)] if os.path.exists(led) else []
opn = [p for p in (json.load(open(f"{BS}/open_positions.json")) if os.path.exists(f"{BS}/open_positions.json") else []) if p.get("status") == "open"]
lg = f"{BS}/signals_loop.log"; last = "-"
if os.path.exists(lg):
    for line in open(lg).readlines()[::-1]:
        if "| signal:" in line: last = kst(" ".join(line.split()[:2]).replace(" ", "T")); break
vcj = f"{BS}/venue_costs.json"; vfa = json.load(open(vcj)).get("fetched_at", "-") if os.path.exists(vcj) else "-"
print(f"[signals] last bar {last} (log {mtime(lg)}) | open {len(opn)}: " + (", ".join(f"{p['strategy']} {p['coin']} {'L' if p['side'] > 0 else 'S'}" for p in opn) or "none") + f" | venue costs {kst(vfa)} | gate: >=30 trades & net >10bp")
for strat in ("liq_fade", "oi_squeeze", "orb"):
    rr = [r for r in rows if r["strategy"] == strat]
    if not rr:
        print(f"  {strat:10s} closed 0"); continue
    g = [r["gross_bps"] for r in rr]; venues = list(rr[-1]["net_bps"]); disp = set(rr[-1].get("display_only", []))
    avg = {v: sum(r["net_bps"].get(v, 0) for r in rr) / len(rr) for v in venues}
    cells = " ".join(f"{v}{'*' if v in disp else ''} {avg[v]:+.1f}{' PASS' if len(rr) >= 30 and avg[v] > 10 else ''}" for v in sorted(venues, key=lambda v: -avg[v]))
    days = {}                                                      # coins on one day move together: the day is the independent sample
    for r in rr: days.setdefault(str(r.get("entry_bar"))[:10], []).append(r["gross_bps"])
    dw = sum(sum(v) > 0 for v in days.values())
    print(f"  {strat:10s} closed {len(rr):3d} ({sum(r.get('backfilled', False) for r in rr)} backfilled) | win {sum(x > 0 for x in g)}/{len(g)} | days {len(days)} (day win {dw}/{len(days)}) | gross {sum(g)/len(g):+.1f}bp | net bp/trade: {cells}")
print("  (* = display-only venue, no public order API)")
# related trackers (read-only)
yd = os.path.expanduser("the SWAN executor repo/var/reports/yield-dryrun/latest.json")
if os.path.exists(yd):
    y = json.load(open(yd)); age = (dt.datetime.now(KST).date() - dt.date.fromisoformat(str(y.get("date"))[:10])).days if y.get("date") else None
    print(f"[yield-dryrun] last report {y.get('date')} ({'STALE ' + str(age) + 'd, launchd job parked 10-16' if age and age > 1 else 'fresh'})")
# evidence
b = f"{M}/build/perp-router/journal/book.json"; j = f"{M}/build/perp-router/journal/decisions.jsonl"
if os.path.exists(b) and not parked("evidence", b):
    bk = json.load(open(b)); cl = bk.get("closed", []); pl = [c.get("pnl", 0) for c in cl]
    lines = open(j).read().strip().splitlines() if os.path.exists(j) else []
    lt = json.loads(lines[-1]).get("ts", "-") if lines else "-"
    print(f"[evidence] equity ${bk.get('equity',0):,.2f} | open {len(bk.get('open',[]))} closed {len(cl)} | expectancy ${ (sum(pl)/len(pl)) if pl else 0:.2f}/trade | decisions {len(lines)} | last decision {kst(str(lt))}")
try:
    out = subprocess.run(["launchctl", "list"], capture_output=True, text=True).stdout
    print("[launchd]", " | ".join(" ".join(l.split()) for l in out.splitlines() if "com.swan.paper" in l) or "no jobs")
except Exception as e: print("[launchd] n/a", e)
# all-venue PAPER book (compound_all): 4 books + per-category snapshot
CA = f"{M}/compound_all/state"
if os.path.exists(f"{CA}/books.json"):
    bk = json.load(open(f"{CA}/books.json")); rows = list(csv.DictReader(open(f"{CA}/equity_log.csv"))) if os.path.exists(f"{CA}/equity_log.csv") else []
    print(f"[compound_all] last cycle {kst(rows[-1]['time']) if rows else '-'} | 18 venues, $10k virtual each")
    for n in ("ALL", "DEX-DEX", "DEX-CEX", "CEX-CEX"):
        b = bk[n]; E = b["C"] + b["F"]; eq = [float(r["equity"]) for r in rows if r["book"] == n] or [E]
        dd = min(e / max(eq[:i + 1]) - 1 for i, e in enumerate(eq))
        print(f"  {n:8s} ${E:,.2f} ({E/10000-1:+.3%}) maxDD {dd:.3%} | pos {(b.get('pos') or {}).get('key','-')} | settles {b['n_settle']} enters {b['n_enter']} rot {b['n_rot']} exits {b['n_exit']}{' | ' + b['paused'] if b.get('paused') else ''}")
    if os.path.exists(f"{CA}/opps_latest.json"):
        s = json.load(open(f"{CA}/opps_latest.json")); q = s.get("qualifying_pairs_pre_slippage", {}); ok = sum(x["ok"] for x in s["status"])
        bad = [x["venue"] for x in s["status"] if not x["ok"]]; stt = s.get("stats", {})
        print(f"  rule: {s.get('rule','current spread')} | history candidates {stt.get('hist_candidates','-')} (no 7d history {stt.get('no_history','-')}) | pass fee-only {stt.get('pass_fee_only','-')}")
        evp = f"{CA}/events.csv"
        if os.path.exists(evp):
            for l in open(evp).read().strip().splitlines()[-4:]:
                t, n, e, k, u = (l.split(",", 4) + [""] * 5)[:5]; print(f"  event {kst(dt.datetime.fromtimestamp(int(t), dt.timezone.utc).isoformat())} {n} {e} {k} {u}")
        print(f"  venues ok {ok}/{len(s['status'])}{' FAIL ' + ','.join(bad) if bad else ''}")
        for c in ("DEX-DEX", "DEX-CEX", "CEX-CEX"):
            rs = [r for r in s["rows"] if r["category"] == c]; ps = [r for r in rs if r.get("p_ok")]; t = ps[0] if ps else None
            print(f"  {c:8s} spot pairs(fee-adj>0) {q.get(c, 0):4d} | persistent pass {len(ps)}/{len(rs)} measured | top " + (f"{t['symbol']} L {t['long_venue']} S {t['short_venue']} 7d net {t['p_net7']:.1f}% 30d net {t['p_net30']:.1f}% BE7 {t['breakeven7_h']}h" if t else "none passes"))
# multi-strategy PAPER tournament leaderboard
LB = f"{M}/tournament/state/leaderboard.json"
if os.path.exists(LB):
    lb = json.load(open(LB)); print(f"[tournament] updated {kst(dt.datetime.fromtimestamp(lb['updated'], dt.timezone.utc).isoformat())} | since {kst(dt.datetime.fromtimestamp(lb['started'], dt.timezone.utc).isoformat())} | venues {lb['venues_ok']}/{lb['venues']} | measured {lb['measured_pairs']}")
    for i, x in enumerate(lb["leaderboard"], 1):
        print(f"  #{i} {x['strategy']:8s} ${x['equity']:,.2f} ({x['ret_pct']:+.3f}%) | fund ${x['funding']:.2f} costs ${x['costs']:.2f} | sw {x['switches']} net/sw {x['net_per_switch']} | DD {x['maxdd_pct']:.2f}% | win {x['win_rate']} ({x['closed']} closed) | open {len(x['open'])}{' | ' + x['paused'] if x['paused'] else ''}")
    bt = f"{M}/tournament/state/backtest_estimate.json"
    if os.path.exists(bt):
        b = json.load(open(bt)); print("  backtest (ESTIMATE): " + " > ".join(f"{s} {m['ret_pct']:+.2f}%" for s, m in b["results"].items()))
# micro100 ($100 PAPER) + unified opportunity tracker
MI = f"{M}/micro100/state"
if os.path.exists(f"{MI}/micro100.json") and not parked("micro100", f"{MI}/micro100.json"):
    m = json.load(open(f"{MI}/micro100.json")); o = json.load(open(f"{MI}/opportunities.json"))
    print(f"[micro100] ${m['equity']:.4f} ({m['ret_pct']:+.3f}%) | pos {m['position']} deployed ${m['deployed']} | earned ${m['earned']:.4f} costs ${m['costs']:.4f} | switches {m['switches']} closed {m['closed']} | DD {m['maxdd_pct']}%{' | ' + m['paused'] if m['paused'] else ''} | updated {kst(dt.datetime.fromtimestamp(o['updated'], dt.timezone.utc).isoformat())}")
    for k, lab in (("yield_", "yield"), ("funding_taker", "funding"), ("price_gaps", "gap")):
        x = (o.get(k) or [None])[0]
        if x: print(f"  top {lab:7s} {x['name']} | net ${x['net_usd_day']:.4f}/day | exp net over {x['hold_h']}h ${x['exp_net_usd']:+.3f} after costs ${x['cost_usd']:.3f} | BE {x.get('breakeven_h')}h")
    print(f"  passing rule#1 (exp net > all costs): yield {sum(x['exp_net_usd'] > 0 for x in o['yield_'])} | funding {sum(x['exp_net_usd'] > 0 and x['ok'] for x in o['funding_taker'])} | gaps {sum(x['exp_net_usd'] > 0 for x in o['price_gaps'])} | min-notional blockers {len(o['min_notional_blockers'])}")
if os.path.exists(f"{MI}/micro100_parked.json") and not parked("micro100_parked", f"{MI}/micro100_parked.json"):
    m = json.load(open(f"{MI}/micro100_parked.json")); bs = m["best_set_now"]
    print(f"[micro100_parked] ${m['equity']:.4f} (after setup ${m['equity_after_setup']:.4f}) | parked on {'+'.join(m['venues'])} setup ${m['setup_usd']} | pos {m['position']} | earned ${m['earned']:.4f} trade costs ${m['trade_costs']:.4f} transfers ${m['transfers']} rebal {m['rebalances']} | sw {m['switches']} closed {m['closed']}{' | ' + m['paused'] if m['paused'] else ''}")
    print(f"  best set now {'+'.join(bs['venues'])}: {bs['best']} net ${bs['net_usd_day']}/day, after setup amort ${bs['net_after_setup_day']}/day, setup BE {bs['setup_breakeven_days']}d | top taker {m['top_funding_taker']} | maker {m['top_funding_maker']} | gap {m['top_gap']}")
# DEX points (BONUS ONLY, not in net profit)
try:
    import sys as _s; _s.path.insert(0, f"{SW}/lib"); from swanperp import points as _PT
    print("[points] live: " + ", ".join(f"{v} (ends {p['ends']})" for v, p in _PT.PROGRAMS.items() if p["live"]) + " | none: " + ", ".join(v for v, p in _PT.PROGRAMS.items() if not p["live"]))
    for nm, f in (("micro100_parked", f"{MI}/micro100_parked.json"), ("micro100", f"{MI}/micro100.json")):
        if os.path.exists(f) and dt.datetime.now().timestamp() - os.path.getmtime(f) < 2 * 86400: print(f"  {nm}: activity on live-points venues {json.load(open(f)).get('points_activity_bonus_only') or 'none'}")
    if os.path.exists(LB):
        for x in json.load(open(LB))["leaderboard"]:
            if x.get("points_activity_bonus_only"): print(f"  {x['strategy']}: {x['points_activity_bonus_only']}")
except Exception as e: print("[points] n/a", e)
# micro_scalp ($100 PAPER scalping, liq_fade + oi_squeeze, Lighter vs Hyperliquid books)
MS = f"{SW}/state/micro_scalp/status.json"
if os.path.exists(MS):
    try:
        s = json.load(open(MS)); bk = {b["book"]: b for b in s["books"]}; p = bk[s["primary"]]
        halts = [f"{n} " + ",".join(k for k, v in b["halts"].items() if v) for n, b in bk.items() if any(b["halts"].values())]
        flags = ("READY " if s.get("ready") else "") + ("PAUSED(global) " if s.get("paused_global") else "") + ("PAUSED(own) " if s.get("paused_own") else "")
        bt = f"{SW}/state/micro_scalp/backtest.json"; bts = ""
        if os.path.exists(bt):
            x = {b["book"]: b for b in json.load(open(bt))["books"]}[s["primary"]]; bts = f" | backtest 29d est {x['ret_pct']:+.2f}% {x['trades']}tr {x['bp_per_trade']:+.1f}bp"
        print(f"[micro_scalp] {flags}{s['primary']} ${p['equity']:.2f} ({p['ret_pct']:+.2f}%) | trades {p['trades']} | net {p['bp_per_trade']:+.1f}bp/trade PF {p['pf']} DD {p['max_dd_pct']:.2f}% | open {len(p['open'])} (ATR stop on all) | stop status: {'; '.join(halts) or 'none'} | "
              + " ".join(f"{n} ${b['equity']:.2f}/{b['trades']}tr/{b['bp_per_trade']:+.1f}bp" for n, b in bk.items() if n != s["primary"]) + f"{bts} | last bar {kst(s['last_bar'].replace(' ', 'T'))}")
        cb, ce = bk.get("lighter_crash"), (json.load(open(f"{SW}/config/crash_ev.json")) if os.path.exists(f"{SW}/config/crash_ev.json") else {})
        if cb:   # market crash-day fade book (owner 2026-11-02 auto paper entry + expectation at entry)
            a_, z_ = ce.get("all") or {}, ((ce.get("book_sizing") or {}).get("by_lev") or {}).get(str((ce.get("book") or {}).get("lev_per_trade"))) or {}
            print(f"  crash book ${cb['equity']:.2f} ({cb['ret_pct']:+.2f}%) trades {cb['trades']} {cb['bp_per_trade']:+.1f}bp/trade open {len(cb['open'])}"
                  + (f" | 5y expectation {a_.get('mean_bp'):+.1f}bp/trade win {a_.get('win', 0):.0%} p10 {a_.get('p10_bp')}bp worst {a_.get('worst_bp')}bp"
                     f" · {(ce.get('events') or {}).get('per_year')} crash events/yr · {(ce.get('book') or {}).get('lev_per_trade')}x 21 coins: CAGR {z_.get('cagr', 0):+.1%} maxDD {z_.get('max_dd', 0):.1%}" if a_ else ""))
        for w in s.get("watch", [])[:6]:
            l, q = w["liq_fade"], w["oi_squeeze"]; sd = lambda x: "L" if x > 0 else ("S" if x < 0 else "-")
            print(f"  watch {w['coin']:5s} liq_fade {l['met']}/2 prog {l['progress']:.2f} {sd(l['side'])} (z1h {w['z1h']}, OI1h {w['oi1h_pct']}%) | oi_squeeze {q['met']}/3 prog {q['progress']:.2f} {sd(q['side'])} (fundZ {w['fund_z']}, OI4h {w['oi4h_pct']}%, px4h {w['ret4h_pct']}%)" + (" SIGNAL" if l["signal"] or q["signal"] else "") + (f" | held {w['held']}" if w.get("held") else ""))
    except Exception as e: print("[micro_scalp] n/a", e)
# hedge_volume (PAPER hedge volume books per leverage: Extended points venue + Lighter hedge)
HV = f"{SW}/state/hedge_volume/status.json"
if os.path.exists(HV):
    try:
        h = json.load(open(HV))
        age_d = max((dt.datetime.now(dt.timezone.utc) - dt.datetime.fromisoformat(h["started"].replace(" ", "T"))).total_seconds() / 86400, 1.0)
        books = h.get("books") or {"x3": h["summary"]}
        print(f"[hedge_volume] universe {h.get('universe', '-')} | top gap " + (", ".join(f"{x['coin']} {x['gap_apr_pct']:+.1f}%/{x['same_pct']}%" for x in (h.get('selection') or [])[:3]) or "-") + f" | last hour {kst(h['last_hour'].replace(' ', 'T'))}")
        for n, x in books.items():
            pos = x["pos"]
            print(f"  {n:4s} ${x['equity']:.2f} ({x['ret_pct']:+.2f}%) | Extended vol ${x['volume']['extended']:,.0f} (${x['volume']['extended'] / age_d:,.0f}/day) | funding ${x['funding_usd']:+.3f} cost ${x['cost_usd']:.3f} basis ${x['basis_usd']:+.3f}"
                  + f" | rebal {x.get('rebalances', 0)} liq {x.get('liquidations', 0)} | fills {x.get('fills') or '-'} | pos " + (f"{pos['coin']} {'L Ext/S Lit' if pos['dir'] > 0 else 'S Ext/L Lit'} {pos['held_h']}h" if pos else "-")
                  + (f" | HALT {x['halts']}" if any(x['halts'].values()) else ""))
    except Exception as e: print("[hedge_volume] n/a", e)
# quant (PAPER portfolio: liq_fade + oi_squeeze 15m + ORB 5m, allocator vs equal-weight control)
QS = f"{SW}/state/quant/status.json"
if os.path.exists(QS):
    try:
        q = json.load(open(QS)); bk = {b["book"]: b for b in q["books"]}; p = bk[q["primary"]]; eq = bk.get("lighter_quant_eq")
        print(f"[quant] {q['primary']} ${p['equity']:.2f} ({p['ret_pct']:+.2f}%) trades {p['trades']} {p['bp_per_trade']:+.1f}bp/trade PF {p['pf']} DD {p['max_dd_pct']:.2f}% open {len(p['open'])}"
              + (f" | control ${eq['equity']:.2f} {eq['trades']}tr" if eq else "") + " | weights " + " ".join(f"{k} {v['weight']}" for k, v in q["allocator"].items())
              + (f" | HALT {p['halts']['drawdown']}" if p["halts"]["drawdown"] else "") + f" | last 5m {kst(q['last5'].replace(' ', 'T'))}")
    except Exception as e: print("[quant] n/a", e)
