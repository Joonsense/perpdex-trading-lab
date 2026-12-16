"""LIVE PAPER RUN of the event-count compounding engine. NO ORDERS, NO DEPOSITS, NO KEYS. Public read-only APIs only.
Each run (hourly): pull realized hourly funding (HL, Lighter, dYdX, Aster) -> settle virtual funding pair -> breakeven rotation rule
(W/Hh/m tuned on IS, results/best_params.json) -> consume closed liq-fade paper trades from ../backtest/state (15m signal loop)
-> accrue lending 5% APY per hour -> reinvest (2% band, min order) -> append state/equity_log.csv + state/events.csv."""
import os, sys, json, time, requests, numpy as np, pandas as pd
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, HERE)
import sim
from fetch_funding import LIGHTER_ID, S as HTTP
ST = f"{HERE}/state"; os.makedirs(ST, exist_ok=True); LIVE = f"{HERE}/data/live"; os.makedirs(LIVE, exist_ok=True)
BP = json.load(open(f"{HERE}/results/best_params.json")); P = dict(sim.DEFAULT, **BP, capital=10_000)
# sizing for liq-fade bets: chosen on IS in sizing_study.py (results/paper_sizing.json); fallback = fixed_fraction
SZ_P = f"{HERE}/results/paper_sizing.json"; SZ = json.load(open(SZ_P)) if os.path.exists(SZ_P) else dict(sizing="fixed_fraction"); P.update(SZ)
# ---- validated alts (alt_validate.py, 2026-10-16): pass IS+OOS net>0, MDD>-5%, 2x-slip stress. Capital capped per alt. ----
ALT_CFG = json.load(open(f"{HERE}/results/alt_universe.json"))
for _c, _a in ALT_CFG["coins"].items():
    LIGHTER_ID[_c] = _a["lighter_id"]; sim.BASE_SLIP[_c] = _a["half_spread"]; sim.DEPTH10[_c] = _a["depth10"]
ALL_COINS = list(sim.COINS) + list(ALT_CFG["coins"])
HOLD = {"aster"}   # owner 2026-10-20: terms hold, no Aster calls; its pairs stay in the list (st['cur'] is an index) but are never picked
def coin_venues(c): return ALT_CFG["coins"][c]["venues"] if c in ALT_CFG["coins"] else sim.VENUES
MODES = json.load(open(f"{HERE}/results/sizing_modes.json")) if os.path.exists(f"{HERE}/results/sizing_modes.json") else {}

def bet_size(p, E, z):
    """z: sizing state dict(locked, rpeak, am). Mirrors sim.simulate bet_size."""
    E0 = P["capital"]; R = E - z["locked"]; g = R / E0; m = p["sizing"]
    if m == "fixed_fraction": n = P["liq_frac"] * E
    elif m == "fixed_amount": n = P["liq_frac"] * E0
    elif m == "power": n = P["liq_frac"] * E0 * (g ** p.get("k", 0.7) if g >= 1 else g)
    else: n = min(P["liq_frac"] * E0 * z["am"], 2 * P["liq_frac"] * R)
    if p.get("dd_cut") is not None and R < z["rpeak"] * (1 - p["dd_cut"]): n *= p.get("dd_cut_mult", 0.5)
    return n

def after_trade(p, z, g):
    z["am"] = min(z["am"] * (1 + p.get("am_up", 0.1)), p.get("am_max", 2.0)) if g > 0 else max(z["am"] * (1 - p.get("am_down", 0.25)), p.get("am_min", 0.5))

def ratchet(p, z, E):
    if E > z["hwm"]: z["locked"] += p.get("lock", 0.0) * (E - z["hwm"]); z["hwm"] = E
    z["rpeak"] = max(z["rpeak"], E - z["locked"])
LIQ_CSV = f"{HERE}/../backtest/state/paper_trades.csv"

