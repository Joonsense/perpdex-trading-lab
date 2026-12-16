#!/usr/bin/env python3
"""quant: PAPER portfolio engine. liq_fade + oi_squeeze (15m) + ORB (5m) in one Lighter book with a shrinkage allocator,
next to an equal-weight control book. Engine = lib/micro_scalp/core.py (PAPER fill simulator, LIVE = False).

  quant.py run          5-minute loop (launchd com.swan.paper.quant), one cycle ~75s after every 5m close
  quant.py once         one cycle, then exit
  quant.py backtest [--source local --start 2026-06-14 --end 2026-10-01 | --source api]   same step function on history
  quant.py status
Books: lighter_quant (allocator), lighter_quant_eq (control, every strategy at weight 1). Base risk 3% of cash per trade,
5x notional cap, at most 2 open positions per direction, ATR stop on every entry, own drawdown stop 25% (core.BOOK_PARAMS).
State: state/quant/. Flags: state/PAUSED (global, read only) -> no new entries.
"""
from __future__ import annotations
import argparse, json, os, sys, time, traceback
import pandas as pd

SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")))
sys.path.insert(0, f"{SW}/lib")
from micro_scalp import core as C, signals as G, data as D   # noqa: E402
from learn import candles as KC                                # noqa: E402  close +25 s shares the HL minute with zoo and the judge
from quant import allocator as A, orb as O                     # noqa: E402

if C.LIVE is not False:
    raise SystemExit("quant is PAPER ONLY (core.LIVE must be False)")

ST = f"{SW}/state/quant"; os.makedirs(ST, exist_ok=True)
STATE, STATUS = f"{ST}/state.json", f"{ST}/status.json"
GLOBAL_PAUSED = f"{SW}/state/PAUSED"
LIMITS = {k: v for k, v in json.load(open(f"{SW}/config/killswitch.json")).items() if not k.startswith("_")}
B5, B15 = pd.Timedelta("5min"), pd.Timedelta("15min")
STRATS = {"liq_fade": dict(max_bars=12), "oi_squeeze": dict(max_bars=96), "orb": dict(max_bars=84)}   # in 5m bars: 1h, 8h, 7h
BOOK_DEFS = (("lighter_quant", "lighter", "fixed"), ("lighter_quant_eq", "lighter", "fixed"))
PRIMARY = "lighter_quant"
MAX_SAME_SIDE = 2


def log(m):
    print(f"{pd.Timestamp.now('UTC'):%Y-%m-%dT%H:%M:%SZ} {m}", flush=True)


def jdump(o, p):
    t = p + ".tmp"; json.dump(o, open(t, "w"), indent=1, default=str); os.replace(t, p)


def make_engine(specs, slip, books=None, basis=None):
    return C.Engine(specs, {"lighter": D.FEES["lighter"]}, slip, books=books, max_same_side=MAX_SAME_SIDE, strats=STRATS,
                    book_defs=BOOK_DEFS, risk_scale=A.scale_for(PRIMARY), basis=basis)


def atr15_at(f15: dict, ts5):
    """ATR fraction from the last 15m bar closed by the end of 5m bar ts5."""
    t15 = (ts5 + B5).floor("15min") - B15
    out = {}
    for c, f in f15.items():
        if t15 in f.index:
            r = f.loc[t15]
            if pd.notna(r.atr) and r.close > 0: out[c] = float(r.atr / r.close)
    return out


def sigs15(f15, ts5):
    """The 15m rules' signals and liquidation events at the 15m bar closing with 5m bar ts5 (none on other 5m bars)."""
    sigs, evs = {}, {}
    if (ts5 + B5).minute % 15 == 0:                                       # a 15m bar closed with this 5m bar
        t15 = ts5 + B5 - B15
        for c, f in f15.items():
            if t15 in f.index:
                for s in G.bar_signals(f.loc[t15]):
                    if s[0] in STRATS: sigs.setdefault(c, []).append(s)   # crash_fade is micro_scalp's lighter_crash book only
                if f.loc[t15].get("liq"): evs[c] = G.liq_event(f.loc[t15], c, t15)
    return sigs, evs


def late_entries(f15, ts5):
    """Entries from the 15m rules alone, for coins judged after their close OI came in (no bar, exit or ORB step again)."""
    sigs, evs = sigs15(f15, ts5); atr = atr15_at(f15, ts5)
    return [dict(coin=c, strategy=s, side=d, signal_bar=str(ts5), atr_frac=atr.get(c), event=evs.get(c) if s == "liq_fade" else None)
            for c, ss in sigs.items() for s, d in ss]


