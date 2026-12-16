"""Holdout check: every zoo strategy on data the tiers never saw (2026-10-01 -> 2026-11-01), built from the live sources
(Hyperliquid candles, Binance OI, Hyperliquid funding) with the same per-bar accounting (money/backtest/lib.run).
5m strategies start ~2026-10-03 (Hyperliquid keeps 5000 bars per interval).

October is a SELECTION sample since 2026-10-21 (account membership and policy search read it), not a clean holdout.
The clean holdout is SEALED (2026-11-01 ->): frames() never returns a bar from it, and only sealed_frames() reads it,
called by bin/learn.py sealed (a report nothing selects on; test_holdout_sealed checks no selector imports it).
Once October is over, frames() freezes it to state/holdout_oct/ because HL keeps only the last 5000 bars.
For the same reason sealed_frames() keeps every bar it has seen in state/holdout_sealed/ (append only, the last day
refreshed for late funding / OI), so the sealed sample grows from SEALED instead of sliding with the 5000-bar window."""
from __future__ import annotations
import time
import numpy as np, pandas as pd
from micro_scalp import data as D
from zoo import live as L, evaluate as E

import os
START = pd.Timestamp("2026-10-01", tz="UTC")
SEALED = pd.Timestamp("2026-11-01", tz="UTC")      # clean holdout from here; frames() ends before it
DAYS = {"5m": 18, "15m": 51, "1h": 80, "4h": 80}
FROZEN = os.path.expanduser("<repo>/paper/state/holdout_oct")
SEALED_STORE = os.path.expanduser("<repo>/paper/state/holdout_sealed")
REFRESH = pd.Timedelta(days=1)                      # stored bars younger than this (vs the stored end) are replaced by a new fetch


def _fetch(tfs, coins, end, now):
    """Bars that closed by min(end, now), with funding and OI known by then."""
    end = min(end, now); end_ms = int(end.timestamp() * 1000); now_ms = int(now.timestamp() * 1000)
    fund = {c: (lambda f: f[f.index <= end])(D.hl_funding(c, end_ms - 90 * 86_400_000)) for c in coins}
    out = {}
    for tf in tfs:
        out[tf] = {}
        for c in coins:
            d = D._post({"type": "candleSnapshot", "req": {"coin": c, "interval": tf, "startTime": end_ms - DAYS[tf] * 86_400_000, "endTime": end_ms}})
            k = pd.DataFrame(d); k.index = pd.to_datetime(k.t, unit="ms", utc=True)
            k = k[["o", "h", "l", "c", "v"]].astype(float).rename(columns=dict(o="open", h="high", l="low", c="close", v="volume"))
            k = k[k.index + pd.Timedelta(milliseconds=L.TFMS[tf]) <= end]
            oi = D.binance_oi(c, end_ms - 29 * 86_400_000, end_ms) if tf == "15m" else (L.oi_hist(c, "1h", 500) if tf == "1h" else None)
            if oi is not None and len(oi): oi = oi[oi.index <= end]
            out[tf][c] = L.frame(k, tf, fund[c], oi)
            time.sleep(0.3)
    return out


def frames(tfs, coins=None, now=None):
    """HL candles + HL funding + Binance OI per timeframe and coin (default the 6 base coins), never past SEALED.
    After SEALED (+1 h for late funding/OI) each (tf, coin) is fetched once more and frozen to FROZEN."""
    coins = list(coins or D.COINS); now = now or pd.Timestamp.now("UTC")
    if now < SEALED + pd.Timedelta(hours=1): return _fetch(tfs, coins, SEALED, now)
    out = {}
    for tf in tfs:
        out[tf] = {}
        for c in coins:
            p = f"{FROZEN}/{tf}_{c}.pkl"
            if not os.path.exists(p):
                os.makedirs(FROZEN, exist_ok=True); f = _fetch([tf], [c], SEALED, now)[tf][c]
                t = f"{p}.{os.getpid()}.tmp"; f.to_pickle(t); os.replace(t, p)
            out[tf][c] = pd.read_pickle(p)
    return out


def _sane(f, tf, now):
    """Rows the sealed store may keep. A test once ran sealed_frames() on a fake API against the real store and left
    synthetic bars in it (o=h=l=c=1, v=1, stamped days ahead); the store is append only, so they never washed out.
    Drop bars that close after now, and flat bars (o=h=l=c) whose (close, volume) repeats: a real flat bar never does."""
    if not len(f): return f
    bad = f.index + pd.Timedelta(milliseconds=L.TFMS[tf]) > now
    if {"open", "high", "low", "close", "volume"} <= set(f.columns):
        flat = (f.open == f.close) & (f.high == f.close) & (f.low == f.close)
        bad = bad | (flat & f[["close", "volume"]].duplicated(keep=False))
    return f[~bad]


def sealed_frames(tfs, coins=None, now=None):
    """The clean holdout (SEALED -> now) plus warmup bars before it. Callers must cut trades at entry >= SEALED.
    Only bin/learn.py sealed reads this."""
    coins = list(coins or D.COINS); now = now or pd.Timestamp.now("UTC")
    if now <= SEALED: return {tf: {} for tf in tfs}
    new = _fetch(tfs, coins, now, now); out = {}
    for tf in tfs:
        out[tf] = {}
        for c in coins:
            f, p = new[tf][c], f"{SEALED_STORE}/{tf}_{c}.pkl"
            if os.path.exists(p):
                old = _sane(pd.read_pickle(p), tf, now)
                keep = old[(old.index < old.index[-1] - REFRESH) | (old.index < f.index[0])] if len(old) and len(f) else old
                f = pd.concat([keep, f[f.index > keep.index[-1]] if len(keep) else f]).sort_index()
            f = _sane(f, tf, now)
            os.makedirs(SEALED_STORE, exist_ok=True); t = f"{p}.{os.getpid()}.tmp"; f.to_pickle(t); os.replace(t, p)
            out[tf][c] = f
    return out


def run(reg, fr):
    res = {}
    for key, s in reg.items():
        f = fr[s["tf"]]; r = {}
        for v in E.VENUES:
            if s["kind"] == "pair":
                e, b = f["ETH"], f["BTC"]; j = e.index.intersection(b.index); e, b = e.loc[j], b.loc[j]
                pos = s["fn"](e.close, b.close, **s["params"]); held = pos.shift(1).fillna(0.0); turn = pos.diff().abs().fillna(pos.abs())
                cr = sum(E.VENUES[v]["fee"] + E.BL.SLIPPAGE[c] * E.slip_mult(v, c) for c in ("ETH", "BTC"))
                gf = 0.5 * (held * (e.ret - b.ret) - held * e.fund + held * b.fund)
                net = gf - 0.5 * (turn * cr).shift(1).fillna(0.0); comps = [pd.DataFrame({"held": held, "gf": gf, "cr": 0.5 * cr})]
            else:
                rets, comps = [], []
                for c, df in f.items():
                    p = s["fn"](df, c, **s["params"]); extra = 0.0
                    if isinstance(p, tuple): p, (_, extra) = p; df = df.assign(ret=0.0)
                    n, comp = E.BL.run(df, p, c, slip_mult=E.slip_mult(v, c), fee=E.VENUES[v]["fee"], extra_cost=extra)
                    rets.append(n.rename(c)); comps.append(comp)
                net = pd.concat(rets, axis=1).fillna(0.0).mean(axis=1)
            a = max(START, net.index[0] + pd.Timedelta(days=1)); b = net.index[-1] + pd.Timedelta(minutes=1)
            r[v] = E.metrics(net, comps, a, b); r[v]["from"] = str(a)
        res[key] = r
    return res
