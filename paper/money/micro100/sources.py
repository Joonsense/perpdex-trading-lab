"""Three opportunity sources at $100 size, all net of every modeled cost. PAPER/DATA ONLY, public endpoints."""
import os, sys, json, time, requests
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(f"{HERE}/../.."); sys.path.insert(0, f"{SW}/lib"); sys.path.insert(0, HERE)
from concurrent.futures import ThreadPoolExecutor
from swanperp import rank as R, venues as V, history as HI
from swanperp.fees import TAKER
import yieldmeta as YM, costs as K
CAP = 100.0; LEV = 2.0          # $50 margin per leg x 2x = $100 notional per leg
LEG = CAP / 2 * LEV

def min_notional(r):
    k = r["book_key"]; px = r["mark"]
    if r["venue"] in ("okx", "gate", "mexc", "kucoin", "htx") and isinstance(k, (list, tuple)): return round(float(k[1]) * px, 2)   # 1 contract
    return K.MIN_NOTIONAL.get(r["venue"], 10)

# ---------- a) yield pools ----------
CHAINS = {"Arbitrum", "Base", "Solana", "Hyperliquid L1"}
def yields():
    d = requests.get("https://yields.llama.fi/pools", timeout=60).json()["data"]; out = []
    for p in d:
        if not p.get("stablecoin") or p["chain"] not in CHAINS or (p.get("tvlUsd") or 0) < 10e6 or p.get("exposure") != "single": continue
        meta = YM.PROJECTS.get(p["project"])
        if not meta or meta["exit_days"] > 7: continue
        apy = min(p.get("apy") or 0, p.get("apyMean30d") or p.get("apy") or 0)
        if apy <= 0: continue
        cost = K.GAS.get(p["chain"], 0.05) * 3 + K.DEPOSIT_GAS * 0   # approve+deposit+withdraw on chain; bridge from Arbitrum not included
        day = CAP * apy / 100 / 365
        out.append(dict(source="yield", key=f'yield|{p["project"]}|{p["symbol"]}|{p["chain"]}', name=f'{p["project"]} {p["symbol"]} ({p["chain"]})', apy=round(apy, 2),
                        tvl=round(p["tvlUsd"]), cost_usd=round(cost, 3), net_usd_day=round(day, 4), hold_h=24 * 7, breakeven_h=round(cost / day * 24, 1),
                        exp_net_usd=round(day * 7 - cost, 4), capital=CAP, ok=True, blocker=None, pool=p["pool"], risk=meta["risk"]))
    return sorted(out, key=lambda x: -x["exp_net_usd"])

# ---------- b) funding at $100 ----------
def funding(recs, H=None, maker=False):
    pairs = R.gross_pairs(recs, dict(min_oi_usd=1e6, min_vol_usd=5e5)); out = []
    for p in pairs[:400]:
        lo, hi = p["long"], p["short"]; mn = max(min_notional(lo), min_notional(hi))
        fee = (K.MAKER if maker else TAKER)
        fee_usd = 2 * LEG * (fee.get(lo["venue"], 5e-4) + fee.get(hi["venue"], 5e-4))
        wd = K.WITHDRAW.get(lo["venue"], 1) + K.WITHDRAW.get(hi["venue"], 1) + 2 * K.DEPOSIT_GAS
        hourly = hi["hourly"] - lo["hourly"]; sig = hourly
        if H is not None:   # conservative: min(current, 24h avg) when history exists
            (pl, _), (ph, _) = H.get(lo), H.get(hi); a, _ = HI.avg_apr(pl, 1, min_days=1); b, _ = HI.avg_apr(ph, 1, min_days=1)
            if a is not None and b is not None: sig = min(hourly, (b - a) / 100 / 8760)
            else: continue   # rule #1 conservative: no 24h history -> excluded (own snapshots fill in)
        hold = max(72, lo["interval_h"], hi["interval_h"])   # >= one full settlement on each leg
        cost = fee_usd + wd
        exp = sig * LEG * hold - cost
        out.append(dict(source="funding_maker" if maker else "funding", key=f'fund|{p["symbol"]}|{lo["venue"]}|{hi["venue"]}', name=f'{p["symbol"]} L {lo["venue"]} S {hi["venue"]}',
                        category=V.category(lo["venue"], hi["venue"]), gross_apr=round(p["gross_apr"], 1), signal_apr=round(sig * 8760 * 100, 1), cost_usd=round(cost, 3),
                        fee_usd=round(fee_usd, 3), transfer_usd=round(wd, 2), net_usd_day=round(sig * LEG * 24, 4), hold_h=hold,
                        breakeven_h=round(cost / (sig * LEG), 1) if sig > 0 else None, exp_net_usd=round(exp, 4), capital=CAP,
                        min_notional=mn, ok=mn <= LEG, blocker=None if mn <= LEG else f"min order ${mn:.0f} > ${LEG:.0f} leg", lv=lo["venue"], sv=hi["venue"], symbol=p["symbol"]))
    return sorted(out, key=lambda x: -x["exp_net_usd"])