def step5(eng, ts5, bars5, orb_now, orb_prev, f15, fund, entries=True):
    """One closed 5m bar. Returns pending entries (fill at the next 5m open). Same function live and in backtests."""
    eng.on_bar(ts5, bars5, {}, fund, None)                               # stops, take-profits, timeouts, mark
    for coin, tgt in orb_now.items():                                     # ORB's own exits at this close
        prev = orb_prev.get(coin, 0)
        if prev != 0 and tgt != prev and coin in bars5:
            eng.exit_signal(coin, "orb", ts5, bars5[coin]["close"], "orb_flat" if tgt == 0 else "orb_flip")
    eng.kill_check(LIMITS)
    if not entries: return []
    sigs, evs = sigs15(f15, ts5)
    for coin, tgt in orb_now.items():
        if tgt != 0 and tgt != orb_prev.get(coin, 0): sigs.setdefault(coin, []).append(("orb", int(tgt)))
    atr = atr15_at(f15, ts5)
    return [dict(coin=c, strategy=s, side=d, signal_bar=str(ts5), atr_frac=atr.get(c), event=evs.get(c) if s == "liq_fade" else None)
            for c, ss in sigs.items() for s, d in ss]


# ---------------- live ----------------
class Live:
    def __init__(self):
        st = json.load(open(STATE)) if os.path.exists(STATE) else {}
        self.specs = (st.get("specs") if "mmf" in str(st.get("specs")) else None) or D.market_specs(); self.specs_at = (st.get("specs_at") if "mmf" in str(st.get("specs")) else None) or str(pd.Timestamp.now("UTC"))
        self.fallback = st.get("slip_fallback") or D.slip_table(self.specs)
        self.last5 = pd.Timestamp(st["last5"]) if st.get("last5") else None
        self.orb_prev = st.get("orb_prev", {}); self.started = st.get("started") or str(pd.Timestamp.now("UTC"))
        self.eng = make_engine(self.specs, self.slip, books=st.get("books"), basis=lambda v, c: D.basis(v, c, self.specs))
        self.f15, self.f15_at, self.fz_cache, self.k15, self.oi15 = {}, None, {}, {}, {}

    def slip(self, venue, coin, side, notional):
        try:
            r = D.book_slip_bps(venue, self.specs[venue][coin]["key"], side, notional)
            if r: return r[0]
        except Exception as e:  # noqa: BLE001
            log(f"book {venue} {coin} failed: {e}")
        return self.fallback.get(venue, {}).get(coin)

    def refresh15(self, now):
        if self.f15_at is not None and now.floor("15min") <= self.f15_at: return
        end = int(now.timestamp() * 1000); hr = now.floor("h"); f, k15, oi = {}, {}, {}
        for c in D.COINS:
            try:
                if self.fz_cache.get(c, (None,))[0] != hr:
                    self.fz_cache[c] = (hr, G.funding_z(D.hl_funding(c, int((now - pd.Timedelta(days=62)).timestamp() * 1000))))
                k15[c], oi[c] = KC.get(c, "15m", 40), D.binance_oi_recent(c, 40)
                f[c] = G.compute(G.build_frame(k15[c], oi[c], self.fz_cache[c][1]))
            except Exception as e:  # noqa: BLE001
                log(f"15m {c} failed: {e}")
            time.sleep(0.3)
        if f: self.f15, self.f15_at, self.k15, self.oi15 = f, now.floor("15min"), k15, oi

    def cycle(self):
        now = pd.Timestamp.now("UTC"); end = int(now.timestamp() * 1000)
        self.refresh15(now)
        k5, tg = {}, {}
        for c in D.COINS:
            try:
                df = KC.get(c, "5m", 2)[["open", "high", "low", "close"]]   # closed bars, topped up in memory
                k5[c] = df; tg[c] = O.targets(df, c)
            except Exception as e:  # noqa: BLE001
                log(f"5m {c} failed: {e}")
            time.sleep(0.2)
        if not k5: log("no 5m data"); return
        latest = max(df.index[-1] for df in k5.values())
        if self.last5 is not None and latest <= self.last5: log(f"no new 5m bar (last {self.last5})"); return
        if not self.orb_prev:   # first run: arm ORB at its current state, never join a breakout already in progress
            self.orb_prev = {c: int(t.iloc[-1]) for c, t in tg.items()}; self.last5 = latest
            log(f"ORB armed at {latest}: {self.orb_prev} (entries start from the next breakout)"); self.persist(); return
        todo = [latest] if self.last5 is None else sorted({t for df in k5.values() for t in df.index if t > self.last5})
        if len(todo) > 1: log(f"catching up {len(todo) - 1} missed 5m bar(s): exits only")
        # 15m rules: a coin whose rule is half met but whose close OI Binance has not published yet (SOL/XRP ~18 s, ETH/SUI ~70 s,
        # BTC/DOGE ~150-165 s) is judged after it comes in; the others and ORB enter now (1 min of entry lag ~ -8 bp a fade)
        t15 = latest + B5 - B15
        late = {c for c, f in self.f15.items() if (latest + B5).minute % 15 == 0 and t15 in f.index and self.f15_at is not None
                and G.oi_pending(self.oi15.get(c), f.loc[t15], t15 + B15)} if len(todo) == 1 or self.last5 is None else set()
        f15_now = {c: f for c, f in self.f15.items() if c not in late}
        pending = []; fund_cache = None
        for ts in todo:
            bars = {c: dict(open=float(df.loc[ts, "open"]), high=float(df.loc[ts, "high"]), low=float(df.loc[ts, "low"]), close=float(df.loc[ts, "close"]))
                    for c, df in k5.items() if ts in df.index}
            now_t = {c: int(tg[c].loc[ts]) for c in tg if ts in tg[c].index}
            fund = None
            if (ts + B5).minute == 0:
                if fund_cache is None:
                    try: fund_cache = D.funding_now(self.specs)
                    except Exception as e: log(f"funding failed: {e}"); fund_cache = {}   # noqa: BLE001
                fund = fund_cache
            pending = step5(self.eng, ts, bars, now_t, self.orb_prev, f15_now, fund, entries=(ts == latest))
            self.orb_prev.update(now_t)
        self.last5 = latest
        self.enter(pending)
        if late:   # entries only, on the close's OI (bounded wait); their exits and marks ran in step5 above
            sub = {c: self.f15[c] for c in late}
            G.wait_oi(sub, self.oi15, t15, lambda c: G.compute(G.build_frame(self.k15[c], self.oi15[c], self.fz_cache[c][1])),
                      lambda c: D.binance_oi_recent(c, 40), time.sleep, lambda: pd.Timestamp.now("UTC"), log)
            self.f15.update(sub); p2 = late_entries(sub, latest)
            self.enter(p2); pending = pending + p2
        self.persist()

    def enter(self, pending):
        if pending:
            ref = {}
            for c in {e["coin"] for e in pending}:
                try:
                    r = D.book_slip_bps("hyperliquid", c, 1, 10.0); ref[c] = r[1] if r else None
                except Exception as e:  # noqa: BLE001
                    log(f"HL mid {c} failed: {e}")
            before = {id(p) for b in self.eng.books.values() for p in b["positions"]}
            self.eng.execute(pending, ref, pd.Timestamp.now("UTC"), paused_global=os.path.exists(GLOBAL_PAUSED))
            started = set()
            for b in self.eng.books.values():                      # post-entry marks once per liquidation event
                for p in b["positions"]:
                    ev_ = p.get("event") or {}
                    if id(p) not in before and ev_.get("event_id") and ev_["event_id"] not in started:
                        started.add(ev_["event_id"]); D.sample_after(ev_, p["coin"], p["side"], f"{ST}/post_event.jsonl")

    def persist(self):
        e = self.eng; e.trades = C.new_trades(f"{ST}/trades.jsonl", e.trades)   # crash-retry between log and state: log once
        with open(f"{ST}/trades.jsonl", "a") as f:
            for t in e.trades: f.write(json.dumps(t, default=str) + "\n")
        with open(f"{ST}/skips.jsonl", "a") as f:
            for s in e.skips: f.write(json.dumps(s, default=str) + "\n")
        for t in e.trades: log(f"CLOSE {t['book']} {t['strategy']} {t['coin']} {'L' if t['side'] > 0 else 'S'} {t['exit_reason']} net {t['net_bp']:+.1f}bp ${t['pnl']:+.4f}")
        if e.events:
            with open(f"{ST}/events.log", "a") as f:
                for m in e.events: f.write(f"{pd.Timestamp.now('UTC')} {m}\n")
        new = not os.path.exists(f"{ST}/equity.csv")
        with open(f"{ST}/equity.csv", "a") as f:
            if new: f.write("bar5,book,equity,cash,open\n")
            for b in e.books.values(): f.write(f"{self.last5},{b['name']},{b['equity']:.6f},{b['cash']:.6f},{len(b['positions'])}\n")
        e.trades, e.skips, e.events = [], [], []
        jdump(dict(started=self.started, last5=str(self.last5), orb_prev=self.orb_prev, specs=self.specs, specs_at=self.specs_at,
                   slip_fallback=self.fallback, books=e.books), STATE)
        sums = [e.summary(b) for b in e.books.values()]
        jdump(dict(updated=str(pd.Timestamp.now("UTC")), started=self.started, last5=str(self.last5), live=C.LIVE, primary=PRIMARY,
                   allocator=A.table(e.books[PRIMARY]), orb_now=self.orb_prev, books=sums,
                   volume_lighter={b["name"]: round(sum(t["notional"] for t in []), 2) for b in e.books.values()}), STATUS)
        p = e.summary(e.books[PRIMARY])
        if self.last5.minute % 15 == 10 or e.books[PRIMARY]["positions"]:
            log(f"5m {self.last5} | {PRIMARY} ${p['equity']:.4f} trades {p['trades']} open {len(p['open'])} | weights { {k: v['weight'] for k, v in A.table(e.books[PRIMARY]).items()} }")


