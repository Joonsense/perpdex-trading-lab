#!/usr/bin/env python3
"""PAPER-TRADING signal generator (no orders, no keys, no accounts).

Strategies (each tracked independently, at most one open paper position per coin per strategy):
  liq_fade    Liquidation-cascade fade, 15m bars, k=4 oi_drop=2% H=4 bars. OOS-surviving candidate.
  oi_squeeze  OI + funding squeeze, 15m evaluation of the 1h rule, k=1 oi_th=3% H=8h. Promoted from [watch] on 2026-10-20.
  orb         Opening-range breakout, 5m bars, NY session, or_min=30 (strategies.orb, same function as the backtest).
              Became positive under Lighter costs in the 2026-10-19 recalculation (~/docs/lighter-fee-recalc-2026-10-19.md).
Data: Hyperliquid public info API (candles, funding history, current OI snapshot). OI history: each run appends an
OI snapshot to state/oi_snapshots.csv (HL has no OI history endpoint).
ORB replay: each run recomputes strategies.orb over the last day of closed 5m bars and records every position change
since the previous run at the close of the bar where it happened (the backtest's fill price). No look-ahead: the
signal at bar t only uses bars <= t. Reporting is up to 15 minutes late, prices are not.
Costs: every closed trade gets a net result per venue from venue_costs.py (local swan API: taker fee +
slippage/spread per side, entry snapshot + exit snapshot). Price PnL is measured on Hyperliquid candles for all venues.
Ledger: state/paper_trades_v2.jsonl (one closed trade per line). state/paper_trades.csv is the frozen pre-2026-10-20 log.
--dry: compute and print only, write nothing.
"""
import argparse, json, os, time
import numpy as np, pandas as pd, requests
import strategies, venue_costs as vc
HL = "https://api.hyperliquid.xyz/info"
COINS = ["BTC", "ETH", "SOL", "XRP", "DOGE", "SUI"]
LIQ = dict(k=4.0, oi_drop=0.02, H=4)          # chosen in-sample (Oct25-Jun26), validated OOS (Jun-Sep26)
SQZ = dict(k=1.0, oi_th=0.03, H=8)            # 1h rule; H in hours -> 32 bars of 15m
ORB = dict(or_min=30, anchor="ny")            # IS-selected params (results/summary.csv)
ST = os.path.join(os.path.dirname(os.path.abspath(__file__)), "state"); os.makedirs(ST, exist_ok=True)
LEDGER = f"{ST}/paper_trades_v2.jsonl"; BOOK = f"{ST}/open_positions.json"; ORB_ST = f"{ST}/orb_state.json"

def post(b, tries=4):
    """HL info call. A 429 (shared rate limit with the live job and zoo) used to kill the whole 15-minute cycle: 218 lost
    cycles to 2026-11-01 and a false 'signals job down' alert each time the log went quiet 45 min. Back off and retry."""
    for i in range(tries):
        r = requests.post(HL, json=b, timeout=20)
        if r.status_code == 429 and i < tries - 1: time.sleep(2 * 3 ** i); continue   # 2, 6, 18 s
        r.raise_for_status(); return r.json()

def candles(coin, iv, days):
    now = int(time.time() * 1000)
    d = post({"type": "candleSnapshot", "req": {"coin": coin, "interval": iv, "startTime": now - days * 86400000, "endTime": now}})
    df = pd.DataFrame(d); df.index = pd.to_datetime(df.t, unit="ms", utc=True)
    df = df[["o", "h", "l", "c", "v"]].astype(float).rename(columns=dict(o="open", h="high", l="low", c="close", v="volume"))
    return df.iloc[:-1]   # drop the still-forming candle

def funding_z(coin):
    t = int(time.time() * 1000) - 62 * 86400000; rows = []
    while True:
        d = post({"type": "fundingHistory", "coin": coin, "startTime": t})
        if not d: break
        rows += d; t = d[-1]["time"] + 1
        if len(d) < 500: break
    f = pd.Series([float(x["fundingRate"]) for x in rows], index=pd.to_datetime([x["time"] for x in rows], unit="ms", utc=True))
    a = f.rolling(24).mean(); z = (a - a.rolling(720, min_periods=200).mean()) / a.rolling(720, min_periods=200).std()
    return float(z.iloc[-1])

def snapshot_oi(dry):
    meta, ctx = post({"type": "metaAndAssetCtxs"})
    names = [u["name"] for u in meta["universe"]]
    ts = pd.Timestamp.now("UTC").floor("min"); rows = []
    for n, c in zip(names, ctx):
        if n in COINS: rows.append(dict(time=ts, coin=n, oi_usd=float(c["openInterest"]) * float(c["markPx"])))
    p = f"{ST}/oi_snapshots.csv"; new = pd.DataFrame(rows)
    if dry:
        old = pd.read_csv(p, parse_dates=["time"]) if os.path.exists(p) else pd.DataFrame(columns=new.columns)
        return pd.concat([old, new], ignore_index=True)
    new.to_csv(p, mode="a", header=not os.path.exists(p), index=False)
    return pd.read_csv(p, parse_dates=["time"])

