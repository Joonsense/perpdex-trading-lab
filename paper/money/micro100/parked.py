"""'Parked capital' mode: owner funds a fixed DEX venue set ONCE. Per-trade cost = trading fees + $100 book slippage only.
Setup (deposit gas + final withdraw) amortized over expected cycles, reported separately. Transfers charged only on rebalance
(a leg's margin drawdown > REBAL_MOVE of entry price, i.e. liquidation buffer gone at 2x). PAPER/DATA ONLY."""
import itertools, os, sys
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, HERE)
import sources as S, costs as K
from swanperp import rank as R, venues as V, history as HI
from swanperp.fees import TAKER
POOL = ["hyperliquid", "lighter", "extended", "pacifica", "variational"]
REBAL_MOVE = 0.25; HOLD_H = 72; CYCLES_EXPECTED = 30   # ~90 days of 72h holds
def setup_cost(vs): return round(sum(K.DEPOSIT_GAS + K.WITHDRAW.get(v, 1.0) for v in vs), 2)
def fee(v, maker): return (K.MAKER if maker else TAKER).get(v, 5e-4)

def funding(recs, vs, H, maker=False):
    vs = set(vs); sub = [r for r in recs if r["venue"] in vs]; out = []
    for p in R.gross_pairs(sub, dict(min_oi_usd=1e6, min_vol_usd=5e5))[:200]:
        lo, hi = p["long"], p["short"]
        if max(S.min_notional(lo), S.min_notional(hi)) > S.LEG: continue
        (pl, _), (ph, _) = H.get(lo), H.get(hi); a, _ = HI.avg_apr(pl, 1, min_days=1); b, _ = HI.avg_apr(ph, 1, min_days=1)
        if a is None or b is None: continue           # rule: min(current, 24h avg); no 24h history -> excluded
        sig = min(hi["hourly"] - lo["hourly"], (b - a) / 100 / 8760)
        hold = max(HOLD_H, lo["interval_h"], hi["interval_h"]); fee_usd = 2 * S.LEG * (fee(lo["venue"], maker) + fee(hi["venue"], maker))
        out.append(dict(source="parked_funding", key=f'pfund|{p["symbol"]}|{lo["venue"]}|{hi["venue"]}', name=f'{p["symbol"]} L {lo["venue"]} S {hi["venue"]}', symbol=p["symbol"],
                        lv=lo["venue"], sv=hi["venue"], signal_apr=round(sig * 876000, 1), cur_apr=round(p["gross_apr"], 1), fee_usd=round(fee_usd, 4), cost_usd=round(fee_usd, 4),
                        net_usd_day=round(sig * S.LEG * 24, 4), hold_h=hold, exp_net_usd=round(sig * S.LEG * hold - fee_usd, 4),
                        breakeven_h=round(fee_usd / (sig * S.LEG), 1) if sig > 0 else None, capital=S.CAP, ok=True, maker=maker))
    return sorted(out, key=lambda x: -x["exp_net_usd"])

def with_slip(rows, recs, n=8):
    idx = {(r["venue"], r["symbol"]): r for r in recs}; out = []
    for x in rows[:n]:
        try:
            a, b = V.fills(idx[(x["lv"], x["symbol"])], S.LEG), V.fills(idx[(x["sv"], x["symbol"])], S.LEG)
        except Exception: a = b = None
        if not (a and b): continue
        s = ((a[0] - a[1]) / ((a[0] + a[1]) / 2) + (b[0] - b[1]) / ((b[0] + b[1]) / 2)) * S.LEG
        if x["maker"]: s *= 0.0   # maker (post-only) fills don't cross the spread; fill risk not modeled
        y = dict(x, slip_usd=round(s, 4)); y["cost_usd"] = round(x["fee_usd"] + s, 4); y["exp_net_usd"] = round(x["net_usd_day"] / 24 * x["hold_h"] - y["cost_usd"], 4)
        y["breakeven_h"] = round(y["cost_usd"] / (x["net_usd_day"] / 24), 1) if x["net_usd_day"] > 0 else None; out.append(y)
    return sorted(out, key=lambda x: -x["exp_net_usd"])

