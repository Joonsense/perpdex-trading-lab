#!/usr/bin/env python3
"""shadow: run every shadow-mode wallet the way a live account would trade it, without sending anything. PAPER ONLY.

Each cycle (5 min) per wallet (config/accounts.json mode=shadow, config/wallets.json members):
  1. target per (venue, coin) in USD = sum over members of their current position x the member's slice of capital
       zoo strategy   position (-1..1) per coin x leverage x slice / coins in its basket (pair: ETH +p/2 x slice, BTC -p/2 x slice;
                      funding carry skipped: no spot leg here)
       engine book    its open positions scaled by slice / book equity, on the book's own venue (hedge: both legs)
     Members net out inside one account (a long and a short on the same coin cost no fees), as they would on a venue.
  2. difference to the shadow position -> swan.order.v1 intent -> venue grid (tick, lot, minimum) -> ShadowAdapter
     (IOC against the live public book inside a protective limit, taker fee) -> state/exec/fills.jsonl
  3. hourly: funding on open shadow positions (state/exec/funding.jsonl), smart money (HL leaderboard), yield candidates,
     and read-only snapshots of any real account registered by public address.
  shadow.py once | run | status
"""
import argparse, json, math, os, sys, time, traceback
import numpy as np
SW = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
sys.path.insert(0, os.path.join(SW, "lib"))
from swanperp import venues as V          # noqa: E402
from onchain import specs as OS           # noqa: E402
from exec import intent as I, adapters as A, ledger as L, track as T   # noqa: E402

LIVE = False
ST = f"{SW}/state/exec"; FILLS = f"{ST}/fills.jsonl"; FUND = f"{ST}/funding.jsonl"
ZOO_COINS = ["BTC", "ETH", "SOL", "XRP", "DOGE", "SUI"]


def log(m): print(f"{time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())} {m}", flush=True)


def _j(p, d=None):
    try: return json.load(open(p))
    except Exception: return d   # noqa: BLE001


def jdump(o, p):
    os.makedirs(os.path.dirname(p), exist_ok=True); t = p + ".tmp"; json.dump(o, open(t, "w"), indent=1, default=str); os.replace(t, p)


def members(w, wcfg, bt, gov):
    """[(member id, kind)] of a wallet: zoo strategies of its tiers (not suspended) + its engine books."""
    sus = (gov or {}).get("suspended") or {}
    z = [(k, "zoo") for k, v in sorted(bt.items()) if v["tier"] in wcfg["zoo_tiers"] and k not in sus]
    gone = {e for c in wcfg.get("changes") or [] for e in c.get("removed", [])}   # audit F07: same membership as zoo.wallets.rollup
    return z + [(e, "engine") for e in wcfg.get("engines", []) if e not in gone]


# audit F02: the backtest prices funding carry as perp short + spot long (price P&L zeroed, hedge cost added). Shadow has no
# spot leg, so following it would trade a naked directional short. It stays out of the account until a two-leg path exists.
UNHEDGED = {"funding_carry_delta_neutral"}


