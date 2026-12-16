"""12-month backtest of every zoo strategy on money/backtest/data/clean (Binance 5m price/OI, HL funding), the same per-bar
accounting as money/backtest/lib.run, under two cost models, and the data rule that assigns each strategy a risk tier.

Costs per side:  lighter = 0 fee + measured Lighter book slippage at $200 (2026-10-20) + 0.5bp latency allowance
                 hyperliquid = 4.5bp taker + the report's slippage table (2-5bp)
Tier (on Lighter costs):  A = in-sample AND out-of-sample net > 0 and OOS max drawdown within 5%
                          B = OOS net > 0 and OOS max drawdown within 15%
                          C = everything else (tracked as experimental, never in A/B wallets)
"""
from __future__ import annotations
import os, sys
import numpy as np, pandas as pd

SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
sys.path.insert(0, os.path.join(SW, "money", "backtest"))
import lib as BL   # noqa: E402  money/backtest/lib.py

LIGHTER_SLIP_BPS = {"BTC": 0.34, "ETH": 0.33, "SOL": 0.24, "XRP": 0.80, "DOGE": 1.89, "SUI": 1.76}   # measured 2026-10-20 @ $200
LATENCY_BPS = 0.5
VENUES = {"lighter": dict(fee=0.0), "hyperliquid": dict(fee=0.00045)}


def slip_mult(venue, coin):
    if venue == "lighter": return (LIGHTER_SLIP_BPS[coin] + LATENCY_BPS) / 1e4 / BL.SLIPPAGE[coin]
    return 1.0


def basket(fn, tf, params, venue):
    rets, trades = [], []
    for c in BL.COINS:
        df = BL.load(c, tf); pos = fn(df, c, **params); extra = 0.0
        if isinstance(pos, tuple):
            pos, (_, extra) = pos; df = df.assign(ret=0.0)
        net, comp = BL.run(df, pos, c, slip_mult=slip_mult(venue, c), fee=VENUES[venue]["fee"], extra_cost=extra)
        rets.append(net.rename(c)); trades.append(comp)
    return pd.concat(rets, axis=1).fillna(0.0).mean(axis=1), trades


def pair(fn, tf, params, venue):
    e, b = BL.load("ETH", tf), BL.load("BTC", tf)
    j = e.index.intersection(b.index); e, b = e.loc[j], b.loc[j]
    pos = fn(e.close, b.close, **params)
    held = pos.shift(1).fillna(0.0); turn = pos.diff().abs().fillna(pos.abs())
    cr = sum(VENUES[venue]["fee"] + BL.SLIPPAGE[c] * slip_mult(venue, c) for c in ("ETH", "BTC"))
    net = 0.5 * (held * (e.ret - b.ret) - held * e.fund + held * b.fund) - 0.5 * (turn * cr).shift(1).fillna(0.0)
    comp = pd.DataFrame({"held": held, "gf": 0.5 * (held * (e.ret - b.ret) - held * e.fund + held * b.fund), "cr": 0.5 * cr})
    return net, [comp]


def metrics(net, comps, a, b):
    m = (net.index >= a) & (net.index < b)
    tr = np.concatenate([BL.trades_from(c[(c.index >= a) & (c.index < b)]) for c in comps]) if comps else np.array([])
    x = BL.metrics(net[m], tr)
    return {k: (None if v is None or (isinstance(v, float) and not np.isfinite(v)) else round(float(v), 4)) for k, v in x.items()}


def tier(lit):
    i, o = lit["is"], lit["oos"]
    if (i["net"] or 0) > 0 and (o["net"] or 0) > 0 and (o["mdd"] or -1) >= -0.05: return "A"
    if (o["net"] or 0) > 0 and (o["mdd"] or -1) >= -0.15: return "B"
    return "C"


HOLDOUT_DEMOTE_BELOW = -0.02    # holdout net worse than -2% -> one tier down (A->B, B->C); holdout never promotes


def final_tier(base, holdout):
    """Tier v2: the backtest tier, demoted one step when the holdout (data never used for parameters or tiers) loses > 2%."""
    h = ((holdout or {}).get("lighter") or {}).get("net")
    if h is None or h >= HOLDOUT_DEMOTE_BELOW or base not in ("A", "B"): return base, None
    return {"A": "B", "B": "C"}[base], f"holdout {h:+.1%} < {HOLDOUT_DEMOTE_BELOW:+.0%}"


def run_all(reg):
    out = {}
    for key, s in reg.items():
        r = {}
        for v in VENUES:
            net, comps = (pair if s["kind"] == "pair" else basket)(s["fn"], s["tf"], s["params"], v)
            r[v] = dict(**{"is": metrics(net, comps, BL.START, BL.SPLIT), "oos": metrics(net, comps, BL.SPLIT, BL.END)})
            if v == "lighter":
                for tag, m in (("oos_curve", net.index >= BL.SPLIT), ("is_curve", net.index < BL.SPLIT)):
                    eq = (1 + net[m]).groupby(net[m].index.floor("D")).prod().cumprod()
                    r[tag] = [round(float(x), 5) for x in eq.values]
        r["tier"] = tier(r["lighter"])
        out[key] = dict(name=s["name"], tf=s["tf"], params=s["params"], source=s["source"], **r)
        print(f"{r['tier']} {s['name'][:38]:38s} Lighter IS {r['lighter']['is']['net']:+.1%} OOS {r['lighter']['oos']['net']:+.1%} "
              f"MDD {r['lighter']['oos']['mdd']:.1%} Sh {r['lighter']['oos']['sharpe']:.2f} tr {r['lighter']['oos']['trades']} | HL OOS {r['hyperliquid']['oos']['net']:+.1%}", flush=True)
    return out
