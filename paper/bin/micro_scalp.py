#!/usr/bin/env python3
"""micro_scalp: $100 PAPER futures scalping engine. PAPER ONLY: public read-only APIs, PAPER fill simulator, no orders.

  micro_scalp.py run                 live paper loop (launchd com.swan.paper.micro_scalp): one cycle ~90s after every 15m close
  micro_scalp.py once                one live cycle, then exit
  micro_scalp.py backtest [--days 29]               same engine on the last ~30 days (Binance keeps OI history ~30 days)
  micro_scalp.py backtest --source local [--start 2026-06-14 --end 2026-10-01]  same engine on money/backtest/data/clean
  micro_scalp.py status              one-line summary per book
  micro_scalp.py watch [--fresh]     what is tracked per coin even without a signal (rule inputs, conditions met, progress)

Books: lighter_kai (primary), lighter_fixed2, hyperliquid_kai, hyperliquid_fixed2. Same signals in every book.
Files (state/micro_scalp/): state.json, status.json, trades.jsonl, skips.jsonl, equity.csv, events.log, backtest*.json
Flags: state/PAUSED (global paper kill-switch, read only here) -> no new entries; state/micro_scalp_PAUSED (written here on a
drawdown breach) -> books listed in it take no new entries until the file is removed; state/micro_scalp_READY -> gate passed
(a file and a log line, nothing else happens).
"""
from __future__ import annotations
import argparse, json, os, sys, time, traceback
import pandas as pd

SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")))
sys.path.insert(0, f"{SW}/lib")
from micro_scalp import core as C, signals as G, data as D   # noqa: E402
from learn import candles as KC                                # noqa: E402  close +25 s shares the HL minute with zoo and the judge

if C.LIVE is not False:   # belt and braces: the engine has no live path, refuse to start if anyone edits the constant
    raise SystemExit("micro_scalp is PAPER ONLY (core.LIVE must be False)")

ST = f"{SW}/state/micro_scalp"; os.makedirs(ST, exist_ok=True)
STATE, STATUS = f"{ST}/state.json", f"{ST}/status.json"
GLOBAL_PAUSED, OWN_PAUSED, READY = f"{SW}/state/PAUSED", f"{SW}/state/micro_scalp_PAUSED", f"{SW}/state/micro_scalp_READY"
LIMITS = {k: v for k, v in json.load(open(f"{SW}/config/killswitch.json")).items() if not k.startswith("_")}
BAR = pd.Timedelta("15min")
LIVE_MAX_SAME_SIDE = 1   # owner 2026-10-20: at most 1 open position per direction per book in the live paper loop


def log(msg):
    print(f"{pd.Timestamp.now('UTC'):%Y-%m-%dT%H:%M:%SZ} {msg}", flush=True)


def append_jsonl(path, rows):
    if rows:
        with open(path, "a") as f:
            for r in rows: f.write(json.dumps(r, default=str) + "\n")


def jdump(obj, path):
    tmp = path + ".tmp"; json.dump(obj, open(tmp, "w"), indent=1, default=str); os.replace(tmp, path)


# ---------------- shared bar loop pieces ----------------
def frames_from(candles: dict, oi: dict, fz: dict) -> dict:
    return G.add_crash({c: G.compute(G.build_frame(candles[c], oi[c], fz[c])) for c in candles})


CRASH_BOOKS = {"lighter_crash": (None, "시장 폭락 날 페이드"), "lighter_crash_b2": ("btc2", "시장 폭락 날 페이드 BTC 2% 변형"),
               "lighter_crash4h": ("4h", "4시간 시장 급락 롱")}


def crash_note(kind: str, d: dict, ev: dict | None, ctx: dict | None = None, title: str = "시장 폭락 날 페이드", hold: str = "1시간") -> str | None:
    """Alert text for book lighter_crash (owner 2026-11-02 "진입했을 때 예상기대값 등 수익 그리고 퀀트"): the 5-year expectation from
    config/crash_ev.json (published by lib/lab/crash_ev.py) next to this entry or exit. kind 'open' (d = position) or 'close' (d = trade). Past results, not a promise."""
    src = (ev or {}) if d["coin"] in D.COINS or not (ev or {}).get("extended") else ev["extended"]   # extended coins: their own 5 years
    a = src.get("all") or {}; c = (src.get("by_coin") or {}).get(d["coin"]) or {}
    tag = "" if src is ev else "확장 코인 "
    if kind == "open":
        n = d["notional"]; usd = lambda bp: f"${n * bp / 1e4:+.2f}" if bp is not None else "-"
        z, b1 = (ctx or {}).get(d["coin"], (None, None))
        return (f"[SWAN 모의 자동진입] {title} · {d['coin']} 롱 ${n:.2f} @{d['entry_px']:g} · {hold} 뒤 시간 청산, 손절 없음"
                + (f"\n신호: {d['coin']} 1시간 z {z:.1f} · BTC 1시간 {b1 * 100:+.2f}%" if z is not None and b1 is not None else "")
                + (f"\n기대값 ({tag}5년 {a.get('n')}건): 거래당 {a.get('mean_bp'):+.1f}bp = {usd(a.get('mean_bp'))} · 승률 {a.get('win', 0):.0%} · 중앙 {a.get('median_bp'):+.1f}bp"
                   f"\n위험: 하위 10% {a.get('p10_bp')}bp ({usd(a.get('p10_bp'))}) · 하위 5% {a.get('p5_bp')}bp ({usd(a.get('p5_bp'))}) · 최악 {a.get('worst_bp')}bp ({usd(a.get('worst_bp'))})"
                   f"\nPF {a.get('pf')} · t {a.get('t_stat')}" if a else "\n기대값: config/crash_ev.json 없음 (lab.crash_ev.run + publish)")
                + (f"\n{d['coin']} 5년: {c.get('n')}건 평균 {c.get('mean_bp'):+.1f}bp 승률 {c.get('win', 0):.0%}" if c.get("n") else ""))
    return (f"[SWAN 모의 청산] {title} · {d['coin']} {d['net_bp']:+.1f}bp ${d['pnl']:+.2f} ({d['exit_reason']})"
            + (f" · 5년 거래당 기대 {a.get('mean_bp'):+.1f}bp (중앙 {a.get('median_bp'):+.1f}bp)" if a else "")
            + f" · 장부 현금 ${d['cash_after']:.2f}")