def oi_change(s, coin, hours):
    x = s[s.coin == coin].set_index("time").oi_usd.sort_index()
    if len(x) < 2 or (x.index[-1] - x.index[0]) < pd.Timedelta(hours=hours) * 0.9: return None
    past = x[x.index <= x.index[-1] - pd.Timedelta(hours=hours) * 0.9]
    return float(x.iloc[-1] / past.iloc[-1] - 1) if len(past) else None

def oi_change_binance(coin, hours):
    try:
        r = requests.get("https://fapi.binance.com/futures/data/openInterestHist", params=dict(symbol=coin + "USDT", period="15m", limit=hours * 4 + 1), timeout=15).json()
        v = [float(x["sumOpenInterestValue"]) for x in r]; return v[-1] / v[0] - 1
    except Exception:
        return None

def load_json(p, default):
    return json.load(open(p)) if os.path.exists(p) else default

def costs_now(snap, coin):
    return {v: round(c, 4) for v, (c, _) in vc.all_side_costs(snap, coin).items()}

def open_pos(book, log, coin, strategy, side, H, bar, px, snap, now):
    p = dict(coin=coin, strategy=strategy, side=int(side), H=H, entry_bar=str(bar), entry_px=float(px), status="open",
             opened_at=str(now), cost_in=costs_now(snap, coin), cost_in_at=snap.get("fetched_at"))
    book.append(p); log.append(("open", p))

def close_pos(p, bar, px, reason, snap, closed, log):
    gross = p["side"] * (float(px) / p["entry_px"] - 1) * 1e4
    cout = costs_now(snap, p["coin"]); cin = p.get("cost_in") or {}
    net = {v: round(gross - cin.get(v, cout[v]) - cout[v], 3) for v in cout}
    basis = {v: b for v, (_, b) in vc.all_side_costs(snap, p["coin"]).items()}
    row = dict(closed_at=str(pd.Timestamp.now("UTC")), strategy=p["strategy"], coin=p["coin"], side=p["side"],
               entry_bar=p["entry_bar"], entry_px=p["entry_px"], exit_bar=str(bar), exit_px=float(px), exit_reason=reason,
               gross_bps=round(gross, 3), net_bps=net, cost_basis=basis, display_only=[v for v, x in snap["venues"].items() if x.get("display_only")],
               cost_in_at=p.get("cost_in_at"), cost_out_at=snap.get("fetched_at"), cost_origin=snap.get("origin"), backfilled=False)
    p["status"] = "closed"; closed.append(row); log.append(("close", row))

def orb_replay(coin, book, ost, snap, now, closed, log):
    df = candles(coin, "5m", 1)
    pos = strategies.orb(df, coin, **ORB); idx = df.index; c = df.close.values
    s = ost.get(coin)
    if s is None or pd.Timestamp(s["last_bar"]) < idx[0]:
        note = "init" if s is None else "gap>1d, re-armed"
        ost[coin] = dict(last_bar=str(idx[-1]), pos=int(pos[-1]))
        for p in [p for p in book if p["coin"] == coin and p["strategy"] == "orb" and p["status"] == "open"]:
            close_pos(p, idx[-1], c[-1], "gap", snap, closed, log)
        return f"orb {note} pos {int(pos[-1])}"
    last = pd.Timestamp(s["last_bar"]); prev = s["pos"]; changes = 0
    for i in np.where(idx > last)[0]:
        p_new = int(pos[i])
        if p_new == prev: continue
        for p in [p for p in book if p["coin"] == coin and p["strategy"] == "orb" and p["status"] == "open"]:
            close_pos(p, idx[i], c[i], "signal_flat" if p_new == 0 else "signal_flip", snap, closed, log)
        if p_new != 0: open_pos(book, log, coin, "orb", p_new, None, idx[i], c[i], snap, now)
        prev = p_new; changes += 1
    ost[coin] = dict(last_bar=str(idx[-1]), pos=int(prev))
    return f"orb pos {prev:+d}" + (f" ({changes} change)" if changes else "")