def run_loop():
    live = Live(); log(f"quant PAPER loop start (LIVE={C.LIVE}), last 5m bar {live.last5}")
    while True:
        try:
            live.cycle()
        except Exception:  # noqa: BLE001
            log("cycle error\n" + traceback.format_exc())
        now = pd.Timestamp.now("UTC"); nxt = now.floor("5min") + B5 + pd.Timedelta(seconds=25)   # a late 15m OI is waited per coin
        time.sleep(max(20.0, (nxt - now).total_seconds()))


# ---------------- backtest ----------------
def load(a):
    if a.source == "local":
        clean = f"{SW}/money/backtest/data/clean"; start = pd.Timestamp(a.start, tz="UTC"); end = pd.Timestamp(a.end, tz="UTC")
        k5, f15 = {}, {}
        for c in D.COINS:
            k = pd.read_pickle(f"{clean}/{c}_5m.pkl"); k = k[(k.index >= start - pd.Timedelta(days=40)) & (k.index < end)]
            k5[c] = k[["open", "high", "low", "close"]]
            k15 = k.resample("15min", label="left", closed="left").agg(dict(open="first", high="max", low="min", close="last")).dropna()
            o = k.oi.dropna(); o.index = o.index + B5
            hf = pd.read_pickle(f"{clean}/{c}_hlfund.pkl").fundingRate.astype(float)
            f15[c] = (k15, o, G.funding_z(hf), hf)
        return start, end, k5, f15, "Binance USDT-M 5m (money/backtest/data/clean); Lighter funding = HL proxy"
    now = pd.Timestamp.now("UTC"); e_ms = int(now.timestamp() * 1000); k5, f15 = {}, {}
    for c in D.COINS:
        d = D._post({"type": "candleSnapshot", "req": {"coin": c, "interval": "5m", "startTime": e_ms - 18 * 86400000, "endTime": e_ms}})
        df = pd.DataFrame(d); df.index = pd.to_datetime(df.t, unit="ms", utc=True)
        k5[c] = df[["o", "h", "l", "c"]].astype(float).rename(columns=dict(o="open", h="high", l="low", c="close"))
        k5[c] = k5[c][k5[c].index + B5 <= now]
        hf = D.hl_funding(c, e_ms - 80 * 86400000)
        f15[c] = (D.hl_candles(c, e_ms - 52 * 86400000, e_ms), D.binance_oi(c, e_ms - 20 * 86400000, e_ms), G.funding_z(hf), hf)
        time.sleep(0.4)
    start = max(df.index[0] for df in k5.values()) + pd.Timedelta(days=1)
    return start, now, k5, f15, "Hyperliquid 5m (~17 days, HL keeps 5000 bars) + 15m; OI Binance; funding HL (Lighter = HL proxy)"


