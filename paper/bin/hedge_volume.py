#!/usr/bin/env python3
"""hedge_volume: PAPER hedge volume books (points venue Extended + hedge venue Lighter), one book per leg leverage.
PAPER ONLY, public read-only APIs. No order, signing or key code.

  hedge_volume.py run        hourly loop (launchd com.swan.paper.hedge_volume), one cycle at :05 UTC after funding settles
  hedge_volume.py once       one cycle, then exit
  hedge_volume.py backtest [--days 28] [--maker-bound]   same engine on recorded hourly funding + Extended 1h mark prices
  hedge_volume.py status
Selection: every coin listed on both venues with OI >= min_oi_usd on each; shortlist by today's gap; pick the pair whose
trailing select_hours average gap is best and held its sign >= min_same_side_pct of the hours.
Config: config/hedge_volume.json (reread every cycle). State: state/hedge_volume/. Flags: state/PAUSED (global, read only),
state/hedge_volume_PAUSED (written when a book stops on drawdown; remove to resume).
"""
from __future__ import annotations
import argparse, json, os, sys, time, traceback
import pandas as pd

SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")))
sys.path.insert(0, f"{SW}/lib")
from hedge_volume import core as C          # noqa: E402
from micro_scalp import data as MD          # noqa: E402  (shared public fetchers)
from swanperp import venues as V            # noqa: E402
from swanperp.fees import TAKER             # noqa: E402

if C.LIVE is not False:
    raise SystemExit("hedge_volume is PAPER ONLY (core.LIVE must be False)")

ST = f"{SW}/state/hedge_volume"; os.makedirs(ST, exist_ok=True)
STATE, STATUS, EVENTS = f"{ST}/state.json", f"{ST}/status.json", f"{ST}/events.jsonl"
GLOBAL_PAUSED, OWN_PAUSED = f"{SW}/state/PAUSED", f"{SW}/state/hedge_volume_PAUSED"
CFG_PATH = f"{SW}/config/hedge_volume.json"
EXT = "https://api.starknet.extended.exchange/api/v1"
FEES = {v: TAKER[v] for v in ("extended", "lighter")}


def cfg():
    return {k: v for k, v in json.load(open(CFG_PATH)).items() if not k.startswith("_")}


def book_cfgs(c):
    return [dict(c, **{k: v for k, v in b.items() if k != "name"}, name=b["name"]) for b in sorted(c["books"], key=lambda b: -b["leg_leverage"])]


def log(m):
    print(f"{pd.Timestamp.now('UTC'):%Y-%m-%dT%H:%M:%SZ} {m}", flush=True)


def jdump(o, p):
    t = p + ".tmp"; json.dump(o, open(t, "w"), indent=1, default=str); os.replace(t, p)


# ---------------- public data ----------------
def universe(c):
    ex = {r["symbol"]: r for r in V.extended()}; li = {r["symbol"]: r for r in V.lighter()}
    coins = sorted(s for s in ex if s in li and ex[s]["oi_usd"] >= c["min_oi_usd"] and li[s]["oi_usd"] >= c["min_oi_usd"])
    return coins, ex, li


def specs(coins):
    out = {"extended": {}, "lighter": {}}
    for m in MD._get(f"{EXT}/info/markets")["data"]:
        a = m.get("assetName")
        if a in coins and m.get("status") == "ACTIVE" and m.get("active"):
            tc = m["tradingConfig"]
            out["extended"][a] = dict(min_base=float(tc["minOrderSize"]), min_quote=0.0, step=float(tc["minOrderSizeChange"]), key=m["name"])
    for sym, o in MD.lighter_markets().items():
        if sym in coins:
            out["lighter"][sym] = dict(min_base=float(o["min_base_amount"]), min_quote=float(o["min_quote_amount"]),
                                       step=10 ** -int(o["size_decimals"]), key=o["market_id"])
    try:     # on-chain precision: per coin maintenance margin and liquidation fee (lib/onchain/specs.py, 6h cache)
        from onchain import specs as OS
        oc = OS.refresh_specs()
        for v in out:
            for c, sp in out[v].items():
                e = OS.engine_spec(v, c, oc)
                if e: sp.update({k: e[k] for k in ("tick", "tick_rule", "mmf", "liq_fee", "imf", "max_lev") if k in e})
    except Exception:  # noqa: BLE001  specs down: config estimates (maint_margin_frac, liq_penalty_frac) apply
        pass
    return out


