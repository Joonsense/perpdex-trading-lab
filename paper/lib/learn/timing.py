"""Entry timing of the liquidation-cascade fade (idea queue "청산 페이드 진입 타이밍"). OBSERVATION ONLY: the verdict
strategy is frozen until its pre-registered verdict, so this only MEASURES; any timing rule waits for the verdict.

record(): when a fade signal enters the decision ledger (base coins, and the extra-coin observation rows: the same signal
type, more samples), a background thread reads the Hyperliquid mid at OFFSETS seconds after the signal and appends one line
to state/learn/timing.jsonl {signal_id, coin, side, at, strategy, mids{offset: mid}}.
study(): per offset, what waiting would have changed at the entry: gain_bp = side x (mid at 0 / mid at offset - 1) x 1e4
(positive = the price moved against the signal first, so entering later was cheaper), mean, median, share positive, and the
worst adverse move within 15 minutes. n < MIN_N: shown, no conclusion."""
from __future__ import annotations
import json, os, statistics, threading, time

LIVE = False
SW = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../.."))
OUT = f"{SW}/state/learn/timing.jsonl"
OFFSETS = (0, 15, 30, 60, 120, 300, 600, 900)
MIN_N = 10
MAX_LAG_S = 180      # a record that started more than this after the signal time is kept but not studied


def _mid(coin: str) -> float | None:
    from micro_scalp import data as D
    try:
        v = D._post({"type": "allMids"}).get(coin)
        return float(v) if v is not None else None
    except Exception:   # noqa: BLE001
        return None


def _sample(row: dict, out: str, mid_fn, sleep) -> dict:
    t0 = time.time(); mids = {}
    for off in OFFSETS:
        wait = t0 + off - time.time()
        if wait > 0: sleep(wait)
        mids[str(off)] = mid_fn(row["coin"])
    rec = dict(row, mids=mids, t0=t0)
    with open(out, "a") as f: f.write(json.dumps(rec, default=str) + "\n")
    return rec


def record(signal_id: str, coin: str, side: int, strategy: str, at: str, out: str = OUT, mid_fn=None, sleep=time.sleep, background: bool = True,
           lag_s: float | None = None, ref_px: float | None = None):
    """Never raises; returns the thread (or the record when background=False). lag_s = seconds between the signal time and
    this start (the extra-coin rows can enter the ledger minutes late). ref_px = the price the backtest would have entered at
    (the signal bar's close), so the path can be read against it (forward.entry_path)."""
    try:
        row = dict(signal_id=signal_id, coin=coin, side=int(side), strategy=strategy, at=str(at), lag_s=None if lag_s is None else round(lag_s, 1),
                   ref_px=None if ref_px is None else float(ref_px))
        mf = mid_fn or _mid
        if not background: return _sample(row, out, mf, sleep)
        t = threading.Thread(target=_sample, args=(row, out, mf, sleep), daemon=True, name=f"timing-{coin}"); t.start(); return t
    except Exception:   # noqa: BLE001
        return None


def load(p: str = OUT) -> list:
    if not os.path.exists(p): return []
    out = []
    for ln in open(p):
        try: out.append(json.loads(ln))
        except ValueError: pass
    return out


def study(rows: list) -> dict:
    late = [r for r in rows if (r.get("lag_s") or 0) > MAX_LAG_S]
    rows = [r for r in rows if (r.get("lag_s") or 0) <= MAX_LAG_S]
    res = dict(n=len(rows), late=len(late), by_offset={}, by_strategy={})
    for k in sorted({r.get("strategy") for r in rows}): res["by_strategy"][k] = sum(r.get("strategy") == k for r in rows)
    adverse = []
    for off in OFFSETS[1:]:
        g = []
        for r in rows:
            m0, m1 = (r.get("mids") or {}).get("0"), (r.get("mids") or {}).get(str(off))
            if m0 and m1: g.append(r["side"] * (m0 / m1 - 1) * 1e4)
        res["by_offset"][str(off)] = dict(n=len(g), mean_bp=round(statistics.mean(g), 2) if g else None, median_bp=round(statistics.median(g), 2) if g else None,
                                          share_better=round(sum(x > 0 for x in g) / len(g), 3) if g else None)
    for r in rows:
        m = r.get("mids") or {}; m0 = m.get("0")
        xs = [r["side"] * (v / m0 - 1) * 1e4 for k, v in m.items() if v and m0 and k != "0"]
        if xs: adverse.append(min(xs))
    res["worst_adverse_15m_bp"] = dict(median=round(statistics.median(adverse), 2), worst=round(min(adverse), 2)) if adverse else None
    res["status"] = "insufficient" if len(rows) < MIN_N else "measured"
    res["why"] = f"신호 {len(rows)}/{MIN_N}건" if len(rows) < MIN_N else "측정치 (청산 페이드는 판정 전이라 규칙으로 쓰지 않음)"
    return res