def member_targets(mid, kind, venue, slice_usd, lev, zoo_state, engine_states, specs=None):
    """{(venue, coin): ("usd" | "qty", signed amount)} for one member (+ long). Zoo members are sized in USD (converted at
    the live mid); engine books in base quantity, so a hedge's two legs stay equal (rounded to the coarser lot)."""
    out = {}
    def add(k, unit, x):
        u, y = out.get(k, (unit, 0.0)); out[k] = (unit, y + x)
    if kind == "zoo":
        if mid in UNHEDGED: return out
        pos = ((zoo_state.get("strategies") or {}).get(mid) or {}).get("pos") or {}
        if "PAIR" in pos:   # audit F03: the model books 0.5 x (ETH - BTC), so each leg carries half the slice
            p = pos["PAIR"] or 0.0
            if p: add((venue, "ETH"), "usd", 0.5 * p * lev * slice_usd); add((venue, "BTC"), "usd", -0.5 * p * lev * slice_usd)
            return out
        n = max(len(pos), 1)
        for c, p in pos.items():
            if p: add((venue, c), "usd", p * lev * slice_usd / n)
        return out
    eng, book = mid.split(":", 1)
    st = engine_states.get(eng) or {}
    if eng in ("micro_scalp", "quant"):
        b = (st.get("books") or {}).get(book)
        if not b or not b.get("equity"): return out
        k = slice_usd / b["equity"]
        for p in b.get("positions") or []:
            add((b["venue"], p["coin"]), "qty", p["side"] * p["qty"] * k)
    elif eng == "hedge_volume":
        b = (st.get("books") or {}).get(book)
        if not b or not b.get("pos") or not b.get("equity"): return out
        p = b["pos"]; q = p["qty"] * slice_usd / b["equity"]
        step = max(float(((specs or {}).get(v) or {}).get(p["coin"], {}).get("step") or 0.0) for v in ("extended", "lighter"))
        if step > 0: q = math.floor(q / step + 1e-9) * step
        add(("extended", p["coin"]), "qty", p["dir"] * q); add(("lighter", p["coin"]), "qty", -p["dir"] * q)
    return out


def entry_gate(st, wid, member, coin, sign, filt, now_b):
    """Learned filter (state/learn/filters.json, validated out of sample only), applied at ENTRY like in the backtest: when a
    member's target on a coin turns on (or flips) while the market sits in an excluded bucket, that whole trade is skipped
    until the member goes flat again. Positions already held are never cut by a filter."""
    key = f"{wid}|{member}|{coin}"; seen = st.setdefault("gate_seen", {}); blk = st.setdefault("gate_blocked", {})
    if sign == 0:
        seen.pop(key, None); blk.pop(key, None); return True
    if not st.get("gate_init_done") and key not in seen:      # first cycle after a fresh state: held, not a new entry
        seen[key] = sign; blk[key] = False; return True
    if seen.get(key) != sign:
        seen[key] = sign
        rules = (filt.get(member) or {}).get("rules") or []
        b = (now_b or {}).get(coin) or {}
        hit = [r for r in rules if (b.get(r["dim"][2:]) if r["dim"].startswith("f_") else ("long" if sign > 0 else "short")) == r["bucket"]]
        blk[key] = bool(hit)
        if hit:
            L.append(os.environ.get("SHADOW_BLOCKED_LOG", f"{SW}/state/learn/blocked.jsonl"), [dict(ts=round(time.time(), 3), wallet=wid, strategy=member, coin=coin, side=sign,
                                                                rules=hit, buckets=b)])
            log(f"{wid} {member} {coin}: entry skipped by learned filter {hit}")
    return not blk.get(key)


# ---------------- pre-trade risk (Codex review 2026-10-21: freshness, exposure caps, readable reasons) ----------------
FRESH = {"zoo": ("state/zoo/state.json", 15 * 60), "micro_scalp": ("state/micro_scalp/state.json", 45 * 60),
         "quant": ("state/quant/state.json", 15 * 60), "hedge_volume": ("state/hedge_volume/state.json", 3 * 3600),
         "specs": ("state/onchain/specs.json", 24 * 3600)}
RISK_LOG = f"{ST}/risk_events.jsonl"


def stale_sources(now=None):
    """Sources older than their limit: a wallet does not trade on stale inputs (it holds what it has)."""
    now = now or time.time(); out = []
    for name, (path, lim) in FRESH.items():
        p = f"{SW}/{path}"
        age = now - os.path.getmtime(p) if os.path.exists(p) else None
        if age is None or age > lim: out.append(f"{name} {'없음' if age is None else f'{age / 60:.0f}분 지남'}")
    return out


