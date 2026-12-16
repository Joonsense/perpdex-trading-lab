"""Market regime per coin and for the whole market, from data the system already collects. OBSERVATION ONLY: nothing reads
this to change a target, an order or a shadow position (bin/shadow.py and the engine cores never open these files).

Inputs per coin (15m HL bars + Binance OI + HL funding, onchain depth snapshot/history):
  ret_7d, ret_24h, rv_pct (24h realized vol percentile in 30 days), atr_pct (ATR14 / close), vol_ratio (24h quote volume
  / 30-day median day), oi_1h, oi_4h, funding_h (HL hourly), funding_pct (percentile of funding in its 30 days),
  cascade (lib/learn/features.cascade_state on the last closed bar), basis_z (largest |z| of Lighter / Extended vs HL from
  depth.csv), spread_bp and depth10_usd (HL book), corr_btc (30-day 1h-return correlation with BTC)
Labels (fixed thresholds, set before looking at outcomes):
  liquidation_stress  cascade continuation/exhaustion on the last bar and OI fell >= 1% in the last hour
  liquidity_thin      HL spread >= 3bp or depth within +-10bp < $200k
  basis_dislocation   |basis z| >= 2 with >= 24 samples
  funding_extreme     funding percentile (mid-rank) >= 95% and above 2x the HL baseline (0.0025%/h), or <= 5% and negative
                      (needs >= 7 days of funding)
  high_volatility     rv_pct >= 0.8          low_volatility   rv_pct <= 0.2
  trend_up            ret_7d >= +3% and ret_24h >= 0     trend_down   ret_7d <= -3% and ret_24h <= 0
  range               |ret_7d| < 3%
The primary regime is the first true label in that order (labels coexist; the order is fixed, not a tie-break by chance).
confidence = share of the 10 inputs that are present; under 0.6 the regime is `unknown` with data_quality `insufficient`
(never a guessed value).
status (what the judgement may use):
  coin    ok | low_confidence (confidence < coin_min_confidence) | unknown (no data, or no label matched)
  market  ok | low_confidence (top vote share of all coins < market_min_confidence) | ambiguous (two or more regimes tie
          for the most votes: no representative is picked) | unknown (too few coins with status ok)
  Only status ok feeds a decision (regime_fit score, final signal). low_confidence / ambiguous are shown and kept for analysis.
basis = why this regime was chosen, tie = the tied regimes and their votes.
"""
from __future__ import annotations
import hashlib, math
import numpy as np, pandas as pd

LIVE = False
VERSION = "regime.v1"
ORDER = ("liquidation_stress", "liquidity_thin", "basis_dislocation", "funding_extreme", "high_volatility",
         "trend_up", "trend_down", "low_volatility", "range")
INPUTS = ("ret_7d", "ret_24h", "rv_pct", "atr_pct", "vol_ratio", "oi_1h", "funding_pct", "cascade", "basis_z", "spread_bp")
TTL_MIN = 30
COIN_MIN_CONF = 0.8      # defaults; judge passes config/scoring.json "regime"
MARKET_MIN_CONF = 0.5


def _f(x):
    try:
        x = float(x)
        return x if math.isfinite(x) else None
    except (TypeError, ValueError):
        return None