def adverse_at(rows: list, strategy: str, off: int, max_lag_s: float) -> dict:
    """For one strategy's rows recorded within max_lag_s of the signal: how much worse than the signal bar's close (ref_px)
    the mid was `off` seconds after recording began, in bp, positive = the price had already moved the signal's way (a later
    entry gives up that much). Rows without ref_px fall back to the mid at offset 0."""
    g = []
    for r in rows:
        if r.get("strategy") != strategy or (r.get("lag_s") or 0) > max_lag_s: continue
        m = r.get("mids") or {}; ref = r.get("ref_px") or m.get("0"); mt = m.get(str(off))
        if ref and mt: g.append(r["side"] * (mt / ref - 1) * 1e4)
    return dict(n=len(g), mean_bp=round(statistics.mean(g), 2) if g else None, median_bp=round(statistics.median(g), 2) if g else None,
                share_worse=round(sum(x > 0 for x in g) / len(g), 3) if g else None)


# ---------------- minute path from HL 1m candles (every row, whatever its lag; HL keeps ~3.5 days of 1m bars) ----------------
CACHE = f"{SW}/state/learn/timing_paths.json"


def candle_path(coin: str, at, post=None) -> dict | None:
    """{offset_s: price}: 0 = the open of the signal's minute, 60 x k = the close of the k-th minute after it."""
    import pandas as pd
    t = pd.Timestamp(at).floor("min"); s_ms = int(t.timestamp() * 1000)
    try:
        if post is None:
            from micro_scalp import data as D
            post = D._post
        d = post({"type": "candleSnapshot", "req": {"coin": coin, "interval": "1m", "startTime": s_ms, "endTime": s_ms + 16 * 60_000}})
    except Exception:   # noqa: BLE001
        return None
    bars = {int(x["t"]): x for x in d or []}
    if s_ms not in bars: return None
    out = {"0": float(bars[s_ms]["o"])}
    for k in (1, 2, 5, 10, 15):
        b = bars.get(s_ms + (k - 1) * 60_000)
        if b: out[str(60 * k)] = float(b["c"])
    return out if len(out) > 1 else None


def enrich(sw: str = SW, post=None) -> int:
    """Fill the minute path of every recorded signal not yet in the cache (once each). Returns how many were added."""
    p = f"{sw}/state/learn/timing_paths.json"
    try: cache = json.load(open(p))
    except Exception: cache = {}   # noqa: BLE001
    n = 0
    for r in load(f"{sw}/state/learn/timing.jsonl"):
        if r["signal_id"] in cache: continue
        cp = candle_path(r["coin"], r["at"], post)
        if cp: cache[r["signal_id"]] = cp; n += 1
        time.sleep(0.2 if post is None else 0)
    t = p + ".tmp"; json.dump(cache, open(t, "w")); os.replace(t, p)
    return n


def minute_study(sw: str = SW) -> dict:
    """Waiting at minute resolution on every recorded signal (candle paths), the same gain_bp as study()."""
    try: cache = json.load(open(f"{sw}/state/learn/timing_paths.json"))
    except Exception: cache = {}   # noqa: BLE001
    rows = [dict(r, mids=cache[r["signal_id"]]) for r in load(f"{sw}/state/learn/timing.jsonl") if r["signal_id"] in cache]
    for r in rows: r["lag_s"] = 0                                      # the candle path starts at the signal minute itself
    res = study(rows); res["source"] = "HL 1분봉 (모든 신호, 지연 무관)"; return res


def run(sw: str = SW) -> dict:
    """Daily (bin/lab.py): enrich, both studies -> state/learn/timing.json, a chronicle line when the answer changes."""
    added = enrich(sw)
    out = dict(at=time.time(), added=added, sampled=study(load(f"{sw}/state/learn/timing.jsonl")), minute=minute_study(sw))
    t = f"{sw}/state/learn/timing.json.tmp"; json.dump(out, open(t, "w"), default=str); os.replace(t, f"{sw}/state/learn/timing.json")
    try:
        from lab import chronicle as CH
        m = out["minute"]
        CH.append(sw, "study", "fade_entry_timing", dict(status=m["status"], n=m["n"], why=m["why"],
                                                         by_offset={k: {x: v.get(x) for x in ("n", "mean_bp", "share_better")} for k, v in m["by_offset"].items()} if m["n"] >= MIN_N else None))
    except Exception: pass   # noqa: BLE001
    return out