def ext_funding(market, start_ms, end_ms):
    rows, t_end = [], end_ms
    for _ in range(10):
        d = MD._get(f"{EXT}/info/{market}/funding", startTime=start_ms, endTime=t_end, limit=1000).get("data") or []
        if not d: break
        rows += d; t_end = min(x["T"] for x in d) - 1
        if t_end <= start_ms or len(d) < 1000: break
        time.sleep(0.2)
    s = pd.Series([float(x["f"]) for x in rows], index=pd.to_datetime([x["T"] for x in rows], unit="ms", utc=True).floor("h"), dtype=float)
    return s[~s.index.duplicated(keep="first")].sort_index()


def ext_marks(market, end_ms, limit=1000):
    d = MD._get(f"{EXT}/info/candles/{market}/mark-prices", interval="PT1H", limit=limit, endTime=end_ms).get("data") or []
    df = pd.DataFrame(d)
    if df.empty: return df
    df.index = pd.to_datetime(df["T"], unit="ms", utc=True)
    return df[["o", "h", "l", "c"]].astype(float).sort_index()


def ext_trades(market):
    return MD._get(f"{EXT}/info/markets/{market}/trades").get("data") or []


def gap_stats(e: pd.Series, l: pd.Series):
    j = pd.concat([e.rename("e"), l.rename("l")], axis=1, sort=True).dropna()
    if len(j) < 24: return None
    g = j.l - j.e
    avg = float(g.mean()); same = float(((g > 0) if avg > 0 else (g <= 0)).mean())
    return dict(avg=avg, same=same, hours=len(j))


def maker_fill(sp, coin, side, qty, wait_min, poll_s=20):
    """PAPER maker order on Extended: rest at the touch and count it filled only when public trades print strictly through
    that price for at least our size (queue-agnostic, conservative). Not filled within wait_min -> None."""
    key = sp["extended"][coin]["key"]
    bids, asks = V._levels("extended", key)
    if not bids or not asks: return None
    px = bids[0][0] if side > 0 else asks[0][0]; mid = (bids[0][0] + asks[0][0]) / 2
    t0 = int(time.time() * 1000); seen = set(); through = 0.0; deadline = time.time() + wait_min * 60
    while time.time() < deadline:
        time.sleep(poll_s)
        try:
            for t in ext_trades(key):
                if t["T"] <= t0 or t["i"] in seen: continue
                seen.add(t["i"]); p = float(t["p"])
                if (side > 0 and p < px) or (side < 0 and p > px): through += float(t["q"])
        except Exception as e:  # noqa: BLE001
            log(f"extended trades failed: {e}")
        if through >= qty: return px, mid, 0.0, "maker"
    return None


def make_quote(sp, maker_wait_min=0):
    cache = {}   # one maker simulation per (coin, side), shared by the books only within 60s (a later book gets a fresh one)

    def taker(v, coin, side, qty):
        try:
            bids, asks = V._levels(v, sp[v][coin]["key"])
        except Exception as e:  # noqa: BLE001
            log(f"book {v} {coin} failed: {type(e).__name__}: {e}"); return None
        if not bids or not asks: return None
        mid = (bids[0][0] + asks[0][0]) / 2
        if qty is None: return mid, mid
        px = V.walk(asks if side > 0 else bids, qty * mid)
        return (px, mid) if px else None

    def quote(v, coin, side, qty):
        if v == "extended" and qty is not None and maker_wait_min > 0:
            k = (coin, side)
            if k in cache and cache[k][0] >= qty and time.time() - cache[k][2] < 60: return cache[k][1]   # same moment only
            m = maker_fill(sp, coin, side, qty, maker_wait_min)
            if not m:
                r = taker(v, coin, side, qty)
                m = (r[0], r[1], None, "taker_after_maker_timeout") if r else None
            if m: cache[k] = (qty, m, time.time())
            return m
        return taker(v, coin, side, qty)
    return quote