def _notify(texts: list) -> None:
    """Phone alerts through learn.notify (config/notify.json), on a thread: a slow send never holds the next entry."""
    if not texts: return
    import threading
    def go():
        try:
            from learn import notify as N
            N.send([dict(kind="milestone", text=t) for t in texts], SW)
        except Exception as e: log(f"notify failed: {type(e).__name__}")   # noqa: BLE001
    threading.Thread(target=go, daemon=True, name="crash_notify").start()


def _crash_ev(variant: str | None = None) -> dict | None:
    try: e = json.load(open(f"{SW}/config/crash_ev.json"))
    except Exception: return None   # noqa: BLE001
    return e if variant is None else ((e.get("variants") or {}).get(variant))


def crash_alerts(kind: str, items: list, ctx: dict | None = None) -> list:
    """Alert texts for the crash books' new positions (kind 'open') or closed trades ('close'), each with its own rule's 5 years.
    A coin both books took on the same bar is told once (the registered book's line): the variant speaks only for its extra days."""
    main = {(x["coin"], str(x.get("signal_bar"))) for x in items if x["book"] == "lighter_crash"}
    out = []
    for x in items:
        if x["book"] not in CRASH_BOOKS: continue
        if x["book"] != "lighter_crash" and (x["coin"], str(x.get("signal_bar"))) in main: continue
        v, title = CRASH_BOOKS[x["book"]]
        out.append(crash_note(kind, x, _crash_ev(v), ctx if v != "4h" else None, title, "4시간" if v == "4h" else "1시간"))
    return [t for t in out if t]


def crash_x_coins() -> list:
    """Extended coins the crash book also trades: learn.xcoins.COINS under its Lighter cost ceiling (lab.crash_ev: 5 years 486
    trades +108.3 bp on these coins, out of sample for a rule set on the base coins). Their candles come from the xcoins live
    cache the learn job refreshes every bar (no extra HL weight at close +25 s)."""
    try:
        from learn import xcoins as XC
        return [c for c in XC.COINS if c not in D.COINS and (lambda s: s is not None and 2 * s * 1e4 <= XC.MAX_RT_COST_BP)(XC.cost_side(c))]
    except Exception: return []   # noqa: BLE001


