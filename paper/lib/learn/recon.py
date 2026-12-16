"""Signal reconciliation (2026-10-22): did the live path record every signal the strategy's own code fires? OBSERVATION ONLY.

The pre-registered verdict counts decision-ledger rows of the verdict strategy. A row exists only if the zoo loop computed
the position (5-minute cycle, last ~60 OI bars), the live judge saw it before it expired and the ledger stored it. Any break
in that chain (a stopped loop, a data gap, a code bug) silently thins the sample. This recomputes the strategy from scratch on
fresh Hyperliquid 15m candles, HL funding and Binance OI (29 days, the series the zoo loop reads 60 bars of), finds every
entry since the verdict's `since`, and matches it to ledger rows of the strategy (same coin and side, ledger time within
MATCH_MIN after the decision bar opened). Entries younger than SETTLE_MIN are left out (the live path may still be on them).
  missed   the code fired, no ledger row: the sample lost a trade (alert)
  extra    a ledger row the recomputation does not fire (data revision or a different OI sample; shown, no alert)
Writes state/learn/recon.json. Runs in a background thread at most every EVERY_S (lib/learn/readiness.py)."""
from __future__ import annotations
import json, os, threading, time

LIVE = False
SW = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../.."))
OUT = f"{SW}/state/learn/recon.json"
MATCH_MIN, SETTLE_MIN, EVERY_S = 60, 60, 6 * 3600
_RUNNING = threading.Lock()


def _j(p, d=None):
    try: return json.load(open(p))
    except Exception: return d   # noqa: BLE001


def entries(fn, params: dict, frames: dict, since) -> list:
    """Strategy entries per coin: the decision bar where the position turns non-zero (or flips side)."""
    import numpy as np, pandas as pd
    out = []
    for c, df in frames.items():
        p = fn(df, c, **params)
        if isinstance(p, tuple): p = p[0]
        p = pd.Series(np.sign(np.asarray(p, dtype=float)), index=df.index).fillna(0.0)
        new = (p != 0) & (p != p.shift(1).fillna(0.0))
        for t in p.index[new.values]:
            if t >= since: out.append(dict(coin=c, side=int(p[t]), bar=t))
    return sorted(out, key=lambda x: x["bar"])


def match(exp: list, rows: dict, strategy: str, now, match_min: int = MATCH_MIN, settle_min: int = SETTLE_MIN) -> dict:
    import pandas as pd
    led = [dict(at=pd.Timestamp(r["at"]), coin=r["symbol"], side=int(r["side"]), id=k) for k, r in (rows or {}).items()
           if strategy in (r.get("strategies") or [])]
    used, matched, missed, young = set(), [], [], []
    for e in exp:
        if now - e["bar"] < pd.Timedelta(minutes=settle_min): young.append(e); continue
        hit = next((l for l in led if l["id"] not in used and l["coin"] == e["coin"] and l["side"] == e["side"]
                    and e["bar"] <= l["at"] <= e["bar"] + pd.Timedelta(minutes=match_min)), None)
        if hit: used.add(hit["id"]); matched.append(dict(e, ledger_at=str(hit["at"]), lag_min=round((hit["at"] - e["bar"]).total_seconds() / 60, 1)))
        else: missed.append(e)
    extra = [l for l in led if l["id"] not in used]
    s = lambda xs: [{k: (str(v) if k in ("bar", "at") else v) for k, v in x.items()} for x in xs]
    return dict(expected=len(exp) - len(young), matched=len(matched), missed=s(missed), extra=s(extra), young=len(young), matches=s(matched),
                status="ok" if not missed else "missed",
                why=f"코드 신호 {len(exp) - len(young)}건 중 장부 {len(matched)}건" + (f", 빠짐 {len(missed)}건" if missed else "") + (f", 장부에만 {len(extra)}건" if extra else ""))


def frames_15m(coins, since_ms: int) -> dict:
    """HL 15m candles + HL funding + Binance OI (29 d), the zoo.live frame recipe."""
    from micro_scalp import data as D
    from zoo import live as L
    import pandas as pd
    now_ms = int(time.time() * 1000); out = {}
    for c in coins:
        k = L.candles(c, "15m", now_ms)
        fund = D.hl_funding(c, since_ms - 3 * 86_400_000)
        oi = D.binance_oi(c, since_ms - 2 * 86_400_000, now_ms)
        out[c] = L.frame(k, "15m", fund, oi); time.sleep(0.3)
    return out


def run(sw: str = SW) -> dict | None:
    """Recompute and write recon.json. One at a time; never raises."""
    if not _RUNNING.acquire(blocking=False): return None
    try:
        import pandas as pd
        from zoo import registry as R
        from micro_scalp import data as D
        cfg = _j(f"{sw}/config/scoring.json", {}) or {}; v = cfg.get("verdict") or {}
        k, since = v.get("strategy"), pd.Timestamp(str(v.get("since")), tz="UTC") if v.get("since") else None
        if not k or since is None: return None
        s = R.load()[k]
        if s.get("tf") != "15m": return None
        fr = frames_15m(D.COINS, int(since.timestamp() * 1000))
        now = pd.Timestamp.now("UTC")
        res = match(entries(s["fn"], s["params"], fr, since), (_j(f"{sw}/state/learn/ledger.json", {}) or {}).get("rows") or {}, k, now)
        res.update(at=str(now), strategy=k, since=str(since), coins=sorted(fr), first_bar={c: str(f.index[0]) for c, f in fr.items()},
                   rule=__doc__.split("\n")[0])
        t = f"{sw}/state/learn/recon.json.tmp"; json.dump(res, open(t, "w"), default=str, ensure_ascii=False); os.replace(t, f"{sw}/state/learn/recon.json")
        return res
    except Exception as e:   # noqa: BLE001
        try:
            json.dump(dict(at=time.time(), status="error", why=f"{type(e).__name__}: {e}"[:200]), open(f"{sw}/state/learn/recon.json", "w"))
        except OSError: pass
        return None
    finally:
        _RUNNING.release()


def kick(sw: str = SW) -> None:
    """Start run() in a background thread when recon.json is older than EVERY_S (or missing)."""
    p = f"{sw}/state/learn/recon.json"
    if os.path.exists(p) and time.time() - os.path.getmtime(p) < EVERY_S: return
    if _RUNNING.locked(): return
    threading.Thread(target=run, args=(sw,), daemon=True, name="recon").start()
