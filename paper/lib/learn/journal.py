"""Trade journal from the zoo backtests: every trade with the market snapshot at its decision bar and its outcome after
Lighter costs (the same accounting as lib/zoo/evaluate.py). One row = one run of constant non-zero position on one coin.
  strategy, coin, side, size, decided (signal bar), entry, exit, bars, pnl (per unit notional, after costs), win, + buckets
  event_id (coin|decision bar), oi_change (1h), forced_flow_usd (1h OI drop x price), fwd1/fwd4/fwd16 (gross return in the
  trade direction 1, 4 and 16 bars after the decision bar: for 15m bars = 15 min, 1 h, 4 h)
"""
from __future__ import annotations
import numpy as np, pandas as pd
from learn.features import frame_features, cascade_parts, FEATURES

LIVE = False


def trades_of(comp: pd.DataFrame, pos_index, close=None, fund=None) -> list[dict]:
    """Trades = runs of constant non-zero held position. pnl per unit notional after both costs.
    close / fund (arrays aligned to comp, fund = the per-bar rate a long pays): pnl is the EXACT entry-to-exit price ratio,
    side x (close[last held bar] / close[decision bar] - 1) - funding paid while held - both costs. Without them it is the
    sum of the bar returns (money/backtest lib.run), which overstates volatile trades (2026-10-22: liquidation fade in
    sample +5 bp a trade, the 15 extra coins' fade +12~16 bp; across the 19 strategies -0.2 bp)."""
    h = comp.held.values; g = comp.gf.values; cr = comp.cr.values if hasattr(comp.cr, "values") else np.full(len(h), comp.cr)
    out = []; cur = 0.0; acc = 0.0; start = None
    idx = comp.index
    for i in range(len(h)):
        if h[i] != cur:
            if cur != 0: out.append((start, i, cur, acc - abs(cur) * cr[i]))
            cur = h[i]; acc = -abs(cur) * cr[i] if cur != 0 else 0.0; start = i
        if cur != 0: acc += g[i]
    if cur != 0: out.append((start, len(h) - 1, cur, acc - abs(cur) * cr[-1]))
    def pnl(s, e, c, p):
        if close is None or s == 0: return p / abs(c)
        last = e - 1 if e > s else e                                  # e = the first bar not held (or the last bar of an open trade)
        f = float(np.nansum(np.asarray(fund, dtype=float)[s:last + 1])) if fund is not None else 0.0
        return float(np.sign(c) * (close[last] / close[s - 1] - 1) - np.sign(c) * f - cr[s] - cr[e])
    return [dict(i0=s, i1=e, entry=idx[s], exit=idx[e], decided=idx[s - 1] if s > 0 else idx[s], side=int(np.sign(c)), size=abs(c),
                 bars=e - s, pnl=pnl(s, e, c, p)) for s, e, c, p in out]


def price_args(df, is_price: bool = True) -> dict:
    """trades_of keyword arguments for the exact accounting: the frame's close and funding when the strategy trades the
    coin's own price (not a basket / spread whose ret was replaced)."""
    if not is_price or "close" not in df: return {}
    return dict(close=df.close.values.astype(float), fund=(df["fund"].values.astype(float) if "fund" in df else None))


def build(reg: dict, venue="lighter") -> pd.DataFrame:
    from zoo import evaluate as E
    BL = E.BL; rows = []
    for key, s in reg.items():
        if s["kind"] != "basket": continue          # the pair trades a spread; journaled separately later
        for c in BL.COINS:
            df = BL.load(c, s["tf"]); pos = s["fn"](df, c, **s["params"]); extra = 0.0
            price = not isinstance(pos, tuple)
            if isinstance(pos, tuple): pos, (_, extra) = pos; df = df.assign(ret=0.0)
            _, comp = BL.run(df, pos, c, slip_mult=E.slip_mult(venue, c), fee=E.VENUES[venue]["fee"], extra_cost=extra)
            raw = BL.load(c, s["tf"]); ff = frame_features(raw); cp = cascade_parts(raw); cl = raw.close.values
            for t in trades_of(comp, df.index, **price_args(df, price)):
                snap = ff.loc[t["decided"]].to_dict() if t["decided"] in ff.index else {k: "na" for k in FEATURES}
                i = raw.index.get_indexer([t["decided"]])[0]
                fwd = {f"fwd{k}": (float(t["side"] * (cl[i + k] / cl[i] - 1)) if i >= 0 and i + k < len(cl) else None) for k in (1, 4, 16)}
                ev = cp.iloc[i] if i >= 0 else None
                rows.append(dict(strategy=key, coin=c, tf=s["tf"], **{k: v for k, v in t.items() if k not in ("i0", "i1")},
                                 win=int(t["pnl"] > 0), **{f"f_{k}": snap.get(k, "na") for k in FEATURES}, **fwd,
                                 event_id=f"{c}|{t['decided']}", oi_change=None if ev is None else float(ev.doi_1h),
                                 forced_flow_usd=None if ev is None or not np.isfinite(ev.doi_1h) else float(-ev.doi_1h * raw.oi.iloc[i])))   # oi is USD value
    j = pd.DataFrame(rows)
    if len(j): j["side_lbl"] = np.where(j.side > 0, "long", "short")
    return j
