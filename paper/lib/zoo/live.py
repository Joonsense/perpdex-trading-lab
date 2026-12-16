"""Live PAPER accounting for the zoo, bar by bar, the same as money/backtest/lib.run:
  each closed bar t: net = held x return(t) - held x funding(t) - turnover cost, held = target decided at bar t-1's close.
Turnover cost is charged when the new target is decided (lib.run charges it one bar later; same total).
Basket = equal weight across the 6 coins (mean of per-coin net per bar), unit equity starts at 1.0 (1x, no leverage).
Two cost models side by side (Lighter, Hyperliquid), as in lib/zoo/evaluate.py. Data: Hyperliquid candles (price),
Binance openInterestHist (OI), Hyperliquid fundingHistory (funding). Public read-only APIs only.
"""
from __future__ import annotations
import time
import numpy as np, pandas as pd
from micro_scalp import data as D
from zoo.evaluate import LIGHTER_SLIP_BPS, LATENCY_BPS

TFMS = {"5m": 300_000, "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000}
DAYS = {"5m": 3, "15m": 40, "1h": 60, "4h": 40}
BN_PERIOD = {"5m": "5m", "15m": "15m", "1h": "1h", "4h": "4h"}
# zoo reads 15m OI as of 5 minutes before the bar close (2026-10-30 owner card zoo_entry_latency): the replay's 15m OI is the 5m
# archive row at the bar's last open time, published before the close, so the cycle can start right after the close
OI_LAG = {"15m": pd.Timedelta(minutes=5)}
HL_SLIP = {"BTC": 2, "ETH": 2, "SOL": 3, "XRP": 3, "DOGE": 3, "SUI": 5}   # money/backtest/lib.SLIPPAGE in bp


def cost_rate(venue, coin):
    return (LIGHTER_SLIP_BPS[coin] + LATENCY_BPS) / 1e4 if venue == "lighter" else 0.00045 + HL_SLIP[coin] / 1e4


def candles(coin, tf, now_ms):
    d = D._post({"type": "candleSnapshot", "req": {"coin": coin, "interval": tf, "startTime": now_ms - DAYS[tf] * 86_400_000, "endTime": now_ms}})
    df = pd.DataFrame(d); df.index = pd.to_datetime(df.t, unit="ms", utc=True)
    df = df[["o", "h", "l", "c", "v"]].astype(float).rename(columns=dict(o="open", h="high", l="low", c="close", v="volume"))
    return df[df.index + pd.Timedelta(milliseconds=TFMS[tf]) <= pd.Timestamp(now_ms, unit="ms", tz="UTC")]


def oi_hist(coin, tf, n=60):
    """Binance USD OI points. 15m: 5m points (n bars x 3), so frame() can read the replay's value, OI 5 minutes before the close."""
    per, lim = ("5m", min(500, 3 * n + 3)) if tf in OI_LAG else (BN_PERIOD[tf], n)
    d = D._get(D.BN_OI, symbol=coin + "USDT", period=per, limit=lim)
    return pd.Series([float(x["sumOpenInterestValue"]) for x in d], index=pd.to_datetime([int(x["timestamp"]) for x in d], unit="ms", utc=True))


def frame(k: pd.DataFrame, tf: str, funding: pd.Series, oi: pd.Series | None, oi_lag: pd.Timedelta | None = None):
    """Columns the strategies read (lib.load layout): volume, quote_volume, oi, fund (funding paid inside the bar), hlfund_rate.
    oi_lag: read OI as of the bar close minus this (zoo passes OI_LAG with 5m points); default OI known at the bar close."""
    df = k.copy(); dt = pd.Timedelta(milliseconds=TFMS[tf])
    df["quote_volume"] = df.volume * df.close; df["taker_buy_volume"] = np.nan
    f = funding.sort_index()
    lab = (f.index - dt).floor(dt)                                   # funding paid at hour T accrues to the bar ending at T
    df["fund"] = f.groupby(lab).sum().reindex(df.index).fillna(0.0)
    df["hlfund_rate"] = f.reindex(df.index, method="ffill")
    if oi is not None and len(oi):
        s = oi.sort_index(); pos = s.index.searchsorted(df.index + dt - (oi_lag or pd.Timedelta(0)), side="right") - 1
        df["oi"] = np.where(pos >= 0, s.values[np.clip(pos, 0, None)], np.nan)
    else:
        df["oi"] = np.nan
    df["ret"] = df.close.pct_change().fillna(0.0)
    return df


def advance(state: dict, key: str, kind: str, fn, params, frames: dict, venues=("lighter", "hyperliquid")):
    """Advance one strategy over bars newer than its last processed bar. frames: {coin: df} (pair: {'ETH': df, 'BTC': df})."""
    s = state.setdefault(key, dict(eq={v: 1.0 for v in venues}, last=None, pos={}, bars=0, trades=0, started=str(pd.Timestamp.now("UTC"))))
    if kind == "pair":
        e, b = frames["ETH"], frames["BTC"]; j = e.index.intersection(b.index); e, b = e.loc[j], b.loc[j]
        tgt = {"PAIR": fn(e.close, b.close, **params)}
        rows = {"PAIR": (e, b)}
    else:
        tgt, rows = {}, {}
        for c, df in frames.items():
            p = fn(df, c, **params); extra = 0.0
            if isinstance(p, tuple): p, (_, extra) = p
            tgt[c] = pd.Series(np.asarray(p, dtype=float), index=df.index); rows[c] = (df, extra)
    idx = sorted({t for x in tgt.values() for t in x.index})
    if s["last"] is None:                     # first run: flat, and never join a position already in progress:
        t = idx[-1]                           # remember today's target and follow only once it changes
        s["armed"] = {c: (float(x.get(t, 0.0)) if not np.isnan(x.get(t, 0.0)) else 0.0) for c, x in tgt.items()}
        s["pos"] = {c: 0.0 for c in tgt}; s["last"] = str(t); return s
    last = pd.Timestamp(s["last"])
    # basket weight = the strategy's coin slots (coins it holds or tracks), not the frames that loaded this cycle: a coin whose
    # fetch failed keeps its position and adds 0 for the bar instead of reweighting the rest (2026-11-01 audit F04a)
    slots = set(frames) | set(s["pos"])
    for t in [t for t in idx if t > last]:
        nets = {v: [] for v in venues}
        for c, x in tgt.items():
            if t not in x.index: continue
            held = s["pos"].get(c, 0.0); new = float(x.loc[t]) if not np.isnan(x.loc[t]) else 0.0
            armed = s.get("armed", {})
            if c in armed:
                if new == armed[c]: new = 0.0                         # still the in-progress target from before the start
                else: armed.pop(c)
            for v in venues:
                if kind == "pair":
                    e, b = rows[c]
                    cr = cost_rate(v, "ETH") + cost_rate(v, "BTC")
                    pnl = 0.5 * (held * (e.ret[t] - b.ret[t]) - held * e.fund[t] + held * b.fund[t]); cr = 0.5 * cr
                else:
                    df, extra = rows[c]
                    r = 0.0 if extra else df.ret[t]
                    pnl = held * r - held * df.fund[t]; cr = cost_rate(v, c) + extra
                n = pnl - abs(new - held) * cr
                nets[v].append(n)
                if v == venues[0]:                                  # per-trade result on the first venue (Lighter): wins / losses
                    acc = s.setdefault("acc", {})                   # (2026-10-22, owner "승률이 직관적으로 보이지 않는다")
                    if held != 0 and c in acc: acc[c] += pnl - (abs(held) * cr if new != held else 0.0)   # a position opened before
                    if new != held and held != 0 and c in acc:                                       # this code ran is not counted
                        x = acc.pop(c); s["closed"] = s.get("closed", 0) + 1; s["wins"] = s.get("wins", 0) + int(x > 0)
                        s["sum_bp"] = round(s.get("sum_bp", 0.0) + x * 1e4, 4)
                    if new != held and new != 0: acc[c] = -abs(new) * cr
            if new != held and new != 0: s["trades"] += 1
            s["pos"][c] = new
        if not nets[venues[0]]: continue
        denom = 1 if kind == "pair" else max(len(slots), 1)
        for v in venues: s["eq"][v] *= 1 + sum(nets[v]) / denom
        s["bars"] += 1; s["last"] = str(t)
        s["peak"] = max(s.get("peak", 1.0), s["eq"]["lighter"]); s["mdd"] = min(s.get("mdd", 0.0), s["eq"]["lighter"] / s["peak"] - 1)
    return s