def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--oi-source", choices=["hl", "binance"], default="hl"); ap.add_argument("--dry", action="store_true")
    a = ap.parse_args()
    snap = _dry_snapshot() if a.dry else vc.snapshot()
    snaps = snapshot_oi(a.dry); book = [p for p in load_json(BOOK, []) if p.get("status") == "open"]; ost = load_json(ORB_ST, {})
    now = pd.Timestamp.now("UTC"); log = []; closed = []
    for coin in COINS:
        k = candles(coin, "15m", 40); c = k.close
        r1 = c.iloc[-1] / c.iloc[-5] - 1
        sd = c.pct_change().rolling(96 * 30, min_periods=500).std().iloc[-1] * 2
        z = r1 / sd if sd and sd > 0 else 0
        doi = oi_change_binance(coin, 1) if a.oi_source == "binance" else oi_change(snaps, coin, 1)
        doi4 = oi_change_binance(coin, 4) if a.oi_source == "binance" else oi_change(snaps, coin, 4)
        fz = funding_z(coin); px = float(c.iloc[-1]); bar = c.index[-1]
        # timed exits (liq_fade, oi_squeeze)
        for p in [p for p in book if p["coin"] == coin and p["status"] == "open" and p["strategy"] in ("liq_fade", "oi_squeeze")]:
            held = int((bar - pd.Timestamp(p["entry_bar"])) / pd.Timedelta("15min"))
            if held >= p["H"]: close_pos(p, bar, px, f"timeout_{held}bars", snap, closed, log)
        sigs = []
        if doi is not None and z < -LIQ["k"] and doi < -LIQ["oi_drop"]: sigs.append(("liq_fade", 1, LIQ["H"]))
        elif doi is not None and z > LIQ["k"] and doi < -LIQ["oi_drop"]: sigs.append(("liq_fade", -1, LIQ["H"]))
        if doi4 is not None and fz < -SQZ["k"] and doi4 > SQZ["oi_th"] and c.iloc[-1] > c.iloc[-17]: sigs.append(("oi_squeeze", 1, SQZ["H"] * 4))
        elif doi4 is not None and fz > SQZ["k"] and doi4 > SQZ["oi_th"] and c.iloc[-1] < c.iloc[-17]: sigs.append(("oi_squeeze", -1, SQZ["H"] * 4))
        for name, side, H in sigs:
            if not any(p["coin"] == coin and p["strategy"] == name and p["status"] == "open" for p in book):
                open_pos(book, log, coin, name, side, H, bar, px, snap, now)
        try:
            orb_note = orb_replay(coin, book, ost, snap, now, closed, log)
        except Exception as e:
            orb_note = f"orb error {type(e).__name__}: {e}"
        sig_txt = ", ".join(f"{n} {'LONG' if s > 0 else 'SHORT'}" for n, s, _ in sigs) or "-"
        print(f"{bar} {coin:5s} px {px:<10g} 1h z {z:+.2f} | OI 1h {('n/a' if doi is None else f'{doi:+.2%}')} 4h {('n/a' if doi4 is None else f'{doi4:+.2%}')} | fundZ {fz:+.2f} | signal: {sig_txt} | {orb_note}")
        time.sleep(0.3)   # spread HL requests (SWAN engine shares this IP)
    for kind, x in log:
        print(f"  {kind:5s} {x['strategy']:10s} {x['coin']:5s} {'LONG' if x['side'] > 0 else 'SHORT'} entry {x['entry_px']}" + (f" exit {x['exit_px']} gross {x['gross_bps']:+.1f}bp | " + " ".join(f"{v} {n:+.1f}" for v, n in x["net_bps"].items()) if kind == "close" else ""))
    print(f"venue costs: {snap.get('origin')} @ {snap.get('fetched_at')}")
    if a.dry:
        print("DRY RUN: nothing written."); return
    json.dump([p for p in book if p["status"] == "open"], open(BOOK, "w"), indent=1, default=str)
    json.dump(ost, open(ORB_ST, "w"), indent=1)
    if closed:
        with open(LEDGER, "a") as f:
            for r in closed: f.write(json.dumps(r) + "\n")
    rows = [json.loads(l) for l in open(LEDGER)] if os.path.exists(LEDGER) else []
    for s in sorted({r["strategy"] for r in rows}):
        rr = [r for r in rows if r["strategy"] == s]; g = np.array([r["gross_bps"] for r in rr])
        best = max(rr[0]["net_bps"], key=lambda v: np.mean([r["net_bps"].get(v, np.nan) for r in rr]))
        print(f"paper {s}: closed {len(rr)} | gross {g.mean():+.1f}bp | best venue {best} {np.mean([r['net_bps'][best] for r in rr]):+.1f}bp | win {np.mean(g > 0):.0%}")
    print("NOTE: paper only. No orders are ever sent.")

def _dry_snapshot():
    try:
        s = vc.fetch(); s["origin"] = "live (dry, not cached)"; return s
    except Exception as e:
        s = load_json(vc.CACHE, None)
        return dict(s, origin=f"cache (dry, {e})") if s else {"fetched_at": None, "origin": "default (dry)", "venues": vc.FALLBACK}

if __name__ == "__main__":
    main()