def coin_features(df: pd.DataFrame, depth_row: dict | None = None, basis_hist: list | None = None, btc_close: pd.Series | None = None) -> dict:
    """Numbers known at the last closed bar of df (15m)."""
    from learn.features import cascade_state
    c = df.close; d = 96; h = 4
    r = c.pct_change()
    rv = r.rolling(d, min_periods=d // 2).std(); rvp = rv.rolling(30 * d, min_periods=5 * d).rank(pct=True)
    tr = pd.concat([df.high - df.low, (df.high - c.shift()).abs(), (df.low - c.shift()).abs()], axis=1).max(axis=1)
    qv = (df["volume"] * c) if "volume" in df else pd.Series(np.nan, index=df.index)
    day = qv.rolling(d, min_periods=d).sum(); med = day.rolling(30 * d, min_periods=5 * d).median()
    oi = df["oi"] if "oi" in df else pd.Series(np.nan, index=df.index)
    f = df["hlfund_rate"] if "hlfund_rate" in df else pd.Series(np.nan, index=df.index)
    fh = f.dropna()
    w = fh.iloc[-30 * d:]; v = fh.iloc[-1] if len(fh) else None
    fpct = float(((w < v).sum() + 0.5 * (w == v).sum()) / len(w)) if len(fh) >= 7 * d else None   # mid-rank: HL sits on its baseline most hours
    out = dict(close=_f(c.iloc[-1]), ret_7d=_f(c.iloc[-1] / c.iloc[-1 - 7 * d] - 1) if len(c) > 7 * d else None,
               ret_24h=_f(c.iloc[-1] / c.iloc[-1 - d] - 1) if len(c) > d else None, rv_pct=_f(rvp.iloc[-1]),
               atr_pct=_f(tr.rolling(14).mean().iloc[-1] / c.iloc[-1]), vol_ratio=_f(day.iloc[-1] / med.iloc[-1]) if med.notna().iloc[-1] else None,
               oi_1h=_f(oi.iloc[-1] / oi.iloc[-1 - h] - 1) if len(oi) > h else None, oi_4h=_f(oi.iloc[-1] / oi.iloc[-1 - 4 * h] - 1) if len(oi) > 4 * h else None,
               funding_h=_f(f.iloc[-1]), funding_pct=fpct, cascade=str(cascade_state(df)[-1]) if "oi" in df and oi.notna().iloc[-1] else None,
               bar=str(df.index[-1]))
    series = (basis_hist if basis_hist and isinstance(basis_hist[0], list) else [basis_hist]) if basis_hist else []
    z = [(xs[-1] - np.mean(xs)) / np.std(xs) for xs in series if len(xs) >= 24 and np.std(xs) > 0]
    out["basis_z"] = _f(max(z, key=abs)) if z else None
    out["spread_bp"] = _f((depth_row or {}).get("spread_bp")); out["depth10_usd"] = _f((depth_row or {}).get("depth10"))
    if btc_close is not None and len(btc_close) > 30 * 4:
        a = c.resample("1h").last().pct_change().tail(30 * 24); b = btc_close.resample("1h").last().pct_change().reindex(a.index)
        out["corr_btc"] = _f(a.corr(b))
    else:
        out["corr_btc"] = None
    return out


def labels(x: dict) -> list:
    g = lambda k: x.get(k)
    L = []
    if g("cascade") in ("continuation", "exhaustion") and g("oi_1h") is not None and g("oi_1h") <= -0.01: L.append("liquidation_stress")
    if (g("spread_bp") is not None and g("spread_bp") >= 3) or (g("depth10_usd") is not None and g("depth10_usd") < 200_000): L.append("liquidity_thin")
    if g("basis_z") is not None and abs(g("basis_z")) >= 2: L.append("basis_dislocation")
    fp, fh = g("funding_pct"), g("funding_h")
    if fp is not None and fh is not None and ((fp >= 0.95 and fh > 2.5e-5) or (fp <= 0.05 and fh < 0)): L.append("funding_extreme")
    if g("rv_pct") is not None and g("rv_pct") >= 0.8: L.append("high_volatility")
    if g("ret_7d") is not None and g("ret_24h") is not None:
        if g("ret_7d") >= 0.03 and g("ret_24h") >= 0: L.append("trend_up")
        elif g("ret_7d") <= -0.03 and g("ret_24h") <= 0: L.append("trend_down")
    if g("rv_pct") is not None and g("rv_pct") <= 0.2: L.append("low_volatility")
    if g("ret_7d") is not None and abs(g("ret_7d")) < 0.03: L.append("range")
    return L


def classify(coin: str, x: dict, detected_at: pd.Timestamp, min_conf: float = COIN_MIN_CONF) -> dict:
    present = sum(x.get(k) is not None for k in INPUTS); conf = round(present / len(INPUTS), 2)
    L = labels(x)
    if conf < 0.6:
        primary, dq, status = "unknown", "insufficient", "unknown"
        basis = f"입력 {present}/{len(INPUTS)}개 ({conf:.0%}) < 60%: 판별 안 함"
    elif not L:
        primary, dq, status = "unknown", "ok" if conf >= 0.9 else "partial", "unknown"
        r7, r1 = x.get("ret_7d"), x.get("ret_24h")
        basis = "기준에 맞는 국면 없음" + (f" (7일 {r7 * 100:+.1f}%, 24시간 {r1 * 100:+.1f}%: 방향 엇갈림)" if r7 is not None and r1 is not None and abs(r7) >= 0.03 else "")
    else:
        primary, dq = next(r for r in ORDER if r in L), "ok" if conf >= 0.9 else "partial"
        status = "ok" if conf >= min_conf else "low_confidence"
        basis = f"라벨 {', '.join(L)} 중 우선순위 1위 {primary}" + (f" · 신뢰도 {conf} < {min_conf}" if status == "low_confidence" else "")
    rid = hashlib.sha1(f"{coin}|{primary}|{','.join(L)}|{detected_at.floor('15min')}".encode()).hexdigest()[:12]
    return dict(regime_id=rid, regime_version=VERSION, coin=coin, regime=primary, status=status, usable=status == "ok", labels=L,
                detected_at=str(detected_at), confidence=conf, min_confidence=min_conf, basis=basis,
                features={k: (round(v, 6) if isinstance(v, float) else v) for k, v in x.items()},
                data_quality=dq, missing=[k for k in INPUTS if x.get(k) is None], expires_at=str(detected_at + pd.Timedelta(minutes=TTL_MIN)))


def market(records: list, detected_at: pd.Timestamp, min_conf: float = MARKET_MIN_CONF) -> dict:
    """Market regime = the most common primary regime among coins with status ok. confidence = its votes / all coins.
    A tie for the most votes is `ambiguous` (no representative is picked); a share under min_conf is `low_confidence`."""
    n = len(records); ok = [r for r in records if r.get("status") == "ok"]      # a record without status is not usable
    base = dict(regime_version=VERSION, detected_at=str(detected_at), coins_total=n, coins_used=len(ok), min_confidence=min_conf,
                coins_low_confidence=[r["coin"] for r in records if r.get("status") == "low_confidence"],
                coins_unknown=[r["coin"] for r in records if r["regime"] == "unknown"],
                expires_at=str(detected_at + pd.Timedelta(minutes=TTL_MIN)))
    if len(ok) < max(3, n // 2):
        return dict(base, regime_id=None, regime="unknown", status="unknown", usable=False, confidence=0.0, data_quality="insufficient",
                    votes={}, tie=None, candidates=[], basis=f"판별 가능한 코인 {len(ok)}/{n}개 < {max(3, n // 2)}개")
    votes = {}
    for r in ok: votes[r["regime"]] = votes.get(r["regime"], 0) + 1
    votes = dict(sorted(votes.items(), key=lambda kv: (-kv[1], ORDER.index(kv[0]))))
    best = max(votes.values()); top = [k for k, v in votes.items() if v == best]
    conf = round(best / n, 2); by = {k: [r["coin"] for r in ok if r["regime"] == k] for k in top}
    if len(top) > 1:
        regime, status = "ambiguous", "ambiguous"
        basis = "동률 " + " · ".join(f"{k} {best}표({', '.join(by[k])})" for k in top) + f" / 코인 {n}개: 대표 국면 정하지 않음"
    else:
        regime = top[0]; status = "ok" if conf >= min_conf else "low_confidence"
        basis = f"{regime} {best}표({', '.join(by[regime])}) / 코인 {n}개 = {conf}" + (f" < {min_conf}" if status == "low_confidence" else f" ≥ {min_conf}")
    return dict(base, regime_id=hashlib.sha1(f"market|{regime}|{','.join(top)}|{detected_at.floor('15min')}".encode()).hexdigest()[:12],
                regime=regime, status=status, usable=status == "ok", confidence=conf, data_quality="ok", votes=votes,
                tie=dict(tied=top, votes=best, coins=by) if len(top) > 1 else None, candidates=top, basis=basis)
