#!/usr/bin/env python3
"""zoo: PAPER strategy collection (19 strategies) + risk-tier wallets. PAPER ONLY.

  zoo.py backtest     12-month backtest of every strategy (Lighter and HL costs), assigns tiers A/B/C -> state/zoo/backtest.json
  zoo.py run          live paper loop (launchd com.swan.paper.zoo): every 5 minutes, each strategy's basket advances by the
                      bars that closed (5m/15m/1h/4h), same per-bar accounting as the backtest
  zoo.py once / status
"""
from __future__ import annotations
import argparse, json, os, sys, time, traceback
import numpy as np, pandas as pd

SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")))
sys.path.insert(0, f"{SW}/lib")
from zoo import registry as R   # noqa: E402

ST = f"{SW}/state/zoo"; os.makedirs(ST, exist_ok=True)


def jdump(o, p):
    t = p + ".tmp"; json.dump(o, open(t, "w"), indent=1, default=str); os.replace(t, p)


def backtest():
    from zoo import evaluate as E
    res = E.run_all(R.load())
    old = json.load(open(f"{ST}/backtest.json")) if os.path.exists(f"{ST}/backtest.json") else {}
    for k, v in res.items():                               # keep the holdout result across backtest re-runs
        h = (old.get("strategies", {}).get(k) or {}).get("holdout")
        if h: v["holdout"] = h
        v["tier_base"] = v["tier"]; v["tier"], v["demoted"] = E.final_tier(v["tier_base"], v.get("holdout"))
    jdump(dict(holdout_ran_at=old.get("holdout_ran_at"), holdout_note=old.get("holdout_note"), ran_at=str(pd.Timestamp.now("UTC")), split=dict(is_=[str(E.BL.START), str(E.BL.SPLIT)], oos=[str(E.BL.SPLIT), str(E.BL.END)]),
               costs=dict(lighter="0 fee + measured Lighter slippage + 0.5bp", hyperliquid="4.5bp taker + report slippage"),
               tier_rule="A: IS and OOS net > 0, OOS MDD within 5% | B: OOS net > 0, OOS MDD within 15% | C: rest | then holdout (Oct, unseen) worse than -2% -> one tier down", strategies=res), f"{ST}/backtest.json")
    t = {k: v["tier"] for k, v in res.items()}
    print("tiers:", {x: [k for k, v in t.items() if v == x] for x in "ABC"})


def cycle(st=None):
    from micro_scalp import data as D, signals as G
    from zoo import live as L
    reg = R.load()
    st = st if st is not None else (json.load(open(f"{ST}/state.json")) if os.path.exists(f"{ST}/state.json") else {"strategies": {}, "fetched": {}})
    now = pd.Timestamp.now("UTC"); now_ms = int(now.timestamp() * 1000)
    tfs = sorted({v["tf"] for v in reg.values()}, key=lambda x: L.TFMS[x])
    hr = str(now.floor("h"))
    if st.get("fund_hour") != hr or not os.path.exists(f"{ST}/funding.pkl"):
        from concurrent.futures import ThreadPoolExecutor as TP
        old = pd.read_pickle(f"{ST}/funding.pkl") if os.path.exists(f"{ST}/funding.pkl") else {}
        lo = pd.Timestamp(now_ms - 62 * 86_400_000, unit="ms", tz="UTC")
        def top(c):                                         # 2026-11-01: from the cached last point - 2 h, not 62 days whole each hour
            o = old.get(c)                                  # (~150 HL weight a coin; the hour's reads hit the 1200 a minute limit)
            if o is None or not len(o) or now - o.index[-1] > pd.Timedelta("1D"): return D.hl_funding(c, int(lo.timestamp() * 1000))
            n = D.hl_funding(c, int((o.index[-1] - pd.Timedelta("2h")).timestamp() * 1000))
            s = pd.concat([o, n]); s = s[~s.index.duplicated(keep="last")].sort_index()
            return s[s.index >= lo]
        with TP(3) as ex: fund = dict(zip(D.COINS, ex.map(top, D.COINS)))
        pd.to_pickle(fund, f"{ST}/funding.pkl"); st["fund_hour"] = hr
    fund = pd.read_pickle(f"{ST}/funding.pkl")
    from learn import candles as KC
    def one(tf, c):
        oi = L.oi_hist(c, tf) if tf in ("15m", "1h") else None
        return L.frame(KC.get(c, tf, L.DAYS[tf], now_ms), tf, fund[c], oi, L.OI_LAG.get(tf))
    # 24 (tf, coin) reads in parallel, 4 at a time (2026-11-01 owner "진입 지연 개선"): one by one with a 0.25 s pause took ~10 s
    # of the fade signal's lag. Candles topped up in memory (lib/learn/candles.py): ~1100 -> ~500 HL weight a cycle
    from concurrent.futures import ThreadPoolExecutor
    frames = {tf: {} for tf in tfs}
    with ThreadPoolExecutor(4) as ex:
        jobs = {(tf, c): ex.submit(one, tf, c) for tf in tfs for c in D.COINS}
    for (tf, c), j in jobs.items():
        try: frames[tf][c] = j.result()
        except Exception as e:  # noqa: BLE001
            print(f"{now:%H:%M} data {tf} {c} failed: {e}", flush=True)
    for key, s in reg.items():
        fr = frames.get(s["tf"], {})
        if s["kind"] == "pair" and not ("ETH" in fr and "BTC" in fr): continue
        try:
            L.advance(st["strategies"], key, s["kind"], s["fn"], s["params"], {"ETH": fr["ETH"], "BTC": fr["BTC"]} if s["kind"] == "pair" else fr)
        except Exception as e:  # noqa: BLE001
            print(f"{now:%H:%M} {key} failed: {type(e).__name__}: {e}", flush=True)
    st["updated"] = str(now); jdump(st, f"{ST}/state.json")
    # governance: strategy suspension + wallet halts, then the wallet curve row for this cycle
    from zoo import wallets as W
    gp = f"{ST}/governance.json"; gov = json.load(open(gp)) if os.path.exists(gp) else {}
    bt = json.load(open(f"{ST}/backtest.json"))["strategies"]
    ev = W.govern(gov, bt, st["strategies"], str(now))
    ws = W.rollup(gov)
    wc = f"{ST}/wallets.csv"; rows = []
    if os.path.exists(wc):
        import csv
        rows = [(r["time"], r["wallet"], float(r["live_ret_pct"])) for r in csv.DictReader(open(wc)) if r["live_ret_pct"] not in ("", "None")]
    rows += [(str(now), w["id"], w["live_ret_pct"]) for w in ws if w["live_ret_pct"] is not None]
    ev += W.guard_wallets(gov, ws, rows, str(now))
    new_wc = not os.path.exists(wc)
    with open(wc, "a") as f:
        if new_wc: f.write("time,wallet,live_ret_pct\n")
        for w in W.rollup(gov): f.write(f"{now:%Y-%m-%dT%H:%M},{w['id']},{w['live_ret_pct']}\n")
    if ev:
        gov.setdefault("events", []).extend(f"{now:%Y-%m-%dT%H:%M} {e}" for e in ev); print("GOVERNANCE " + "; ".join(ev), flush=True)
    jdump(gov, gp)
    new = not os.path.exists(f"{ST}/equity.csv")
    with open(f"{ST}/equity.csv", "a") as f:
        if new: f.write("time,strategy,eq_lighter,eq_hl,open\n")
        for k, x in st["strategies"].items():
            f.write(f"{now:%Y-%m-%dT%H:%M},{k},{x['eq']['lighter']:.6f},{x['eq']['hyperliquid']:.6f},{sum(1 for p in x['pos'].values() if p)}\n")
    print(f"{now:%Y-%m-%dT%H:%MZ} zoo cycle: " + " ".join(f"{k[:10]}={x['eq']['lighter']:.4f}" for k, x in list(st["strategies"].items())[:6]) + " ...", flush=True)
    return st