def gaps(recs, vs):
    sub = [r for r in recs if r["venue"] in set(vs)]; out = []
    for x in S.price_gaps(sub, n=15):
        wd = K.WITHDRAW.get(x["lv"], 1) + K.WITHDRAW.get(x["sv"], 1) + 2 * K.DEPOSIT_GAS
        x = dict(x, source="parked_gap", key="p" + x["key"]); x["cost_usd"] = round(x["cost_usd"] - wd, 3)
        x["exp_net_usd"] = round(x["exec_gap_pct"] / 100 * S.LEG - x["cost_usd"], 4); x["net_usd_day"] = x["exp_net_usd"]   # convergence only; no funding carry credited
        out.append(x)
    from collections import Counter
    c = Counter((x["lv"], x["sv"]) for x in out if x["exec_gap_pct"] > 0.2)
    for x in out:   # same venue pair rich/cheap on >=3 symbols = systematic quote/index offset, unlikely to converge
        x["systematic_offset"] = c[(x["lv"], x["sv"])] >= 3
        if x["systematic_offset"]: x["exp_net_usd"] = min(x["exp_net_usd"], -0.0001); x["net_usd_day"] = x["exp_net_usd"]
    return sorted(out, key=lambda x: -x["exp_net_usd"])

def best_set(recs, H, track=lambda g: g):
    res = []
    for k in (2, 3):
        for vs in itertools.combinations(POOL, k):
            if not any(v in ("hyperliquid", "lighter") for v in vs): continue
            f = with_slip(funding(recs, vs, H), recs, 4); g = [x for x in track(gaps(recs, vs)) if x.get("persist_h", 0) >= 2]
            top = max([x for x in f + g if x["exp_net_usd"] > 0], key=lambda x: x["exp_net_usd"] / (x["hold_h"] / 24), default=None)
            day = top["exp_net_usd"] / (top["hold_h"] / 24) if top else 0.0; sc = setup_cost(vs)
            res.append(dict(venues=list(vs), setup_usd=sc, setup_per_cycle=round(sc / CYCLES_EXPECTED, 3), best=top["name"] if top else None,
                            net_usd_day=round(day, 4), net_after_setup_day=round(day - sc / (CYCLES_EXPECTED * HOLD_H / 24), 4),
                            setup_breakeven_days=round(sc / day, 1) if day > 0 else None, passing=sum(x["exp_net_usd"] > 0 for x in f + g)))
    from swanperp import points as PT
    for r in res: r["live_points_venues"] = [v for v in r["venues"] if PT.live(v)]
    return sorted(res, key=lambda r: (-round(r["net_after_setup_day"], 3), -len(r["live_points_venues"]), r["setup_usd"]))  # tie-break on live points

def basis(n=10):
    """Spot-perp basis (Binance spot ask vs USDM perp bid): buy spot / short perp; net of 2x taker each side. DATA ONLY (CEX: FIU risk)."""
    import requests
    sp = {x["symbol"]: x for x in requests.get("https://api.binance.com/api/v3/ticker/bookTicker", timeout=20).json()}
    pp = requests.get("https://fapi.binance.com/fapi/v1/ticker/bookTicker", timeout=20).json(); out = []
    for x in pp:
        s = sp.get(x["symbol"])
        if not s or not x["symbol"].endswith("USDT") or float(s["askPrice"]) <= 0: continue
        b = float(x["bidPrice"]) / float(s["askPrice"]) - 1; net = b - 2 * (0.001 + 0.0005)
        if 0 < b < 0.05: out.append(dict(symbol=x["symbol"][:-4], basis_pct=round(b * 100, 3), net_after_fees_pct=round(net * 100, 3), net_usd_100=round(net * S.LEG, 3)))
    return sorted(out, key=lambda r: -r["basis_pct"])[:n]