def cap_targets(tg, mids, capital, max_coin_net_frac=1.0, max_gross_lev=3.0):
    """Scale a wallet's targets so that per coin the net exposure across venues <= max_coin_net_frac x capital and the
    wallet's gross <= max_gross_lev x capital. Hedge legs (opposite sides, two venues) net out per coin, as they should.
    Returns (targets, [reasons])."""
    def usd(k, d): return d.get("qty", 0.0) * (mids.get(k) or 0.0) + d.get("usd", 0.0)
    out = {k: dict(v) for k, v in tg.items()}; why = []
    coins = {}
    for k in out: coins.setdefault(k[1], []).append(k)
    for c, ks in coins.items():
        net = sum(usd(k, out[k]) for k in ks); cap = max_coin_net_frac * capital
        if abs(net) > cap > 0:
            if all(usd(x, out[x]) * net > 0 for x in ks):          # one direction only: scale every leg
                f = cap / abs(net)
                for k in ks: out[k] = {u: v * f for u, v in out[k].items()}
            else:                                                 # hedge legs present: keep them equal, scale the directional (usd) part
                qn = sum(out[k].get("qty", 0.0) * (mids.get(k) or 0.0) for k in ks); un = sum(out[k].get("usd", 0.0) for k in ks)
                f = min(max((cap * (1 if net > 0 else -1) - qn) / un, 0.0), 1.0) if un else 1.0
                for k in ks:
                    if "usd" in out[k]: out[k]["usd"] *= f
            why.append(f"{c} 순노출 ${abs(net):,.0f} > 한도 ${cap:,.0f}: 축소")
    gross = sum(abs(usd(k, v)) for k, v in out.items()); cap = max_gross_lev * capital
    if gross > cap > 0:
        f = cap / gross; out = {k: {u: x * f for u, x in v.items()} for k, v in out.items()}
        why.append(f"총노출 ${gross:,.0f} > 한도 ${cap:,.0f} ({max_gross_lev}배): 전체 축소")
    return out, why


def markouts(specs):
    """Execution quality: the venue mid 5 and 30 minutes after each shadow fill, in bp in the fill's direction
    (positive = the fill was followed by a move our way). state/exec/markouts.jsonl, one row per (fill, horizon)."""
    done = {(m["intent"], m["h"]) for m in L.read(f"{ST}/markouts.jsonl")}
    now = time.time(); todo = []
    for f in L.read(FILLS)[-500:]:
        if f.get("status") not in ("filled", "partial") or not f.get("vwap"): continue
        f = dict(f, intent=f.get("intent") or f.get("intent_id"))   # order-program fills carry intent_id only (KeyError every cycle since 10-22)
        for h in (5, 30):
            if f["intent"] and (f["intent"], h) not in done and h * 60 <= now - f["ts"] <= h * 60 + 3600: todo.append((f, h))
    mids, rows = {}, []
    for f, h in todo:
        k = (f["venue"], f["symbol"])
        if k not in mids:
            sp = (specs.get(f["venue"]) or {}).get(f["symbol"]) or {}
            try: mids[k] = book_mid(f["venue"], sp.get("key"))
            except Exception: mids[k] = None   # noqa: BLE001
        m = mids[k]
        if m: rows.append(dict(intent=f["intent"], h=h, ts=round(now, 3), wallet=f["wallet"], venue=f["venue"], symbol=f["symbol"],
                               side=f["side"], vwap=f["vwap"], mid_fill=f.get("mid"), mid=m, bp=round(f["side"] * (m / f["vwap"] - 1) * 1e4, 3),
                               mid_bp=round(f["side"] * (m / f["mid"] - 1) * 1e4, 3) if f.get("mid") else None))
    L.append(f"{ST}/markouts.jsonl", rows)
    return len(rows)


def book_mid(venue, key):
    bids, asks = V._levels(venue, key)
    return (bids[0][0] + asks[0][0]) / 2 if bids and asks else None


