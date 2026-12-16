"""Cross-venue view next to the Hyperliquid base price. OBSERVATION / PAPER: read-only inputs to judgement, never a price.

hourly(coins)  the newest hour of every collected venue (16: swan collect-venues + lib/swanperp/collect.py, table
               funding_snapshots in the swan Postgres, rows no older than 3 h): funding per hour, mark, open interest,
               24h volume per venue and coin; per coin the median mark and funding of the others, HL's mark vs that median in bp,
               HL's funding vs the median (per hour), HL's share of the 24h volume and of the open interest, the 3 biggest
               venues by volume. A failed query returns {} with the error (the live part keeps working).
apply(...)     what the plan gates and flags read (config scoring.json "venues"): HL price far from the live consensus fails
               the market_data gate (the base price is not trusted then); order flow of all venues against the side, HL
               funding far above / below the others are risk flags only; HL's volume share is shown, not flagged (it is a few % on most
               coins all the time, a flag would always be on). None of these
               change a score: they are not validated as an edge yet; minute.jsonl and the hourly table keep the history
               to test that later.
"""
from __future__ import annotations
import statistics, time

LIVE = False
DEFAULT = dict(max_hl_dev_bp=25.0, min_fresh_venues=3, ofi_against=-0.3, min_vol_5m_usd=50000.0, funding_gap_h=2.5e-5,
               max_hl_mark_dev_bp_hourly=20.0)


def hourly(coins) -> dict:
    try:
        from swanperp import db as D
        rows = D._q("""WITH lastv AS (SELECT venue, max(ts) AS ts FROM funding_snapshots WHERE ts > now() - interval '3 hours' GROUP BY venue)
            SELECT f.venue, upper(coalesce(f.canonical, f.symbol)), f.ts, f.rate, f.mark, f.oi_usd, f.vol24h_usd
              FROM funding_snapshots f JOIN lastv l ON l.venue = f.venue AND l.ts = f.ts
             WHERE upper(coalesce(f.canonical, f.symbol)) = ANY(%s)
             ORDER BY f.vol24h_usd DESC NULLS LAST""", (list(coins),))
    except Exception as e:   # noqa: BLE001
        return dict(error=f"{type(e).__name__}: {e}"[:200], at=time.time(), coins={})
    by = {}
    for v, c, ts, rate, mark, oi, vol in rows:
        by.setdefault(c, {}).setdefault(v, dict(ts=ts.isoformat(), funding_h=None if rate is None else float(rate), mark=None if mark is None else float(mark),
                                                oi_usd=None if oi is None else float(oi), vol24h_usd=None if vol is None else float(vol)))
    out = {}
    for c, vs in by.items():
        hl = vs.get("hyperliquid") or {}
        oth = {v: x for v, x in vs.items() if v != "hyperliquid"}
        mk = [x["mark"] for x in oth.values() if x["mark"]]; fu = [x["funding_h"] for x in oth.values() if x["funding_h"] is not None]
        vt = sum(x["vol24h_usd"] or 0 for x in vs.values()); ot = sum(x["oi_usd"] or 0 for x in vs.values() if (x["oi_usd"] or 0) > 0)
        mmed = statistics.median(mk) if mk else None; fmed = statistics.median(fu) if fu else None
        out[c] = dict(n_venues=len(vs), mark_median=mmed, funding_h_median=fmed,
                      hl_mark_dev_bp=round((hl["mark"] / mmed - 1) * 1e4, 2) if hl.get("mark") and mmed else None,
                      hl_funding_h=hl.get("funding_h"), funding_gap_h=None if fmed is None or hl.get("funding_h") is None else hl["funding_h"] - fmed,
                      hl_vol_share=round((hl.get("vol24h_usd") or 0) / vt, 4) if vt else None, hl_oi_share=round((hl.get("oi_usd") or 0) / ot, 4) if ot else None,
                      top_volume=[v for v, _ in sorted(vs.items(), key=lambda kv: -(kv[1]["vol24h_usd"] or 0))[:3]],
                      venues={v: {k: x[k] for k in ("funding_h", "mark", "oi_usd", "vol24h_usd")} for v, x in vs.items()},
                      at=max(x["ts"] for x in vs.values()))
    return dict(error=None, at=time.time(), coins=out)