def x_frames(latest, btc_close: pd.Series, coins: list, wait_s: float = 95.0, now_fn=None, sleep=time.sleep, path=None) -> dict:
    """Crash-only frames for the extended coins at bar `latest`: closed 15m bars from state/xcoins/live_cache.pkl, waited for
    (up to close + wait_s) until the cache holds `latest`; z1h, btc_1h, crash, atr, liq = sqz = 0. {} when the cache never
    catches up (the extended coins then skip this bar's entries; a held one exits a bar later)."""
    now_fn = now_fn or (lambda: pd.Timestamp.now("UTC")); path = path or f"{SW}/state/xcoins/live_cache.pkl"
    for _ in range(int(wait_s // 5) + 2):              # bounded by count too, whatever the clock says
        try: k = (pd.read_pickle(path) or {}).get("k") or {}
        except Exception: k = {}   # noqa: BLE001
        k = {c: d[d.index + BAR <= now_fn()] for c, d in k.items() if c in coins and d is not None and len(d)}
        if k and all(latest in d.index for d in k.values()) or (now_fn() - (latest + BAR)).total_seconds() >= wait_s: break
        sleep(5)
    out, br = {}, btc_close.pct_change(4)
    for c, d in k.items():
        if latest not in d.index or len(d) < 600: continue
        f = d[["open", "high", "low", "close"]].astype(float).copy(); cl = f.close
        f["z1h"] = cl.pct_change(4) / (cl.pct_change().rolling(2880, min_periods=500).std() * 2)
        tr = pd.concat([f.high - f.low, (f.high - cl.shift()).abs(), (f.low - cl.shift()).abs()], axis=1).max(axis=1)
        f["atr"] = tr.rolling(14).mean(); f["btc_1h"] = br.reindex(f.index); f["liq"] = 0; f["sqz"] = 0
        f["crash"] = ((f.z1h < -G.CRASH["k"]) & (f.btc_1h < -G.CRASH["btc"])).astype(int)
        f["crash_b2"] = ((f.z1h < -G.CRASH_B2["k"]) & (f.btc_1h < -G.CRASH_B2["btc"])).astype(int)
        G.crash4h(f, btc_close)
        out[c] = f
    return out


def bar_inputs(frames: dict, ts, events: dict | None = None):
    """events: filled with {coin: liquidation event} for liq_fade signals at this bar (when a dict is passed)."""
    bars, sigs, atr = {}, {}, {}
    for c, f in frames.items():
        if ts not in f.index: continue
        r = f.loc[ts]
        bars[c] = dict(open=float(r.open), high=float(r.high), low=float(r.low), close=float(r.close))
        s = G.bar_signals(r)
        if s: sigs[c] = s
        if events is not None and r.get("liq"): events[c] = G.liq_event(r, c, ts)
        if pd.notna(r.atr) and r.close > 0: atr[c] = float(r.atr / r.close)
    return bars, sigs, atr


def gate_files(eng, quiet=False):
    g = C.gate(eng.books[C.PRIMARY])
    if g["passed"] and not os.path.exists(READY):
        jdump(dict(at=str(pd.Timestamp.now("UTC")), book=C.PRIMARY, gate=g, note="PAPER gate passed. Nothing switches to live."), READY)
        log(f"GATE PASSED {C.PRIMARY}: {g} -> wrote {READY} (paper only, no live switch)")
    return g


# ---------------- live ----------------
class Live:
    def __init__(self):
        st = json.load(open(STATE)) if os.path.exists(STATE) else {}
        self.specs = (st.get("specs") if "mmf" in str(st.get("specs")) else None) or D.market_specs()
        self.specs_at = (st.get("specs_at") if "mmf" in str(st.get("specs")) else None) or str(pd.Timestamp.now("UTC"))
        self.fallback = st.get("slip_fallback") or D.slip_table(self.specs)
        self.last_bar = pd.Timestamp(st["last_bar"]) if st.get("last_bar") else None
        self.started = st.get("started") or str(pd.Timestamp.now("UTC"))
        self.eng = C.Engine(self.specs, D.FEES, self.slip, books=st.get("books"), max_same_side=LIVE_MAX_SAME_SIDE,
                             basis=lambda v, c: D.basis(v, c, self.specs))
        self.fz_cache = {}
        self.xc = crash_x_coins()   # extended coins for the crash book only

    def slip(self, venue, coin, side, notional):
        try:
            r = D.book_slip_bps(venue, self.specs[venue][coin]["key"], side, notional)
            if r: return r[0]
        except Exception as e:  # noqa: BLE001
            log(f"book {venue} {coin} failed: {type(e).__name__}: {e}")
        return self.fallback.get(venue, {}).get(coin)

    def fz(self, coin):
        hr = pd.Timestamp.now("UTC").floor("h")
        if self.fz_cache.get(coin, (None,))[0] != hr:
            pts = D.hl_funding(coin, int((pd.Timestamp.now("UTC") - pd.Timedelta(days=62)).timestamp() * 1000))
            self.fz_cache[coin] = (hr, G.funding_z(pts)); time.sleep(0.3)
        return self.fz_cache[coin][1]

    def cycle(self):
        now = pd.Timestamp.now("UTC")
        if pd.Timestamp(self.specs_at) < now - pd.Timedelta(days=1) or set(self.xc) - set(self.specs.get("lighter", {})):
            self.specs, self.specs_at = D.market_specs(list(D.COINS) + self.xc), str(now); self.eng.specs = self.specs
            self.fallback = D.slip_table(self.specs) or self.fallback
        end = int(now.timestamp() * 1000); start = end - 40 * 86400000
        candles, oi, fz = {}, {}, {}
        for c in D.COINS:
            try:
                candles[c] = KC.get(c, "15m", 40); oi[c] = D.binance_oi_recent(c, 40); fz[c] = self.fz(c)   # topped up: ~20 weight, not ~84
            except Exception as e:  # noqa: BLE001  one coin failing must not stop the others
                log(f"data {c} failed: {type(e).__name__}: {e}"); candles.pop(c, None); oi.pop(c, None)
            time.sleep(0.3)   # spread HL requests (SWAN engine and the signals loop share this IP)
        if not candles: log("no data this cycle"); return
        frames = frames_from(candles, oi, fz)
        latest = max(f.index[-1] for f in frames.values())
        if self.last_bar is not None and latest <= self.last_bar:
            log(f"no new closed bar (last {self.last_bar})"); return
        rebuild = lambda c: G.compute(G.build_frame(candles[c], oi[c], fz[c]))
        self.ctx = {c: (float(f.loc[latest, "z1h"]), float(f.loc[latest, "btc_1h"])) for c, f in frames.items()
                    if latest in f.index and "btc_1h" in f and pd.notna(f.loc[latest, "z1h"]) and pd.notna(f.loc[latest, "btc_1h"])}
        # a coin whose rule is half met but whose close OI Binance has not published yet (SOL/XRP ~18 s, ETH/SUI ~70 s, BTC/DOGE
        # ~150-165 s after the close) is judged after it comes in; every other coin enters now (1 min of entry lag ~ -8 bp a fade)
        late = {c for c, f in frames.items() if self.last_bar is not None and latest in f.index and G.oi_pending(oi.get(c), f.loc[latest], latest + BAR)}
        todo = sorted({t for f in frames.values() for t in f.index if self.last_bar is None or t > self.last_bar})
        if self.last_bar is None: todo = [latest]
        if len(todo) > 1: log(f"catching up {len(todo) - 1} missed bar(s): exits only, no entries from stale signals")
        fund_cache = None; pending = []
        for ts in todo:
            ev = {}; bars, sigs, atr = bar_inputs(frames, ts, ev)
            fund = None
            if (ts + BAR).minute == 0:
                if fund_cache is None:
                    try: fund_cache = D.funding_now(self.specs)
                    except Exception as e: log(f"funding fetch failed: {e}"); fund_cache = {}   # noqa: BLE001
                fund = fund_cache
            now_sigs = {c: [s for s in x if c not in late or s[0] in G.NO_OI] for c, x in sigs.items()} if ts == latest else {}   # crash: no OI
            pending = self.eng.on_bar(ts, bars, now_sigs, fund, atr, events=ev)
            for m in self.eng.kill_check(LIMITS): log("KILL " + m)
        self.last_bar = latest
        hard = self.own_paused()
        self.enter(pending, hard)
        if late:   # their exits and marks ran above; now only their entries, on the close's OI (bounded wait)
            sub = {c: frames[c] for c in late}
            G.wait_oi(sub, oi, latest, rebuild, lambda c: D.binance_oi_recent(c, 40), time.sleep, lambda: pd.Timestamp.now("UTC"), log)
            frames.update(sub); G.add_crash({c: f for c, f in frames.items() if c in oi}); ev = {}; _, s2, a2 = bar_inputs(sub, latest, ev)
            s2 = {c: [s for s in x if not s[0] in G.NO_OI] for c, x in s2.items()}; s2 = {c: x for c, x in s2.items() if x}   # crash went in above
            if s2:
                p2 = self.eng.on_bar(latest, {}, s2, None, a2, events=ev)   # no bars: no exit or mark runs twice, entries only
                self.enter(p2, hard); pending = pending + p2
        if self.xc and "BTC" in frames:   # crash book on the extended coins, after every base entry (their cache may land later)
            xf = x_frames(latest, frames["BTC"].close, self.xc)
            if xf:
                ev = {}; bx, sx, ax = bar_inputs(xf, latest, ev)
                sx = {c: [s for s in v if s[0] in G.NO_OI] for c, v in sx.items()}; sx = {c: v for c, v in sx.items() if v}
                px = self.eng.on_bar(latest, bx, sx, fund_cache if (latest + BAR).minute == 0 else None, ax)   # their exits, marks, entries
                self.ctx.update({c: (float(f.loc[latest, "z1h"]), float(f.loc[latest, "btc_1h"])) for c, f in xf.items()
                                 if pd.notna(f.loc[latest, "z1h"]) and pd.notna(f.loc[latest, "btc_1h"])})
                self.enter(px, hard); pending = pending + px
            elif self.xc: log(f"xcoins cache not at {latest}: extended crash entries skipped this bar")
        # the watch rows record every coin on its close OI: settle the rest now (no trading waits on this)
        base = {c: f for c, f in frames.items() if c in oi}
        G.wait_oi(base, oi, latest, rebuild, lambda c: D.binance_oi_recent(c, 40), time.sleep, lambda: pd.Timestamp.now("UTC"),
                  lambda m: None, need=lambda o, row, close: not (o is not None and len(o) and o.index.max() >= close))
        frames.update(base); G.add_crash(base)
        self.persist(frames, pending)

    def enter(self, pending, hard):
        if pending:
            ref = {}
            for c in {e["coin"] for e in pending}:   # HL mid; one retry, then Lighter's mid (2026-10-30 00:31: an HL 429 skipped
                for venue, key in (("hyperliquid", c), ("hyperliquid", c), ("lighter", (self.specs.get("lighter", {}).get(c) or {}).get("key"))):
                    try:                                   # liq_fade ETH in all 5 books as no_price_or_atr)
                        r = D.book_slip_bps(venue, key, 1, 10.0) if key is not None else None; ref[c] = r[1] if r else None
                    except Exception as e:  # noqa: BLE001
                        log(f"{venue} mid {c} failed: {e}"); ref[c] = None; time.sleep(1)
                    if ref[c]:
                        if venue != "hyperliquid": log(f"ref {c} from {venue} mid (HL mid unavailable)")
                        break
            before = {id(p) for b in self.eng.books.values() for p in b["positions"]}
            self.eng.execute(pending, ref, pd.Timestamp.now("UTC"), paused_global=os.path.exists(GLOBAL_PAUSED), hard_paused=hard)
            new_crash = [dict(p, book=n) for n in CRASH_BOOKS for p in self.eng.books.get(n, {}).get("positions", []) if id(p) not in before]
            if new_crash:
                _notify(crash_alerts("open", new_crash, getattr(self, "ctx", None)))
                for p in new_crash: log(f"CRASH ENTRY {p['book']} {p['coin']} ${p['notional']:.2f} @{p['entry_px']:g}")
            started = set()
            for b in self.eng.books.values():                      # post-entry marks once per liquidation event
                for p in b["positions"]:
                    ev_ = p.get("event") or {}
                    if id(p) not in before and ev_.get("event_id") and ev_["event_id"] not in started:
                        started.add(ev_["event_id"]); D.sample_after(ev_, p["coin"], p["side"], f"{ST}/post_event.jsonl")

    def own_paused(self):
        hard = set(json.load(open(OWN_PAUSED)).get("books", [])) if os.path.exists(OWN_PAUSED) else set()
        if not os.path.exists(OWN_PAUSED):   # the file was removed: resume books halted by drawdown
            for b in self.eng.books.values():
                if b["halt_mdd"]: log(f"{b['name']}: {OWN_PAUSED} removed, resuming"); b["halt_mdd"] = None; b["mtm_peak"] = b["equity"]
        mdd = [n for n, b in self.eng.books.items() if b["halt_mdd"]]
        if mdd and set(mdd) - hard:
            jdump(dict(at=str(pd.Timestamp.now("UTC")), books=sorted(set(mdd) | hard),
                       reasons={n: self.eng.books[n]["halt_mdd"] for n in mdd}, resume=f"rm {OWN_PAUSED}"), OWN_PAUSED)
            hard = set(mdd) | hard
        return hard

    def persist(self, frames, pending):
        e = self.eng; e.trades = C.new_trades(f"{ST}/trades.jsonl", e.trades)   # crash-retry between log and state: log once
        append_jsonl(f"{ST}/trades.jsonl", e.trades); append_jsonl(f"{ST}/skips.jsonl", e.skips)
        for t in e.trades: log(f"CLOSE {t['book']} {t['strategy']} {t['coin']} {'L' if t['side'] > 0 else 'S'} {t['exit_reason']} net {t['net_bp']:+.1f}bp ${t['pnl']:+.4f} cash ${t['cash_after']:.4f}")
        cz = [t for t in e.trades if t["book"] in CRASH_BOOKS]
        if cz: _notify(crash_alerts("close", cz))
        for s in e.skips: log(f"SKIP {s['book']} {s['strategy']} {s['coin']} {s['reason']}" + (f" (notional ${s.get('notional')}, min ${s.get('min_quote')})" if s["reason"] == "min_notional" else ""))
        if e.events:
            with open(f"{ST}/events.log", "a") as f:
                for m in e.events: f.write(f"{pd.Timestamp.now('UTC')} {m}\n")
        new = not os.path.exists(f"{ST}/equity.csv")
        with open(f"{ST}/equity.csv", "a") as f:
            if new: f.write("bar,book,equity,cash,open\n")
            for b in e.books.values(): f.write(f"{self.last_bar},{b['name']},{b['equity']:.6f},{b['cash']:.6f},{len(b['positions'])}\n")
        e.trades, e.skips, e.events = [], [], []
        jdump(dict(started=self.started, last_bar=str(self.last_bar), specs=self.specs, specs_at=self.specs_at,
                   slip_fallback=self.fallback, books=e.books), STATE)
        g = gate_files(e)
        sig_now = {c: G.bar_signals(f.iloc[-1]) for c, f in frames.items() if G.bar_signals(f.iloc[-1])}
        watch = watch_list({c: f for c, f in frames.items() if c in D.COINS}, e)   # extended coins (crash book) stay out of watch.csv
        new = not os.path.exists(f"{ST}/watch.csv")
        with open(f"{ST}/watch.csv", "a") as f:
            if new: f.write("bar,coin,close,atr_pct,z1h,oi1h_pct,oi4h_pct,fund_z,ret4h_pct,liq_progress,liq_met,sqz_progress,sqz_met,liq,sqz\n")
            for w in watch:
                f.write(",".join(str(x) for x in (w["bar"], w["coin"], w["close"], w["atr_pct"], w["z1h"], w["oi1h_pct"], w["oi4h_pct"], w["fund_z"],
                                                  w["ret4h_pct"], w["liq_fade"]["progress"], w["liq_fade"]["met"], w["oi_squeeze"]["progress"],
                                                  w["oi_squeeze"]["met"], w["liq_fade"]["signal"], w["oi_squeeze"]["signal"])) + "\n")
        jdump(dict(updated=str(pd.Timestamp.now("UTC")), started=self.started, last_bar=str(self.last_bar), live=C.LIVE,
                   primary=C.PRIMARY, gate_rule=C.GATE, gate_primary=g, ready=os.path.exists(READY),
                   paused_global=os.path.exists(GLOBAL_PAUSED), paused_own=os.path.exists(OWN_PAUSED),
                   params=dict(sl_atr=C.SL_ATR, tp_atr=C.TP_ATR, max_lev=C.MAX_LEV, streak_stop=C.STREAK_STOP, strats=C.STRATS,
                               max_same_side=LIVE_MAX_SAME_SIDE),
                   signals_last_bar=sig_now, watch=watch, books=[e.summary(b) for b in e.books.values()]), STATUS)
        p = e.summary(e.books[C.PRIMARY])
        log(f"bar {self.last_bar} | {C.PRIMARY} ${p['equity']:.4f} trades {p['trades']} bp/trade {p['bp_per_trade']:+.1f} open {len(p['open'])} | signals {sig_now or '-'}")


def watch_list(frames, eng=None):
    """Per coin at its last closed bar: rule inputs, conditions met, progress, and what each book holds in that coin."""
    out = []
    for c, f in frames.items():
        w = G.watch_row(f.iloc[-1]); w.update(coin=c, bar=str(f.index[-1]))
        if eng is not None:
            w["held"] = {n: [f"{p['strategy']} {'L' if p['side'] > 0 else 'S'}" for p in b["positions"] if p["coin"] == c]
                         for n, b in eng.books.items() if any(p["coin"] == c for p in b["positions"])}
        out.append(w)
    return sorted(out, key=lambda w: -max(w["liq_fade"]["progress"], w["oi_squeeze"]["progress"]))


def print_watch(watch, updated=None):
    print(f"micro_scalp watch list{' (' + updated + ')' if updated else ''}: progress 1.00 = rule fires; side = direction it would take")
    print(f"  {'coin':5s} {'close':>11s} {'ATR%':>6s} | liq_fade: {'z1h':>6s} {'OI1h%':>7s} met prog side | oi_squeeze: {'fundZ':>6s} {'OI4h%':>7s} {'px4h%':>7s} met prog side | held")
    sd = lambda s: "L" if s > 0 else ("S" if s < 0 else "-")
    nz = lambda x, fmt: format(x, fmt) if x is not None else "n/a"
    for w in watch:
        l, q = w["liq_fade"], w["oi_squeeze"]
        print(f"  {w['coin']:5s} {nz(w['close'], '>11g')} {nz(w['atr_pct'], '>6.3f')} | {'':10s}{nz(w['z1h'], '>6.2f')} {nz(w['oi1h_pct'], '>+7.2f')} {l['met']}/2 {l['progress']:.2f} {sd(l['side'])}{' SIGNAL' if l['signal'] else ''}"
              f"    | {'':12s}{nz(w['fund_z'], '>6.2f')} {nz(w['oi4h_pct'], '>+7.2f')} {nz(w['ret4h_pct'], '>+7.2f')} {q['met']}/3 {q['progress']:.2f} {sd(q['side'])}{' SIGNAL' if q['signal'] else ''}"
              f"   | {w.get('held') or '-'}")
    print("  rules: liq_fade |z1h| >= 4 AND OI1h < -2%  ->  fade the move | oi_squeeze |fundZ| > 1 AND OI4h > +3% AND 4h price against the crowd")


def watch_fresh():
    """Fetch now (public APIs only) and print, without touching the engine state."""
    now = pd.Timestamp.now("UTC"); end = int(now.timestamp() * 1000); candles, oi, fz = {}, {}, {}
    for c in D.COINS:
        candles[c] = D.hl_candles(c, end - 40 * 86400000, end); oi[c] = D.binance_oi_recent(c, 40)
        fz[c] = G.funding_z(D.hl_funding(c, int((now - pd.Timedelta(days=62)).timestamp() * 1000))); time.sleep(0.3)
    print_watch(watch_list(frames_from(candles, oi, fz)), f"fetched {now:%Y-%m-%d %H:%M} UTC")


def run_loop():
    live = Live(); log(f"micro_scalp PAPER loop start (LIVE={C.LIVE}, max same-side {LIVE_MAX_SAME_SIDE}), last bar {live.last_bar}")
    while True:
        try:
            live.cycle()
        except Exception:  # noqa: BLE001  keep the loop alive; launchd KeepAlive covers hard crashes
            log("cycle error\n" + traceback.format_exc())
        now = pd.Timestamp.now("UTC")
        nxt = now.floor("15min") + BAR + pd.Timedelta(seconds=25)   # HL candles are final at once; a late Binance OI is waited per coin
        time.sleep(max(30.0, (nxt - now).total_seconds()))


# ---------------- backtest ----------------
def load_api(days):
    """Fetch once, reuse for 6h (state/micro_scalp/bt_cache_<days>d.pkl) so backtest variants do not re-hit the APIs."""
    cache = f"{ST}/bt_cache_{days}d.pkl"
    if os.path.exists(cache) and time.time() - os.path.getmtime(cache) < 6 * 3600:
        return pd.read_pickle(cache)
    out = _load_api(days); pd.to_pickle(out, cache); return out


def _load_api(days):
    now = pd.Timestamp.now("UTC"); end = int(now.timestamp() * 1000)
    win_start = now.floor("15min") - pd.Timedelta(days=days)
    candles, oi, fz, fund = {}, {}, {}, {"hyperliquid": {}, "lighter": {}}
    specs = D.market_specs(); lm = {c: sp["key"] for c, sp in specs["lighter"].items()}
    for c in D.COINS:
        candles[c] = D.hl_candles(c, end - 52 * 86400000, end)
        oi[c] = D.binance_oi(c, int(win_start.timestamp() * 1000) - 6 * 3600000, end)
        hf = D.hl_funding(c, int((win_start - pd.Timedelta(days=62)).timestamp() * 1000))
        fz[c] = G.funding_z(hf); fund["hyperliquid"][c] = hf
        if c in lm: fund["lighter"][c] = D.lighter_funding(lm[c], int(win_start.timestamp()) - 7200, int(now.timestamp()))
        time.sleep(0.4)
    src = dict(price="Hyperliquid 15m candles", oi="Binance openInterestHist 15m (HL has no OI history)",
               funding_signal="Hyperliquid fundingHistory", funding_hl="Hyperliquid fundingHistory", funding_lighter="Lighter /fundings 1h")
    return candles, oi, fz, fund, specs, win_start, src


def load_local(start, end):
    clean = f"{SW}/money/backtest/data/clean"
    candles, oi, fz, fund = {}, {}, {}, {"hyperliquid": {}, "lighter": {}}
    for c in D.COINS:
        k = pd.read_pickle(f"{clean}/{c}_5m.pkl")
        k = k[(k.index >= pd.Timestamp(start, tz="UTC") - pd.Timedelta(days=40)) & (k.index < pd.Timestamp(end, tz="UTC"))]
        k15 = k.resample("15min", label="left", closed="left").agg(dict(open="first", high="max", low="min", close="last")).dropna()
        candles[c] = k15
        o = k.oi.dropna(); o.index = o.index + pd.Timedelta("5min")   # 5m metric known at the end of its 5m bar (no look-ahead)
        oi[c] = o
        hf = pd.read_pickle(f"{clean}/{c}_hlfund.pkl").fundingRate.astype(float)
        fz[c] = G.funding_z(hf); fund["hyperliquid"][c] = hf; fund["lighter"][c] = hf   # Lighter has no history this far back: HL proxy
    specs = D.market_specs()
    src = dict(price="Binance USDT-M 5m -> 15m (money/backtest/data/clean, same as the 2026-10-12 report)", oi="Binance OI metrics 5m",
               funding_signal="Hyperliquid fundingHistory", funding_hl="Hyperliquid fundingHistory",
               funding_lighter="PROXY: Hyperliquid funding (Lighter history only ~31 days)")
    return candles, oi, fz, fund, specs, pd.Timestamp(start, tz="UTC"), src


def backtest(a):
    if a.source == "local":
        candles, oi, fz, fund, specs, win_start, src = load_local(a.start, a.end); tag = f"local_{a.start}_{a.end}"
    else:
        candles, oi, fz, fund, specs, win_start, src = load_api(a.days); tag = f"api_{a.days}d"
    if a.no_kill: tag += "_nokill"
    if a.max_same_side is not None: tag += f"_side{a.max_same_side}"
    slips = D.slip_table(specs)
    eng = C.Engine(specs, D.FEES, lambda v, c, s, n: slips.get(v, {}).get(c, 2.0), max_same_side=a.max_same_side)
    frames = frames_from(candles, oi, fz)
    idx = sorted({t for f in frames.values() for t in f.index if t >= win_start})
    pending = []; n_sig = {"liq_fade": 0, "oi_squeeze": 0}
    for ts in idx:
        if pending:
            ref = {c: float(frames[c].loc[ts, "open"]) for c in {e["coin"] for e in pending} if ts in frames[c].index}
            eng.execute(pending, ref, ts, hard_paused={n for n, b in eng.books.items() if b["halt_mdd"]})
        ev = {}; bars, sigs, atr = bar_inputs(frames, ts, ev)
        for ss in sigs.values():
            for s, _ in ss: n_sig[s] += 1
        hour = ts + G.BAR
        fnd = None
        if hour.minute == 0:
            fnd = {v: {c: float(s.get(hour, 0.0)) for c, s in fund[v].items()} for v in fund}
        pending = eng.on_bar(ts, bars, sigs, fnd, atr, events=ev)
        if not a.no_kill: eng.kill_check(LIMITS)
    for b in eng.books.values():   # close what is still open at the last close, so every book is flat for the comparison
        for p in list(b["positions"]):
            last = frames[p["coin"]].iloc[-1]
            eng._close(b, p, idx[-1], float(last.close), "backtest_end", slips.get(b["venue"], {}).get(p["coin"], 2.0))
    res = dict(ran_at=str(pd.Timestamp.now("UTC")), tag=tag, window=[str(idx[0]), str(idx[-1])], bars=len(idx), sources=src,
               slippage_bps_at_200usd=slips, slippage_note="measured once from the live books when the backtest ran", signals=n_sig,
               params=dict(sl_atr=C.SL_ATR, tp_atr=C.TP_ATR, max_lev=C.MAX_LEV, streak_stop=C.STREAK_STOP, strats=C.STRATS, gate=C.GATE),
               books=[eng.summary(b) for b in eng.books.values()],
               by_strategy=_by_strategy(eng.trades), events=eng.events[-40:])
    jdump(res, f"{ST}/backtest_{tag}.json")
    res["kill_switch"] = "OFF (diagnostic: signal edge without the -2%/day and -5% drawdown stops)" if a.no_kill else "ON (config/killswitch.json)"
    res["max_same_side"] = a.max_same_side
    if a.source != "local" and not a.no_kill and a.max_same_side is None: jdump(res, f"{ST}/backtest.json")
    with open(f"{ST}/backtest_{tag}_trades.jsonl", "w") as f:
        for t in eng.trades: f.write(json.dumps(t, default=str) + "\n")
    print(f"kill-switch {res['kill_switch']} | same-direction open positions per book: {a.max_same_side or 'no limit'}")
    print(f"BACKTEST ({tag}) {res['window'][0]} .. {res['window'][1]} | {len(idx)} bars | signal bars {n_sig}")
    print(f"sources: {src}")
    print(f"slippage bps @ $200 (live books now): {slips}")
    _table(res["books"])
    for k, v in res["by_strategy"].items(): print(f"  {k}: {v}")
    live = json.load(open(STATUS)) if os.path.exists(STATUS) else None
    if live:
        print(f"LIVE PAPER (since {live['started']}, last bar {live['last_bar']}):"); _table(live["books"])
    else:
        print("LIVE PAPER: no live state yet")


def _by_strategy(trades):
    out = {}
    for t in trades:
        k = f"{t['book']}/{t['strategy']}"; o = out.setdefault(k, dict(n=0, wins=0, sum_bp=0.0))
        o["n"] += 1; o["wins"] += t["pnl"] > 0; o["sum_bp"] += t["net_bp"]
    return {k: dict(n=v["n"], win=round(v["wins"] / v["n"], 3), bp_per_trade=round(v["sum_bp"] / v["n"], 2)) for k, v in sorted(out.items())}


def _table(books):
    print(f"  {'book':20s} {'equity':>9s} {'ret':>8s} {'n':>4s} {'win':>6s} {'bp/tr':>7s} {'PF':>6s} {'DD%':>6s} {'$/tr':>8s} {'fees':>7s} {'fund':>7s} gate  unfilled")
    for b in books:
        g = b["gate"]
        print(f"  {b['book']:20s} {b['equity']:9.3f} {b['ret_pct']:+7.2f}% {b['trades']:4d} {(b['win_rate'] or 0):6.1%} {b['bp_per_trade']:+7.1f} {str(b['pf']):>6s} "
              f"{b['max_dd_pct']:6.2f} {(b['usd_per_trade'] or 0):+8.4f} {b['fees']:7.3f} {b['funding']:+7.3f} {'PASS' if g['passed'] else 'no  '}  {b['unfilled'] or '-'}")
        if b["expectancy_by_risk_tier"]: print(f"  {'':20s} by risk tier: {b['expectancy_by_risk_tier']}")


def status():
    if not os.path.exists(STATUS): print("micro_scalp: no state yet"); return
    s = json.load(open(STATUS)); _table(s["books"])


def main():
    ap = argparse.ArgumentParser(); sp = ap.add_subparsers(dest="cmd", required=True)
    sp.add_parser("run"); sp.add_parser("once"); sp.add_parser("status")
    w = sp.add_parser("watch"); w.add_argument("--fresh", action="store_true", help="fetch now instead of reading the loop's last status")
    b = sp.add_parser("backtest"); b.add_argument("--days", type=int, default=29); b.add_argument("--source", choices=["api", "local"], default="api")
    b.add_argument("--no-kill", action="store_true", help="diagnostic: no daily/drawdown stops")
    b.add_argument("--max-same-side", type=int, default=None, help="at most N open positions per direction per book")
    b.add_argument("--start", default="2026-06-14"); b.add_argument("--end", default="2026-10-01")
    a = ap.parse_args()
    if a.cmd == "run": run_loop()
    elif a.cmd == "once": Live().cycle()
    elif a.cmd == "backtest": backtest(a)
    elif a.cmd == "watch":
        if a.fresh or not os.path.exists(STATUS) or "watch" not in json.load(open(STATUS)): watch_fresh()
        else: s = json.load(open(STATUS)); print_watch(s["watch"], f"loop status {s['updated'][:16]} UTC, bar {s['last_bar'][:16]}")
    else: status()


if __name__ == "__main__":
    main()