def plan(wallet, acc, targets, pos, specs, mids):
    """Intents that move the shadow position to target. Returns (intents, skipped notes)."""
    its, notes = [], []
    keys = set(targets) | {(v, s) for (w, v, s), p in pos.items() if w == wallet and p["qty"]}
    for venue, coin in sorted(keys):
        sp = (specs.get(venue) or {}).get(coin)
        if not sp: notes.append(f"{venue}:{coin} no spec"); continue
        m = mids.get((venue, coin))
        if not m: notes.append(f"{venue}:{coin} no mid"); continue
        cur = (pos.get((wallet, venue, coin)) or {}).get("qty", 0.0)
        tq = targets.get((venue, coin)) or {}
        tgt = tq.get("qty", 0.0) + tq.get("usd", 0.0) / m; tgt_usd = tgt * m
        d = tgt - cur
        if abs(d) * m < 1e-9: continue
        closing = abs(tgt) < 1e-12 or (cur and abs(tgt) < abs(cur) and (tgt == 0 or (tgt > 0) == (cur > 0)))
        floor = max(float(sp.get("min_quote") or 0.0), float(sp.get("min_base") or 0.0) * m)
        band = acc.get("rebalance_min_frac", 0.2) * max(abs(tgt_usd), abs(cur * m))
        if abs(tgt) < 1e-12 and cur:      # flat target: always close all of it
            pass
        elif abs(d) * m < max(floor, band):
            continue
        side = 1 if d > 0 else -1
        it = I.make(wallet, "net", venue, coin, side, abs(d), key=sp.get("key"), source="shadow follower", ref_mid=m,
                    reduce_only=bool(closing and cur and abs(d) <= abs(cur) + 1e-12))
        it["mode"] = "shadow"; it["target_usd"] = round(tgt_usd, 4); it["cur_qty"] = cur
        its.append(I.normalize(it, sp))
    return its, notes


def funding_rates():
    out = {}
    for name, fn in (("hyperliquid", V.hyperliquid), ("lighter", V.lighter), ("extended", V.extended)):
        try: out[name] = {r["symbol"]: r["hourly"] for r in fn()}
        except Exception as e: log(f"funding {name} failed: {e}")   # noqa: BLE001
    return out


def hourly(st, accounts, specs, pos, mids):
    hour = time.strftime("%Y-%m-%dT%H", time.gmtime())
    if st.get("hour") == hour: return
    st["hour"] = hour
    rates = funding_rates(); rows = []
    for (w, v, s), p in pos.items():
        if not p["qty"]: continue
        r = (rates.get(v) or {}).get(s); m = mids.get((v, s)) or p["avg"]
        if r is None: continue
        rows.append(dict(ts=round(time.time(), 3), hour=hour, wallet=w, venue=v, symbol=s, qty=p["qty"], mark=m, rate=r, usd=round(-p["qty"] * m * r, 8)))
    L.append(FUND, rows)
    for name, fn, path in (("smart money", T.smart_money, f"{ST}/smart.json"), ("yield", T.yield_candidates, f"{ST}/yield.json")):
        try: jdump(fn(), path)
        except Exception as e: log(f"{name} failed: {type(e).__name__}: {e}")   # noqa: BLE001
    snaps = {}
    for wid, acc in (accounts.get("wallets") or {}).items():
        for venue, ids in (acc.get("accounts") or {}).items():
            try:
                if venue == "hyperliquid" and ids.get("address"): snaps[f"{wid}:hyperliquid"] = T.hl_account(ids["address"])
                elif venue == "lighter" and ids.get("l1_address"): snaps[f"{wid}:lighter"] = T.lighter_account(ids["l1_address"])
                elif venue == "evm" and ids.get("address"): snaps[f"{wid}:evm"] = T.evm_balances(ids["address"])
            except Exception as e:  # noqa: BLE001
                snaps[f"{wid}:{venue}"] = dict(error=f"{type(e).__name__}: {e}")
    for i, addr in enumerate(accounts.get("watch") or []):
        try: snaps[f"watch{i}:hyperliquid"] = dict(T.hl_account(addr), address=addr)
        except Exception as e: snaps[f"watch{i}:hyperliquid"] = dict(error=str(e), address=addr)   # noqa: BLE001
    jdump(dict(at=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), accounts=snaps), f"{ST}/accounts.json")
    log(f"hourly: funding rows {len(rows)}, account snapshots {len(snaps)}")