def apply(lv: dict | None, hr: dict | None, side: int, cfg: dict | None) -> tuple[bool, list, list]:
    """(price_ok, reasons when not ok, risk flags) for one coin and side."""
    P = dict(DEFAULT, **(cfg or {})); flags, why = [], []
    ok = True
    if lv:
        d, n = lv.get("hl_vs_consensus_bp"), lv.get("venues_fresh") or 0
        if d is not None and n >= P["min_fresh_venues"] and abs(d) > P["max_hl_dev_bp"]:
            ok = False; why.append(f"HL 가격이 거래소 합의가와 {d:+.1f}bp 차이 ({n}곳): 기준 가격 신뢰 안 함")
        elif n < P["min_fresh_venues"]:
            flags.append(f"다른 거래소 확인 부족 (실시간 {n}곳)")
        o, vol = lv.get("ofi_5m_all"), lv.get("vol_5m_all_usd") or 0
        nf = lv.get("flow_venues") or 0
        if o is not None and nf >= 2 and vol >= P["min_vol_5m_usd"] and o * side <= P["ofi_against"]:
            flags.append(f"전 거래소 주문흐름 반대 ({nf}곳 5분 {o:+.2f}, ${vol:,.0f})")
        g = lv.get("funding_gap_h")
        if g is not None and g * side >= P["funding_gap_h"]:
            flags.append(f"HL 펀딩이 다른 거래소보다 {'높음 (롱 과열)' if side > 0 else '낮음 (숏 과열)'} {g * 1e4:+.4f}%/h")
    if hr:
        d = hr.get("hl_mark_dev_bp")
        if d is not None and abs(d) > P["max_hl_mark_dev_bp_hourly"]:
            flags.append(f"1시간 기준 HL 마크가 {hr['n_venues']}개 거래소 중앙값과 {d:+.1f}bp 차이")
        g = hr.get("funding_gap_h")
        if g is not None and g * side >= P["funding_gap_h"]:
            flags.append(f"1시간 기준 HL 펀딩이 {hr['n_venues']}개 거래소 중앙값보다 {'높음' if side > 0 else '낮음'} {g * 1e4:+.4f}%/h")
    return ok, why, flags


# ---------------- cross-venue features with a 1-year history (owner 2026-10-21: validate before they move a score) ----------------
# The backtest bars ARE Binance USDT-perp klines (money/backtest/fetch_binance.sh): taker buy volume per bar gives Binance's
# order flow for the whole year; HL hourly funding and Binance 8-hourly funding give the funding gap. Live, the same numbers
# come from Binance 15m klines (REST, closed bars) and the live HL / Binance funding (lib/live/feed.py).
#   xofi_15m  Binance taker flow of the last closed 15m bar: 2 * taker_buy / volume - 1
#   xofi_1h   the same over the last 4 closed 15m bars
#   fgap_h    HL funding per hour - Binance funding per hour (8h rate / 8, last known)
# Side-relative buckets with thresholds fixed before looking at results:
#   ofi  with (>= +0.05 in the trade direction) / neutral / against (<= -0.05)
#   fgap crowded (HL funding >= 0.001 %/h above Binance in the trade direction: that side pays more on HL) / flat / relief
OFI_T, FGAP_T = 0.05, 1e-5
XDIMS = {"x_ofi15": ("xofi_15m", OFI_T, ("with", "neutral", "against")), "x_ofi1h": ("xofi_1h", OFI_T, ("with", "neutral", "against")),
         "x_fgap": ("fgap_h", FGAP_T, ("crowded", "flat", "relief"))}


def frame(df15, bnfund=None, hlfund=None):
    """Per 15m bar (label = bar open; values known at its close)."""
    import numpy as np, pandas as pd
    v = df15["volume"].replace(0, np.nan); tb = df15["taker_buy_volume"]
    out = pd.DataFrame(index=df15.index)
    out["xofi_15m"] = 2 * tb / v - 1
    out["xofi_1h"] = 2 * tb.rolling(4).sum() / v.rolling(4).sum() - 1
    if bnfund is not None and hlfund is not None:
        idx = df15.index + pd.Timedelta("15min")                       # known at the bar's close
        bn = (bnfund / 8).reindex(bnfund.index.union(idx)).ffill().reindex(idx).values
        hl = hlfund.reindex(hlfund.index.union(idx)).ffill().reindex(idx).values
        out["fgap_h"] = hl - bn
    else:
        out["fgap_h"] = np.nan
    return out


def rel(val, side: int, thr: float, labels: tuple) -> str:
    """Side-relative bucket: labels[0] when val * side >= thr, labels[2] when <= -thr, labels[1] between, 'na' when missing."""
    import math
    if val is None or (isinstance(val, float) and math.isnan(val)): return "na"
    x = val * side
    return labels[0] if x >= thr else labels[2] if x <= -thr else labels[1]


def live_raw(coins, hl_funding: dict, bn_funding: dict) -> dict:
    """Live values of the same features: Binance 15m klines (closed bars only) and live funding per hour."""
    import json, time, urllib.request
    out = {}
    for c in coins:
        try:
            rq = urllib.request.Request(f"https://fapi.binance.com/fapi/v1/klines?symbol={c}USDT&interval=15m&limit=6", headers={"User-Agent": "swan-paper/1 (read-only)"})
            k = [x for x in json.load(urllib.request.urlopen(rq, timeout=8)) if x[6] < time.time() * 1000]   # close time passed
            v = [float(x[5]) for x in k]; tb = [float(x[9]) for x in k]
            o15 = 2 * tb[-1] / v[-1] - 1 if v and v[-1] > 0 else None
            o1h = 2 * sum(tb[-4:]) / sum(v[-4:]) - 1 if len(v) >= 4 and sum(v[-4:]) > 0 else None
            out[c] = dict(xofi_15m=o15, xofi_1h=o1h, bar=k[-1][0] if k else None)
        except Exception as e:   # noqa: BLE001
            out[c] = dict(xofi_15m=None, xofi_1h=None, error=f"{type(e).__name__}")
        h, b = hl_funding.get(c), bn_funding.get(c)
        out[c]["fgap_h"] = None if h is None or b is None else h - b
    return out