def cost_frac(sp, quote, coin, notional):
    """Round-trip cost of one rotation per $ notional (close + open, both legs, Extended at taker: conservative)."""
    tot = 0.0
    for v in ("extended", "lighter"):
        m = quote(v, coin, 1, None)
        if not m: return None
        b, s = quote(v, coin, 1, notional / m[1]), quote(v, coin, -1, notional / m[1])
        if not b or not s: return None
        tot += 2 * (FEES[v] + (abs(b[0] - b[1]) + abs(s[0] - s[1])) / 2 / b[1])
        time.sleep(0.1)
    return tot


# ---------------- live ----------------
def cycle():
    c = cfg(); bcs = book_cfgs(c)
    st = json.load(open(STATE)) if os.path.exists(STATE) else {}
    if "book" in st and "books" not in st: st["books"] = {"x3": st.pop("book")}     # v1 single book -> x3
    now = pd.Timestamp.now("UTC"); hour = now.floor("h")
    last = pd.Timestamp(st["last_hour"]) if st.get("last_hour") else None
    if last is not None and hour <= last: log(f"hour {hour} already done"); return
    coins, ex, li = universe(c)
    held = {b["pos"]["coin"] for b in st.get("books", {}).values() if b.get("pos")}
    sp = specs(sorted(set(coins) | held))
    taker_q = make_quote(sp)
    engines = {bc["name"]: C.Engine(bc, sp, FEES, make_quote(sp), book=st.get("books", {}).get(bc["name"])) for bc in bcs}
    shared_q = make_quote(sp, c["maker_wait_min"] if c.get("points_order") == "maker_then_taker" else 0)
    for e in engines.values(): e.quote = shared_q
    if os.path.exists(OWN_PAUSED):
        for n in json.load(open(OWN_PAUSED)).get("books", []):
            if n in engines and not engines[n].b["halted_dd"]: engines[n].b["halted_dd"] = "state/hedge_volume_PAUSED present"
    else:
        for n, e in engines.items():
            if e.b["halted_dd"]: log(f"{n}: hedge_volume_PAUSED removed, resuming"); e.b["halted_dd"] = None; e.b["peak"] = e.b["equity"]
    # 1) realized funding + marks for held coins
    start = last or hour - pd.Timedelta(hours=1)
    hist, marks = {}, {}
    for coin in held:
        try:
            hist[coin] = (ext_funding(sp["extended"][coin]["key"], int((start + pd.Timedelta("1min")).timestamp() * 1000), int(now.timestamp() * 1000)),
                          MD.lighter_funding(sp["lighter"][coin]["key"], int(start.timestamp()) + 60, int(now.timestamp())))
            marks[coin] = ext_marks(sp["extended"][coin]["key"], int(now.timestamp() * 1000), limit=24)
        except Exception as x:  # noqa: BLE001
            log(f"history {coin} failed: {x}")
    for n, e in engines.items():
        p = e.b["pos"]
        if p:
            eh, lh = hist.get(p["coin"], (pd.Series(dtype=float), pd.Series(dtype=float)))
            for h in pd.date_range(start + pd.Timedelta("1h"), hour, freq="1h"):
                e.settle_funding({"extended": {p["coin"]: float(eh.get(h, ex.get(p["coin"], {}).get("hourly", 0.0)))},
                                  "lighter": {p["coin"]: float(lh.get(h, li.get(p["coin"], {}).get("hourly", 0.0)))}})
        mids = {v: {} for v in ("extended", "lighter")}; hl = None
        if e.b["pos"]:
            coin = e.b["pos"]["coin"]
            for v in mids:
                q = taker_q(v, coin, 1, None)
                if q: mids[v][coin] = q[1]
            m = marks.get(coin)
            if m is not None and len(m):
                w = m[m.index >= start]
                if len(w): hl = {v: (float(w.h.max()), float(w.l.min())) for v in mids}   # Lighter assumed to move with Extended
        e.mark(mids, str(hour.date()), hour, hl)
    # 2) selection stats: shortlist by today's gap + held, trailing window from both venues' history
    short = sorted(coins, key=lambda s: -abs(li[s]["hourly"] - ex[s]["hourly"]))[: c["shortlist"]]
    stats = {}
    for coin in dict.fromkeys(short + sorted(held)):
        if coin not in sp["extended"] or coin not in sp["lighter"]: continue
        try:
            w0 = hour - pd.Timedelta(hours=c["select_hours"])
            s = gap_stats(ext_funding(sp["extended"][coin]["key"], int(w0.timestamp() * 1000), int(now.timestamp() * 1000)),
                          MD.lighter_funding(sp["lighter"][coin]["key"], int(w0.timestamp()), int(now.timestamp())))
            if s: stats[coin] = s
        except Exception as x:  # noqa: BLE001
            log(f"stats {coin} failed: {x}")
        time.sleep(0.2)
    top_n = max(e.notional() for e in engines.values())
    for coin, s in sorted(stats.items(), key=lambda kv: -abs(kv[1]["avg"]))[:6]:
        if s["same"] * 100 >= c["min_same_side_pct"]: s["cost_frac"] = cost_frac(sp, taker_q, coin, top_n)
    stats = {k: v for k, v in stats.items() if v.get("cost_frac") is not None or v["same"] * 100 < c["min_same_side_pct"]}
    # 3) decisions, largest book first (it sets the shared maker fill)
    paused = os.path.exists(GLOBAL_PAUSED)
    for n, e in engines.items(): e.step(hour, stats, paused_global=paused)
    stopped = [n for n, e in engines.items() if e.b["halted_dd"]]
    if stopped and not os.path.exists(OWN_PAUSED):
        jdump(dict(at=str(now), books=stopped, reasons={n: engines[n].b["halted_dd"] for n in stopped}, resume=f"rm {OWN_PAUSED}"), OWN_PAUSED)
    with open(EVENTS, "a") as f:
        for n, e in engines.items():
            for ev in e.log: f.write(json.dumps(dict(book=n, **ev), default=str) + "\n")
    for n, e in engines.items():
        for ev in e.log: log(f"{n} {ev['ev'].upper()} {ev['coin']} dir {ev['dir']:+d} qty {ev['qty']} " + json.dumps({k: ev[k] for k in ev if k not in ('ev', 'coin', 'dir', 'qty', 'at')}, default=str))
    sums = {n: e.summary() for n, e in engines.items()}
    new = not os.path.exists(f"{ST}/equity.csv") or open(f"{ST}/equity.csv").readline().startswith("hour,equity")
    if new and os.path.exists(f"{ST}/equity.csv"): os.replace(f"{ST}/equity.csv", f"{ST}/equity_v1.csv")
    with open(f"{ST}/equity.csv", "a") as f:
        if new: f.write("hour,book,equity,volume_points,cost,funding,basis,rebalances,liquidations,pos\n")
        for n, s in sums.items():
            f.write(f"{hour},{n},{s['equity']},{s['volume']['extended']},{s['cost_usd']},{s['funding_usd']},{s['basis_usd']},{s['rebalances']},{s['liquidations']},{(s['pos'] or {}).get('coin', '')}\n")
    started = st.get("started") or str(now)
    jdump(dict(started=started, last_hour=str(hour), books={n: e.b for n, e in engines.items()}), STATE)
    sel = [dict(coin=k, gap_apr_pct=round(v["avg"] * 8760 * 100, 2), same_pct=round(v["same"] * 100), cost_bp=round(v["cost_frac"] * 1e4, 2) if v.get("cost_frac") else None)
           for k, v in sorted(stats.items(), key=lambda kv: -abs(kv[1]["avg"]))[:10]]
    jdump(dict(updated=str(now), started=started, last_hour=str(hour), live=C.LIVE, config=c, books=sums, selection=sel, universe=len(coins)), STATUS)
    for n, s in sums.items():
        log(f"{n} hour {hour} | ${s['equity']:.4f} | Ext vol ${s['volume']['extended']:.0f} | funding ${s['funding_usd']:+.4f} cost ${s['cost_usd']:.4f} | pos {(s['pos'] or {}).get('coin', '-')} | {s['last']}")