START_S = 10   # seconds after each 5m mark (was 80 until 2026-10-30: each second of lag costs the fade, lib/lab/latency.py)


def run_loop():
    print(f"zoo PAPER loop start {pd.Timestamp.now('UTC')}", flush=True)
    st = None
    while True:
        try:
            st = cycle(st)
        except Exception:  # noqa: BLE001
            print("cycle error\n" + traceback.format_exc(), flush=True)
        now = pd.Timestamp.now("UTC"); nxt = now.floor("5min") + pd.Timedelta(minutes=5, seconds=START_S)
        time.sleep(max(30.0, (nxt - now).total_seconds()))


def status():
    st = json.load(open(f"{ST}/state.json")); bt = json.load(open(f"{ST}/backtest.json"))["strategies"]
    for k, x in sorted(st["strategies"].items(), key=lambda kv: bt.get(kv[0], {}).get("tier", "Z")):
        print(f"{bt.get(k, {}).get('tier', '?')} {k:38s} live Lighter {x['eq']['lighter'] - 1:+.3%} HL {x['eq']['hyperliquid'] - 1:+.3%} bars {x['bars']} open {sum(1 for p in x['pos'].values() if p)}")


def holdout():
    from zoo import holdout as HO
    reg = R.load(); fr = HO.frames(sorted({v["tf"] for v in reg.values()}))
    res = HO.run(reg, fr)
    p = f"{ST}/backtest.json"; bt = json.load(open(p))
    for k, r in res.items():
        if k in bt["strategies"]: bt["strategies"][k]["holdout"] = r
    from zoo import evaluate as E
    for k, v in bt["strategies"].items():
        v.setdefault("tier_base", v["tier"]); v["tier"], v["demoted"] = E.final_tier(v["tier_base"], v.get("holdout"))
    bt["tier_rule"] = "A: IS and OOS net > 0, OOS MDD within 5% | B: OOS net > 0, OOS MDD within 15% | C: rest | then holdout (Oct, unseen) worse than -2% -> one tier down"
    bt["holdout_ran_at"] = str(pd.Timestamp.now("UTC")); bt["holdout_note"] = "2026-10-01 -> now, Hyperliquid candles + Binance OI + HL funding; never used for parameters or tiers"
    jdump(bt, p)
    for k, r in sorted(res.items(), key=lambda kv: bt["strategies"][kv[0]]["tier"]):
        h = r["lighter"]; print(f"{bt['strategies'][k]['tier_base']}->{bt['strategies'][k]['tier']} {bt['strategies'][k]['name'][:38]:38s} holdout from {h['from'][:10]} Lighter {h['net']:+.2%} MDD {h['mdd']:.1%} tr {h['trades']} | HL {r['hyperliquid']['net']:+.2%} | OOS was {bt['strategies'][k]['lighter']['oos']['net']:+.1%}")


def main():
    ap = argparse.ArgumentParser(); sp = ap.add_subparsers(dest="cmd", required=True)
    for c in ("backtest", "holdout", "run", "once", "status"): sp.add_parser(c)
    a = ap.parse_args()
    if a.cmd == "backtest": backtest()
    elif a.cmd == "holdout": holdout()
    elif a.cmd == "run": run_loop()
    elif a.cmd == "once": cycle()
    else: status()


if __name__ == "__main__":
    main()