def cycle(st):
    accounts = _j(f"{SW}/config/accounts.json", {}); wallets = {w["id"]: w for w in (_j(f"{SW}/config/wallets.json", {}) or {}).get("wallets", [])}
    bt = (_j(f"{SW}/state/zoo/backtest.json", {}) or {}).get("strategies", {}); gov = _j(f"{SW}/state/zoo/governance.json", {})
    zoo = _j(f"{SW}/state/zoo/state.json", {}) or {}
    eng = {e: _j(f"{SW}/state/{e}/state.json", {}) for e in ("micro_scalp", "quant", "hedge_volume")}
    specs = (OS.refresh_specs() or {}).get("venues", {})
    fills = L.read(FILLS); pos = L.positions(fills, mode="shadow")
    status = dict(at=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), wallets={})
    stale = stale_sources(); risk_rows = []
    if stale: log(f"stale inputs, no trading this cycle: {stale}")
    need, plans = set(), {}
    for wid, acc in (accounts.get("wallets") or {}).items():
        if acc.get("mode") != "shadow" or wid not in wallets: continue
        if wid in ((gov or {}).get("halted") or {}): status["wallets"][wid] = dict(halted=True); continue
        mem = members(wid, wallets[wid], bt, gov); sl = acc["capital_usd"] / max(len(mem), 1)
        tg, by = {}, {}
        filt = ((_j(f"{SW}/state/learn/filters.json", {}) or {}).get("filters") or {}) if accounts.get("learn_filters", True) else {}
        now_b = ((_j(f"{SW}/state/learn/now.json", {}) or {}).get("coins") or {})
        for mid_, kind in mem:
            t = member_targets(mid_, kind, acc.get("venue", "lighter"), sl, wallets[wid].get("zoo_leverage", 1.0), zoo, eng, specs)
            if kind == "zoo":
                zpos = ((zoo.get("strategies") or {}).get(mid_) or {}).get("pos") or {}
                for c, pz in zpos.items():
                    if c == "PAIR": continue
                    sg = int(np.sign(pz or 0))
                    if not entry_gate(st, wid, mid_, c, sg, filt, now_b): t.pop((acc.get("venue", "lighter"), c), None)
            for k, (unit, v) in t.items():
                d = tg.setdefault(k, {}); d[unit] = d.get(unit, 0.0) + v
                by.setdefault(f"{k[0]}:{k[1]}", {})[mid_] = f"{v:+.6g} {unit}"
        plans[wid] = (acc, tg, by, mem, sl)
        need |= set(tg) | {(v, s) for (w, v, s), p in pos.items() if w == wid and p["qty"]}
    mids = {}
    for v, c in need:
        sp = (specs.get(v) or {}).get(c)
        if not sp: continue
        try: mids[(v, c)] = book_mid(v, sp["key"])
        except Exception as e: log(f"mid {v}:{c} failed: {e}")   # noqa: BLE001
        time.sleep(0.1)
    shadow = A.ShadowAdapter(specs); new = []
    for wid, (acc, tg, by, mem, sl) in plans.items():
        tg, why = cap_targets(tg, mids, acc["capital_usd"], acc.get("max_coin_net_frac", 1.0), acc.get("max_gross_lev", 3.0))
        for w in why: risk_rows.append(dict(ts=round(time.time(), 3), wallet=wid, kind="exposure", reason=w))
        if stale:
            risk_rows.append(dict(ts=round(time.time(), 3), wallet=wid, kind="stale", reason="오래된 입력: " + ", ".join(stale)))
            its, notes = [], ["오래된 입력으로 이번 회차 거래 안 함: " + ", ".join(stale)]
        else:
            its, notes = plan(wid, acc, tg, pos, specs, mids)
        notes = notes + why
        res = [shadow.run(it) for it in its]
        for it, r in zip(its, res):
            r["target_usd"] = it["target_usd"]; r["members"] = by.get(f"{it['venue']}:{it['symbol']}", {})
            log(f"{wid} {it['venue']}:{it['symbol']} {'BUY' if it['side'] > 0 else 'SELL'} {it['normalized']['qty']:.6g} -> {r['status']}"
                + (f" @ {r['vwap']:.6g} slip {r['slip_bp']}bp fee ${r['fee_usd']:.4f}" if r.get("vwap") else f" ({r.get('note')})"))
        new += res
        status["wallets"][wid] = dict(mode="shadow", capital=acc["capital_usd"], slice=round(sl, 2), members=[m for m, _ in mem],
                                      targets={f"{k[0]}:{k[1]}": round(v.get("qty", 0.0) * (mids.get(k) or 0) + v.get("usd", 0.0), 2) for k, v in tg.items()},
                                      by_member=by,
                                      intents=len(its), notes=notes)
    L.append(FILLS, new); L.append(RISK_LOG, risk_rows)
    st["gate_init_done"] = True
    try: markouts(specs)
    except Exception as e: log(f"markouts: {e}")   # noqa: BLE001
    pos = L.positions(L.read(FILLS), mode="shadow")
    hourly(st, accounts, specs, pos, mids)
    fund = {}
    for r in L.read(FUND): fund[r["wallet"]] = fund.get(r["wallet"], 0.0) + r["usd"]
    view = L.wallet_view(pos, mids)
    for wid, s in status["wallets"].items():
        v = view.get(wid) or dict(realized=0.0, unreal=0.0, fees=0.0, volume=0.0, gross=0.0, open=[], net=0.0)
        v["funding"] = round(fund.get(wid, 0.0), 6); v["net"] = round(v["net"] + v["funding"], 6)
        s["book"] = {k: (round(x, 6) if isinstance(x, float) else x) for k, x in v.items()}
        cap = s.get("capital") or 1
        with open(f"{ST}/shadow_equity.csv", "a") as f:
            if f.tell() == 0: f.write("time,wallet,equity,net,volume,gross\n")
            f.write(f"{status['at']},{wid},{cap + v['net']:.6f},{v['net']:.6f},{v['volume']:.2f},{v['gross']:.2f}\n")
    jdump(status, f"{ST}/shadow_status.json")
    log(f"cycle: {len(new)} intents, wallets {', '.join(f'{w} ${s.get('book', {}).get('net', 0):+.4f}' for w, s in status['wallets'].items())}")


def main():
    a = argparse.ArgumentParser(); a.add_argument("cmd", choices=["once", "run", "status"]); a = a.parse_args()
    assert LIVE is False and I.LIVE is False and A.LIVE is False
    stp = f"{ST}/shadow_state.json"; st = _j(stp, {}) or {}
    if a.cmd == "status":
        print(json.dumps(_j(f"{ST}/shadow_status.json", {}), indent=1, ensure_ascii=False)[:4000]); return
    if a.cmd == "once":
        cycle(st); jdump(st, stp); return
    log(f"shadow PAPER loop start (LIVE={LIVE})")
    while True:
        try: cycle(st); jdump(st, stp)
        except Exception: log("cycle error\n" + traceback.format_exc())   # noqa: BLE001
        time.sleep(300 - time.time() % 300 + 75)      # 75 s after each 5-minute mark: after the zoo loop has written


if __name__ == "__main__":
    main()