def run_loop():
    log(f"hedge_volume PAPER loop start (LIVE={C.LIVE}, books {[b['name'] for b in cfg()['books']]})")
    while True:
        try:
            cycle()
        except Exception:  # noqa: BLE001
            log("cycle error\n" + traceback.format_exc())
        now = pd.Timestamp.now("UTC"); nxt = now.floor("h") + pd.Timedelta(hours=1, minutes=5)
        time.sleep(max(60.0, (nxt - now).total_seconds()))


# ---------------- backtest ----------------
def backtest(a):
    c = cfg()
    if a.hold: c["hold_hours"] = a.hold
    bcs = book_cfgs(c)
    cache = f"{ST}/bt_cache_{a.days}d.pkl"
    now = pd.Timestamp.now("UTC").floor("h"); start = now - pd.Timedelta(days=a.days)
    w0 = start - pd.Timedelta(hours=c["select_hours"] + 2)
    if os.path.exists(cache) and time.time() - os.path.getmtime(cache) < 6 * 3600:
        coins, sp, E, L, M = pd.read_pickle(cache)
    else:
        coins, ex, li = universe(c); sp = specs(coins); E, L, M = {}, {}, {}
        for coin in coins:
            if coin not in sp["extended"] or coin not in sp["lighter"]: continue
            try:
                E[coin] = ext_funding(sp["extended"][coin]["key"], int(w0.timestamp() * 1000), int(now.timestamp() * 1000))
                L[coin] = MD.lighter_funding(sp["lighter"][coin]["key"], int(w0.timestamp()), int(now.timestamp()))
                M[coin] = ext_marks(sp["extended"][coin]["key"], int(now.timestamp() * 1000))
            except Exception as x:  # noqa: BLE001
                print(f"skip {coin}: {x}")
            time.sleep(0.3)
        pd.to_pickle((coins, sp, E, L, M), cache)
    cs = [k for k in E if len(E[k]) and len(L[k]) and len(M[k])]
    hours = pd.date_range(start, now, freq="1h")
    gap = pd.DataFrame({k: (L[k] - E[k]) for k in cs}).sort_index()
    avg = gap.rolling(c["select_hours"], min_periods=24).mean()
    pos_share = (gap > 0).astype(float).rolling(c["select_hours"], min_periods=24).mean()
    same = pos_share.where(avg > 0, 1 - pos_share)
    elig = sorted({k for k in cs if ((same[k] * 100 >= c["min_same_side_pct"]) & avg[k].notna()).loc[start:].any()})
    live_q = make_quote(sp); slip = {}; px_now = {}
    n_top = max(b["leg_leverage"] for b in bcs) * c["capital_usd"] / 2
    for k in elig:
        m = live_q("extended", k, 1, None)
        if not m: continue
        px_now[k] = m[1]
        for v in ("extended", "lighter"):
            b_, s_ = live_q(v, k, 1, n_top / m[1]), live_q(v, k, -1, n_top / m[1])
            if b_ and s_: slip[(v, k)] = (abs(b_[0] - b_[1]) + abs(s_[0] - s_[1])) / 2 / b_[1]
        time.sleep(0.15)
    elig = [k for k in elig if ("extended", k) in slip and ("lighter", k) in slip]
    cf = {k: sum(2 * (FEES[v] + slip[(v, k)]) for v in ("extended", "lighter")) for k in elig}
    results = {}
    for bc in bcs:
        cur = {"px": {}}

        def quote(v, coin, side, qty, cur=cur):
            p = cur["px"][coin]
            if a.maker_bound and v == "extended": return (p, p, 0.0, "maker_bound")
            return (p * (1 + side * slip[(v, coin)]), p)
        e = C.Engine(bc, sp, FEES, quote)
        for h in hours:
            for k in elig:
                if h in M[k].index: cur["px"][k] = float(M[k].loc[h, "c"])
            p = e.b["pos"]
            if p:
                e.settle_funding({"extended": {p["coin"]: float(E[p["coin"]].get(h, 0.0))}, "lighter": {p["coin"]: float(L[p["coin"]].get(h, 0.0))}})
                k = p["coin"]; hl = None
                if h in M[k].index: hl = {v: (float(M[k].loc[h, "h"]), float(M[k].loc[h, "l"])) for v in ("extended", "lighter")}
                e.mark({v: {k: cur["px"][k]} for v in ("extended", "lighter")}, str(h.date()), h, hl)
            else:
                e.mark({}, str(h.date()), h)
            st_h = {}
            for k in elig:
                if k in cur["px"] and h in avg.index and pd.notna(avg.loc[h, k]):
                    st_h[k] = dict(avg=float(avg.loc[h, k]), same=float(same.loc[h, k]), cost_frac=cf[k])
            e.step(h, st_h)
        if e.b["pos"]: e._close(hours[-1], "backtest_end")
        e.mark({}, str(hours[-1].date()), hours[-1])
        results[bc["name"]] = dict(summary=e.summary(), events=[x for x in e.log if x["ev"] in ("liquidation", "rebalance")][:20],
                                   coins_used=sorted({x["coin"] for x in e.log if x["ev"] == "open"}))
    res = dict(ran_at=str(pd.Timestamp.now("UTC")), days=a.days, window=[str(hours[0]), str(hours[-1])], universe=len(cs), eligible=elig,
               extended_fills="maker upper bound (fee 0, at mid)" if a.maker_bound else "taker (books measured today)",
               notes="price path = Extended 1h mark candles for both legs (Lighter basis not modelled); funding = recorded hourly "
                     "history of both venues; slippage measured once from today's books; rebalance cost and liquidation penalty are estimates",
               config=c, books=results)
    tag = f"{a.days}d_h{c['hold_hours']}{'_makerbound' if a.maker_bound else ''}"
    jdump(res, f"{ST}/backtest_v2_{tag}.json")
    d = a.days
    print(f"[{res['extended_fills']}] {res['window'][0]} .. {res['window'][1]} | universe {len(cs)} | eligible {len(elig)}: {elig}")
    print(f"  {'book':5s} {'equity':>9s} {'ret':>8s} {'ann.':>8s} {'ExtVol':>9s} {'vol/day':>8s} {'funding':>8s} {'cost':>7s} {'rebal':>5s} {'liq':>3s} {'DD%':>6s} coins / halts")
    for n, r in results.items():
        s = r["summary"]
        print(f"  {n:5s} {s['equity']:9.3f} {s['ret_pct']:+7.2f}% {s['ret_pct'] * 365 / d:+7.1f}% {s['volume']['extended']:9,.0f} {s['volume']['extended'] / d:8,.0f} "
              f"{s['funding_usd']:+8.3f} {s['cost_usd']:7.3f} {s['rebalances']:5d} {s['liquidations']:3d} {s['max_dd_pct']:6.2f} {r['coins_used']} {s['halts'] if any(s['halts'].values()) else ''}")
    return res


def status():
    if not os.path.exists(STATUS): print("hedge_volume: no state yet"); return
    s = json.load(open(STATUS)); print(json.dumps(dict(books=s["books"], selection=s.get("selection")), indent=1, default=str))


def main():
    ap = argparse.ArgumentParser(); sp_ = ap.add_subparsers(dest="cmd", required=True)
    sp_.add_parser("run"); sp_.add_parser("once"); sp_.add_parser("status")
    b = sp_.add_parser("backtest"); b.add_argument("--days", type=int, default=28)
    b.add_argument("--maker-bound", action="store_true", help="upper bound: Extended fills as maker at mid, fee 0")
    b.add_argument("--hold", type=int, help="what-if hold hours (config file untouched)")
    a = ap.parse_args()
    if a.cmd == "run": run_loop()
    elif a.cmd == "once": cycle()
    elif a.cmd == "backtest": backtest(a)
    else: status()


if __name__ == "__main__":
    main()