def recent(venue, coin, since):
    t0 = int(since.timestamp())
    if venue == "hyperliquid":
        d = requests.post("https://api.hyperliquid.xyz/info", json={"type": "fundingHistory", "coin": coin, "startTime": t0 * 1000}, timeout=20).json()
        return pd.Series({pd.Timestamp(x["time"], unit="ms", tz="UTC").floor("h"): float(x["fundingRate"]) for x in d})
    if venue == "lighter":
        d = HTTP.get("https://mainnet.zklighter.elliot.ai/api/v1/fundings", params=dict(market_id=LIGHTER_ID[coin], resolution="1h", start_timestamp=t0, end_timestamp=int(time.time()), count_back=1000), timeout=20).json()
        return pd.Series({pd.Timestamp(x["timestamp"], unit="s", tz="UTC"): (1 if x["direction"] == "long" else -1) * float(x["rate"]) / 100 for x in d.get("fundings", [])})
    if venue == "dydx":
        d = HTTP.get(f"https://indexer.dydx.trade/v4/historicalFunding/{coin}-USD", params=dict(limit=100), timeout=20).json()["historicalFunding"]
        return pd.Series({pd.Timestamp(x["effectiveAt"]).floor("h"): float(x["rate"]) for x in d})
    d = HTTP.get("https://fapi.asterdex.com/fapi/v1/fundingRate", params=dict(symbol=coin + "USDT", startTime=t0 * 1000, limit=100), timeout=20).json()
    return pd.Series({pd.Timestamp(x["fundingTime"], unit="ms", tz="UTC").floor("h"): float(x["fundingRate"]) for x in d})

def funding_history(now):
    out = {}
    for c in ALL_COINS:
        for v in coin_venues(c):
            p = f"{LIVE}/{v}_{c}.pkl"
            if os.path.exists(p): s = pd.read_pickle(p)
            elif c in ALT_CFG["coins"]: s = pd.read_pickle(f"{HERE}/data/alt/{v}_{c}.pkl"); s.index = s.index.floor("h")
            else:
                s = pd.read_pickle(f"{sim.BT}/data/clean/{c}_hlfund.pkl").fundingRate if v == "hyperliquid" else pd.read_pickle(f"{HERE}/data/{v}_{c}.pkl")
                s.index = s.index.floor("h")
            try:
                if v in HOLD: raise RuntimeError("venue on hold")
                n = recent(v, c, now - pd.Timedelta(hours=72)); s = pd.concat([s[~s.index.isin(n.index)], n]).sort_index()
            except Exception as ex:
                print("fetch fail", v, c, ex)
            s = s[~s.index.duplicated(keep="last")]; s = s[s.index >= now - pd.Timedelta(days=60)]; s.to_pickle(p); out[(v, c)] = s
    return out