def slip_check(rows, recs, n=15):
    """Re-price top rows with real $100 order-book walks (taker both legs, open+close)."""
    idx = {(r["venue"], r["symbol"]): r for r in recs}
    def one(x):
        try:
            a, b = V.fills(idx[(x["lv"], x["symbol"])], LEG), V.fills(idx[(x["sv"], x["symbol"])], LEG)
            if not (a and b): return x, None
            return x, (R.rt_slippage_pct(a, 1) if False else (a[0] - a[1]) / ((a[0] + a[1]) / 2) + (b[0] - b[1]) / ((b[0] + b[1]) / 2)) * LEG
        except Exception: return x, None
    with ThreadPoolExecutor(10) as ex: res = list(ex.map(one, rows[:n]))
    out = []
    for x, s in res:
        if s is None: x = dict(x, ok=False, blocker="book too thin / unavailable")
        else:
            x = dict(x, slip_usd=round(s, 4)); x["cost_usd"] = round(x["cost_usd"] + s, 3); x["exp_net_usd"] = round(x["exp_net_usd"] - s, 4)
            x["breakeven_h"] = round(x["cost_usd"] / (x["net_usd_day"] / 24), 1) if x["net_usd_day"] > 0 else None
        out.append(x)
    return sorted(out, key=lambda x: -x["exp_net_usd"])

# ---------- c) cross-venue price gaps (perp-perp convergence) ----------
def price_gaps(recs, n=25):
    by = {}
    for r in recs:
        if r["vol_usd"] >= 5e5 and r["mark"] > 0: by.setdefault(r["symbol"], []).append(r)
    cand = []
    for s, rs in by.items():
        if len(rs) < 2: continue
        lo, hi = min(rs, key=lambda r: r["mark"]), max(rs, key=lambda r: r["mark"]); g = hi["mark"] / lo["mark"] - 1
        if 0.002 < g < 0.03: cand.append((g, lo, hi))
    cand.sort(key=lambda x: -x[0]); out = []
    def one(c):
        g, lo, hi = c
        try:
            a, b = V.fills(lo, LEG), V.fills(hi, LEG)   # buy cheap at ask, sell rich at bid
            if not (a and b): return None
            exe = b[1] / a[0] - 1; fee = 2 * (TAKER.get(lo["venue"], 5e-4) + TAKER.get(hi["venue"], 5e-4))
            exit_spread = (a[0] - a[1]) / a[0] + (b[0] - b[1]) / b[0]   # crossing again on exit
            wd = K.WITHDRAW.get(lo["venue"], 1) + K.WITHDRAW.get(hi["venue"], 1) + 2 * K.DEPOSIT_GAS
            fund_h = (hi["hourly"] - lo["hourly"])   # funding while holding (long cheap, short rich)
            exp = (exe - fee - exit_spread) * LEG + fund_h * LEG * 24 - wd   # if gap fully converges within ~24h
            return dict(source="price_gap", key=f'gap|{lo["symbol"]}|{lo["venue"]}|{hi["venue"]}', name=f'{lo["symbol"]} buy {lo["venue"]} / sell {hi["venue"]}', symbol=lo["symbol"],
                        lv=lo["venue"], sv=hi["venue"], mark_gap_pct=round(g * 100, 3), exec_gap_pct=round(exe * 100, 3), cost_usd=round((fee + exit_spread) * LEG + wd, 3),
                        exp_net_usd=round(exp, 4), net_usd_day=round(exp, 4), hold_h=24, breakeven_h=None, capital=CAP,
                        ok=max(min_notional(lo), min_notional(hi)) <= LEG, blocker=None, category=V.category(lo["venue"], hi["venue"]))
        except Exception: return None
    with ThreadPoolExecutor(10) as ex: out = [x for x in ex.map(one, cand[:n]) if x]
    return sorted(out, key=lambda x: -x["exp_net_usd"])