def backtest(a):
    start, end, k5, raw15, src = load(a)
    f15 = {c: G.compute(G.build_frame(k15, oi, fz)) for c, (k15, oi, fz, _) in raw15.items()}
    hf = {c: v[3] for c, v in raw15.items()}
    tg = {c: O.targets(df, c) for c, df in k5.items()}
    specs = D.market_specs(); slips = D.slip_table(specs)
    eng = make_engine(specs, lambda v, c, s, n: slips.get(v, {}).get(c, 2.0))
    idx = sorted({t for df in k5.values() for t in df.index if start <= t < end})
    prev = {}; pending = []
    for ts in idx:
        if pending:
            ref = {c: float(k5[c].loc[ts, "open"]) for c in {e["coin"] for e in pending} if ts in k5[c].index}
            eng.execute(pending, ref, ts)
        bars = {c: dict(open=float(df.loc[ts, "open"]), high=float(df.loc[ts, "high"]), low=float(df.loc[ts, "low"]), close=float(df.loc[ts, "close"]))
                for c, df in k5.items() if ts in df.index}
        now_t = {c: int(tg[c].loc[ts]) for c in tg if ts in tg[c].index}
        fund = None
        if (ts + B5).minute == 0:
            h = ts + B5; fund = {"lighter": {c: float(s.get(h, 0.0)) for c, s in hf.items()}}
        pending = step5(eng, ts, bars, now_t, prev, f15, fund)
        prev.update(now_t)
    for b in eng.books.values():
        for p in list(b["positions"]):
            eng._close(b, p, idx[-1], float(k5[p["coin"]].iloc[-1].close), "backtest_end", slips.get("lighter", {}).get(p["coin"], 2.0))
    days = (idx[-1] - idx[0]).total_seconds() / 86400
    by = {}
    for t in eng.trades:
        o = by.setdefault(f"{t['book']}/{t['strategy']}", dict(n=0, wins=0, bp=0.0, pnl=0.0, vol=0.0))
        o["n"] += 1; o["wins"] += t["pnl"] > 0; o["bp"] += t["net_bp"]; o["pnl"] += t["pnl"]; o["vol"] += t["notional"] + t["qty"] * t["exit_px"]
    by = {k: dict(n=v["n"], win=round(v["wins"] / v["n"], 3), bp_per_trade=round(v["bp"] / v["n"], 2), pnl=round(v["pnl"], 3), volume=round(v["vol"])) for k, v in sorted(by.items())}
    res = dict(ran_at=str(pd.Timestamp.now("UTC")), source=a.source, window=[str(idx[0]), str(idx[-1])], days=round(days, 1), data=src,
               books=[eng.summary(b) for b in eng.books.values()], by_strategy=by, allocator_end=A.table(eng.books[PRIMARY]))
    tag = f"{a.source}_{a.start}_{a.end}" if a.source == "local" else "api"
    jdump(res, f"{ST}/backtest_{tag}.json")
    with open(f"{ST}/backtest_{tag}_trades.jsonl", "w") as f:
        for t in eng.trades: f.write(json.dumps(t, default=str) + "\n")
    print(f"QUANT BACKTEST ({a.source}) {res['window'][0]} .. {res['window'][1]} ({res['days']} days) | {src}")
    for b in res["books"]:
        vol = sum(v["volume"] for k, v in by.items() if k.startswith(b["book"] + "/"))
        print(f"  {b['book']:17s} ${b['equity']:8.2f} ({b['ret_pct']:+7.2f}%) | trades {b['trades']:4d} win {(b['win_rate'] or 0):.1%} | {b['bp_per_trade']:+.1f}bp/trade PF {b['pf']} | maxDD {b['max_dd_pct']:.2f}% | Lighter vol ${vol:,.0f} (${vol / days:,.0f}/day) | halts {b['halts'] if b['halts']['drawdown'] else '-'}")
    for k, v in by.items(): print(f"    {k}: {v}")
    print(f"  allocator at end: {res['allocator_end']}")


def status():
    if not os.path.exists(STATUS): print("quant: no state yet"); return
    s = json.load(open(STATUS)); print(json.dumps(dict(allocator=s["allocator"], books=[{k: b[k] for k in ("book", "equity", "trades", "bp_per_trade", "pf", "max_dd_pct", "open")} for b in s["books"]]), indent=1, default=str))


def main():
    ap = argparse.ArgumentParser(); sp = ap.add_subparsers(dest="cmd", required=True)
    sp.add_parser("run"); sp.add_parser("once"); sp.add_parser("status")
    b = sp.add_parser("backtest"); b.add_argument("--source", choices=["local", "api"], default="local")
    b.add_argument("--start", default="2026-06-14"); b.add_argument("--end", default="2026-10-01")
    a = ap.parse_args()
    if a.cmd == "run": run_loop()
    elif a.cmd == "once": Live().cycle()
    elif a.cmd == "backtest": backtest(a)
    else: status()


if __name__ == "__main__":
    main()