def main():
    now = pd.Timestamp.now("UTC").floor("h"); last_done = now - pd.Timedelta(hours=1)   # settle only completed hours
    st_p = f"{ST}/engine_state.json"
    st = json.load(open(st_p)) if os.path.exists(st_p) else dict(C=P["capital"] * (1 - P["rL"]) - P["transfer_usd"], F=0.0, L=P["capital"] * P["rL"], cur=None, N=0.0,
                                                                last_hour=str(last_done - pd.Timedelta(hours=1)), liq_seen=0, started=str(now),
                                                                ev=dict(fund_settle=0, liq_close=0, lend_tick=0, reinvest=0, rotations=0, enters=0, exits=0))
    z = st.setdefault("sizing_state", dict(locked=0.0, hwm=P["capital"], rpeak=P["capital"], am=1.0)); st["sizing_mode"] = SZ
    # shadow books: same paper liq trades sized by every candidate mode (liq P&L only, on a $10k notional base)
    sh = st.setdefault("shadow", {n: dict(E=P["capital"], locked=0.0, hwm=P["capital"], rpeak=P["capital"], am=1.0, n=0) for n in MODES})
    FH = funding_history(now)
    pairs = [(c, lv, sv) for c in ALL_COINS for lv in coin_venues(c) for sv in coin_venues(c) if lv != sv]
    hours = pd.date_range(pd.Timestamp(st["last_hour"]) + pd.Timedelta(hours=1), last_done, freq="1h")
    lend_h = (1 + P["lend_apy"]) ** (1 / 8760) - 1; evlog = []
    D = sim.Data.__new__(sim.Data); D.pairs = pairs
    D.fee_pair = np.array([sim.TAKER[lv] + sim.TAKER[sv] for c, lv, sv in pairs]); D.base_pair = np.array([sim.BASE_SLIP[c] * (sim.SLIP_VMULT[lv] + sim.SLIP_VMULT[sv]) for c, lv, sv in pairs])
    D.imp_pair = np.array([0.001 * (1 / np.sqrt(sim.DEPTH10[c] * sim.DEPTH_VMULT[lv]) + 1 / np.sqrt(sim.DEPTH10[c] * sim.DEPTH_VMULT[sv])) for c, lv, sv in pairs])
    for h in hours:
        def rate(v, c): return float(FH[(v, c)].get(h, 0.0))
        st["C"] += st["C"] * lend_h; st["ev"]["lend_tick"] += 1
        if st["cur"] is not None:
            c, lv, sv = pairs[st["cur"]]; g = st["N"] * (rate(sv, c) - rate(lv, c)); st["F"] += g
            if g: st["ev"]["fund_settle"] += 1; evlog.append(dict(hour=h, event="funding", pair=f"{c} L:{lv} S:{sv}", usd=g))
        win = pd.date_range(h - pd.Timedelta(hours=P["W"] - 1), h, freq="1h")
        TR = np.array([np.mean([float(FH[(sv, c)].get(t, 0)) - float(FH[(lv, c)].get(t, 0)) for t in win]) for c, lv, sv in pairs]) if len(hours) <= 3 or h == hours[-1] else None
        if TR is None: continue   # catch-up mode: settle only, decide on the latest hour
        TR = np.where([lv in HOLD or sv in HOLD for c, lv, sv in pairs], -1.0, TR)   # held venue: never entered, a held pair exits
        E = st["C"] + st["F"] + st["L"]; cur = st["cur"]; ratchet(SZ, z, E)
        Nn = (P["wF"] * (E - z["locked"]) if cur is None else st["F"]) * P["lev"] / 2
        capN = np.array([min(Nn, ALT_CFG["cap_frac"] * E * P["lev"] / 2) if c in ALT_CFG["coins"] else Nn for c, lv, sv in pairs])
        rtv = np.array([D.rt(n, P)[k] for k, n in enumerate(capN)]); Nn_all = capN
        best = int(np.argmax(TR * P["Hh"] - P["m"] * rtv / 2)); tc = 2 * P["transfer_usd"] / Nn
        if cur is None:
            Nn = Nn_all[best]; tc = 2 * P["transfer_usd"] / Nn
            if TR[best] * P["Hh"] > P["m"] * (rtv[best] + tc):
                cap = Nn * 2 / P["lev"]; st["C"] -= cap + 2 * P["transfer_usd"]; st["F"] = cap - rtv[best] / 2 * Nn; st["N"] = Nn; st["cur"] = best; st["ev"]["enters"] += 1
                evlog.append(dict(hour=h, event="enter", pair=" ".join(pairs[best]), usd=-rtv[best] / 2 * Nn))
        else:
            vo = set(pairs[cur][1:]); vn = set(pairs[best][1:]); nv = len(vn - vo)
            if TR[cur] * P["Hh"] * st["N"] < -rtv[cur] / 2 * st["N"]:
                st["F"] -= rtv[cur] / 2 * st["N"]; st["C"] += st["F"] - 2 * P["transfer_usd"]; st["F"] = 0; st["N"] = 0; st["cur"] = None; st["ev"]["exits"] += 1
                evlog.append(dict(hour=h, event="exit", pair=" ".join(pairs[cur]), usd=0))
            elif best != cur and (TR[best] - TR[cur]) * P["Hh"] > P["m"] * (rtv[cur] / 2 + rtv[best] / 2 + nv * P["transfer_usd"] / st["N"]):
                cost = (rtv[cur] + rtv[best]) / 2 * st["N"] + nv * P["transfer_usd"]; st["F"] -= cost; st["cur"] = best; st["ev"]["rotations"] += 1
                evlog.append(dict(hour=h, event="rotate", pair=" ".join(pairs[best]), usd=-cost))
            if st["cur"] is not None:
                tgt = st["F"] * P["lev"] / 2
                if pairs[st["cur"]][0] in ALT_CFG["coins"]: tgt = min(tgt, ALT_CFG["cap_frac"] * E * P["lev"] / 2)
                d = tgt - st["N"]
                if abs(d) > P["reinvest_band"] * st["N"] and abs(d) >= 10:
                    c, lv, sv = pairs[st["cur"]]; rc = sim.leg_cost(c, lv, abs(d), P) + sim.leg_cost(c, sv, abs(d), P)
                    st["F"] -= rc; st["N"] = tgt; st["ev"]["reinvest"] += 1; evlog.append(dict(hour=h, event="reinvest", pair=" ".join(pairs[st["cur"]]), usd=-rc))
    # liquidation-fade sleeve: consume closed paper trades from the existing 15m signal loop (already net of fee+slip, per unit notional)
    if os.path.exists(LIQ_CSV):
        t = pd.read_csv(LIQ_CSV, skiprows=1, header=None, engine="python", names=["event","coin","strategy","side","H","entry_bar","entry_px","status","opened_at","bars_held","exit_bar","exit_px","pnl"]); t = t[(t.event == "close") & (t.strategy == "liq_fade")]
        for _, r in t.iloc[st["liq_seen"]:].iterrows():
            notional = bet_size(SZ, st["C"] + st["F"] + st["L"], z); g = notional * float(r.pnl); st["L"] += g; st["ev"]["liq_close"] += 1
            after_trade(SZ, z, g); ratchet(SZ, z, st["C"] + st["F"] + st["L"])
            for n, b in sh.items():
                pm = MODES[n]; gn = bet_size(pm, b["E"], b) * float(r.pnl); b["E"] += gn; b["n"] += 1; after_trade(pm, b, gn); ratchet(pm, b, b["E"])
            evlog.append(dict(hour=now, event="liq_close", pair=r.coin, usd=g))
        st["liq_seen"] = len(t)
    st["last_hour"] = str(last_done); json.dump(st, open(st_p, "w"), indent=1, default=str)
    E = st["C"] + st["F"] + st["L"]; ev = st["ev"]; pay = ev["fund_settle"] + ev["liq_close"]
    row = dict(time=str(now), equity=E, lending=st["C"], funding=st["F"], liq=st["L"], pair=" ".join(pairs[st["cur"]]) if st["cur"] is not None else "-",
               sizing=SZ.get("sizing"), locked=z["locked"], payout_events=pay, per_event_bps=((E / P["capital"]) ** (1 / max(pay, 1)) - 1) * 1e4, **ev)
    pd.DataFrame([row]).to_csv(f"{ST}/equity_log.csv", mode="a", header=not os.path.exists(f"{ST}/equity_log.csv"), index=False)
    if evlog:   # idempotent: never append a (hour,event,pair) row that already exists
        ep = f"{ST}/events.csv"; new = pd.DataFrame(evlog); new["hour"] = new["hour"].astype(str)
        if os.path.exists(ep):
            old = pd.read_csv(ep, dtype=str); k = set(zip(old.hour, old.event, old.pair))
            new = new[[(h, e, p) not in k for h, e, p in zip(new.hour, new.event, new.pair)]]
        if len(new): new.to_csv(ep, mode="a", header=not os.path.exists(ep), index=False)
    print(f"{now:%Y-%m-%d %H:%M} UTC = {now.tz_convert('Asia/Seoul'):%m-%d %H:%M} KST | equity ${E:,.2f} ({E / P['capital'] - 1:+.3%}) | pair {row['pair']} | events {pay} | per-event {row['per_event_bps']:.3f}bp")
    print("NOTE: paper only. No orders, deposits or sign-ups are ever made.")

if __name__ == "__main__":
    main()
