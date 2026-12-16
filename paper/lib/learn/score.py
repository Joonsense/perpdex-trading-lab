"""Profit history (owner 2026-10-22 "내가 원하는 것은 수익이다 그리고 승률이다"): the scoreboard total (every book, dollars) written
every 5 minutes by the live job (learn.readiness.run) to state/learn/score_history.jsonl, so the dashboard can show whether
the money is growing: change today (KST), over 7 days, and the curve. Reads the same files as dash.data.scoreboard (one
definition of the total); writes only the history file.
A row: {at, pnl, now, start, books, running, trades, win_trades, wins}. The total's start moves when a book is added, so the
curve is drawn in pnl (dollars over each book's own start), never in equity."""
from __future__ import annotations
import json, os, time

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
EVERY_S = 300
KEEP_DAYS = 120


def _j(p, d=None):
    try: return json.load(open(p))
    except Exception: return d   # noqa: BLE001


def path(sw: str = SW) -> str:
    return f"{sw}/state/learn/score_history.jsonl"


def compute(sw: str = SW) -> dict:
    import importlib
    from zoo import wallets as W
    from dash import data as DD
    importlib.reload(DD)                                   # the live job never restarts; read the scoreboard rules as edited
    importlib.reload(W)                                    # and the wallet membership rules (zoo.wallets, owner 2026-10-29 changes)
    live = _j(f"{sw}/state/zoo/state.json", {}) or {}
    return DD.scoreboard(W.rollup(), live.get("strategies") or {}, live.get("updated"))


def load(sw: str = SW, days: float | None = None, now: float | None = None) -> list:
    p = path(sw); out = []
    if not os.path.exists(p): return out
    cut = (now or time.time()) - days * 86400 if days else 0
    for ln in open(p):
        try:
            r = json.loads(ln)
            if r["at"] >= cut: out.append(r)
        except (ValueError, KeyError): pass
    return out


def record(sw: str = SW, now: float | None = None, sc: dict | None = None) -> dict | None:
    """Append one row when EVERY_S passed since the last one. Never raises."""
    try:
        now = now or time.time(); h = load(sw, days=1, now=now)
        if h and now - h[-1]["at"] < EVERY_S - 5: return None
        sc = sc or compute(sw)
        if sc.get("error") or "pnl" not in sc: return None
        row = dict(at=round(now, 1), **{k: sc.get(k) for k in ("pnl", "now", "start", "books", "running", "trades", "win_trades", "wins")})
        row["b"] = {r["key"]: r["pnl"] for r in sc.get("rows") or [] if r.get("key")}   # per book, for the public sparklines (2026-10-23 on)
        os.makedirs(os.path.dirname(path(sw)), exist_ok=True)
        with open(path(sw), "a") as f: f.write(json.dumps(row) + "\n")
        try:
            from learn import apy as AP
            if sc.get("park"): AP.accrue(sw, sc.get("rows") or [], sc["park"]["apy_pct"], now)
            AP.write_public(sw, AP.public(sc, summary(sw, now), public_extra(sw), now))
        except Exception:   # noqa: BLE001  the history row stands; the public summary failure is logged, not hidden
            import traceback
            with open(f"{sw}/logs/score_public.err", "a") as f: f.write(time.strftime("%Y-%m-%dT%H:%M:%SZ ", time.gmtime()) + traceback.format_exc() + "\n")
        return row
    except Exception:   # noqa: BLE001
        return None


def summary(sw: str = SW, now: float | None = None) -> dict:
    """Change today (since 00:00 KST), over 7 days, and a thinned curve (<= 300 points over 7 days) for the dashboard."""
    now = now or time.time(); h = load(sw, days=7.2, now=now)
    if not h: return dict(n=0)
    kst_midnight = (now + 9 * 3600) // 86400 * 86400 - 9 * 3600
    last = h[-1]
    def at_or_before(t):
        xs = [r for r in h if r["at"] <= t]
        return xs[-1] if xs else h[0]
    d0 = at_or_before(kst_midnight); w0 = at_or_before(now - 7 * 86400)
    step = max(1, len(h) // 300)
    return dict(n=len(h), last=last, today=round(last["pnl"] - d0["pnl"], 2), week=round(last["pnl"] - w0["pnl"], 2), since=h[0]["at"],
                curve=[[round(r["at"]), r["pnl"]] for r in h[::step]] + ([[round(last["at"]), last["pnl"]]] if (len(h) - 1) % step else []))


def daily(sw: str = SW, now: float | None = None, days: int = 14) -> list:
    """[[KST date, pnl change that day]] for the last `days` KST days, oldest first: the month/day grid every track-record page
    leads with (Collective2, Myfxbook; 2026-10-31). Change = last row of the day minus the last row before it (the first row
    of the day when there is none). Backfilled rows (before the history began) are skipped, so a day exists only with real rows."""
    now = now or time.time(); h = [r for r in load(sw, days=days + 1.5, now=now) if not r.get("backfill")]
    by, prev, out = {}, {}, []
    for r in h:
        d = time.strftime("%Y-%m-%d", time.gmtime(r["at"] + 9 * 3600)); by.setdefault(d, []).append(r)
    keys = sorted(by)
    for i, d in enumerate(keys):
        base = by[keys[i - 1]][-1]["pnl"] if i else by[d][0]["pnl"]
        out.append([d, round(by[d][-1]["pnl"] - base, 2)])
    return out[-days:]


WINDOWS = (("24h", 1.0), ("7d", 7.0), ("30d", 30.0), ("all", None))   # the period toggle every vault / bot page leads with (2026-10-29 teardown)
SPARK_PTS = 60


def _dd(vals: list) -> float:
    """Worst peak-to-trough drop in dollars over a pnl series (0 when it never fell)."""
    pk = None; mdd = 0.0
    for v in vals:
        pk = v if pk is None else max(pk, v); mdd = min(mdd, v - pk)
    return round(mdd, 2)


def episodes(seq: list, top: int = 3, min_usd: float = 1.0) -> list:
    """The largest drawdown episodes of the total (peak → trough, then recovered or still open), each split by book:
    the books whose pnl fell most between the peak row and the trough row (QuantConnect-style 'worst drawdowns', plus why).
    Rows without per-book values attribute nothing (never guessed)."""
    eps = []; pk = None; tr = None
    def close(rec):
        if pk is not None and tr is not None and pk["pnl"] - tr["pnl"] >= min_usd:
            bp, bt = pk.get("b") or {}, tr.get("b") or {}
            ch = sorted(((round(bt[k] - bp[k], 2), k) for k in bt if k in bp), key=lambda x: x[0])
            eps.append(dict(peak_at=round(pk["at"]), trough_at=round(tr["at"]), end_at=round(rec["at"]) if rec else None, usd=round(tr["pnl"] - pk["pnl"], 2),
                            books=[dict(key=k, usd=v) for v, k in ch[:3] if v < 0], attributed=bool(bp and bt)))
    for r in seq:
        if r.get("pnl") is None: continue
        if pk is None or r["pnl"] >= pk["pnl"]:
            close(r if tr is not None else None); pk = r; tr = None
        elif tr is None or r["pnl"] < tr["pnl"]: tr = r
    close(None)
    return sorted(eps, key=lambda e: e["usd"])[:top]


CORR_STEP_S = 3600     # hourly changes: 5-minute rows are mostly unchanged (books mark to market at their own cadence)
CORR_MIN_MOVES = 6     # a book needs at least this many hours that moved, or one shared jump would read as correlation
CORR_HIGH = 0.7


def correlation(seq: list) -> dict:
    """How much the books move together (owner 2026-10-29 "장부 간 상관을 숫자로"): Pearson correlation of hourly dollar
    changes per book, the pairs ranked, clusters of books that move together (|r| >= CORR_HIGH, linked), and the effective
    number of independent books n² / Σr² (14 books that all move together count as about 1). Books that barely moved are
    listed, not correlated."""
    import numpy as np
    rows = [r for r in seq if r.get("b")]
    if len(rows) < 3: return dict(n=0)
    buckets = {}
    for r in rows: buckets[int(r["at"] // CORR_STEP_S)] = r["b"]          # last row in each hour
    hs = sorted(buckets); keys = sorted({k for h in hs for k in buckets[h]})
    M = np.array([[buckets[h].get(k, np.nan) for k in keys] for h in hs], dtype=float)
    dX = np.diff(M, axis=0)
    ok = [j for j, k in enumerate(keys) if np.isfinite(dX[:, j]).sum() > 2 and int((np.abs(np.nan_to_num(dX[:, j])) > 1e-9).sum()) >= CORR_MIN_MOVES]
    quiet = [k for j, k in enumerate(keys) if j not in ok]
    if len(ok) < 2: return dict(n=len(ok), hours=len(hs), quiet=quiet)
    X = dX[:, ok]; X = X[np.isfinite(X).all(axis=1)]
    if len(X) < 12: return dict(n=0, hours=len(X), quiet=quiet)
    C = np.corrcoef(X.T); C = np.nan_to_num(C); K = [keys[j] for j in ok]; n = len(K)
    pairs = sorted(({"a": K[i], "b": K[j], "r": round(float(C[i, j]), 3)} for i in range(n) for j in range(i + 1, n)), key=lambda p: -p["r"])
    par = list(range(n))
    def find(i):
        while par[i] != i: par[i] = par[par[i]]; i = par[i]
        return i
    for i in range(n):
        for j in range(i + 1, n):
            if abs(C[i, j]) >= CORR_HIGH: par[find(i)] = find(j)
    groups = {}
    for i in range(n): groups.setdefault(find(i), []).append(K[i])
    return dict(n=n, hours=int(len(X)), keys=K, matrix=[[round(float(v), 2) for v in row] for row in C], pairs=pairs,
                clusters=sorted((g for g in groups.values() if len(g) > 1), key=len, reverse=True),
                eff_n=round(float(n * n / (C ** 2).sum()), 2), high=CORR_HIGH, quiet=quiet)


def _thin(pts: list, n: int = SPARK_PTS) -> list:
    if len(pts) <= n: return pts
    step = len(pts) / n
    return [pts[int(i * step)] for i in range(n)] + [pts[-1]]


def periods(sw: str = SW, now: float | None = None) -> dict:
    """Change, drawdown and a thinned curve per window (24h / 7d / 30d / all), for the total and for every book.
    A window longer than the history is marked full=False (the change is then since the first row, never extrapolated).
    A book added later starts at its first row (its own start), so its change is never mixed with the total's."""
    now = now or time.time(); h = load(sw, now=now)
    if not h: return dict(n=0)
    first = h[0]["at"]; out = dict(n=len(h), since=first, at=h[-1]["at"], windows={})
    keys = sorted({k for r in h for k in (r.get("b") or {})})
    for name, days in WINDOWS:
        t0 = first if days is None else now - days * 86400
        rows = [r for r in h if r["at"] >= t0]
        base = next((r for r in reversed(h) if r["at"] <= t0), None) or h[0]
        seq = ([base] if base is not rows[0] else []) + rows if rows else [base]
        tot = [r["pnl"] for r in seq if r.get("pnl") is not None]
        w = dict(full=days is None or first <= t0, days=round((now - max(t0, first)) / 86400, 2),
                 pnl=round(tot[-1] - tot[0], 2) if tot else None, dd=_dd(tot),
                 curve=[[round(r["at"]), r["pnl"]] for r in _thin(seq)], episodes=episodes(seq), corr=correlation(seq), books={})
        for k in keys:
            bs = [(r["at"], r["b"][k]) for r in seq if k in (r.get("b") or {})]
            if not bs: continue
            vals = [v for _, v in bs]
            w["books"][k] = dict(chg=round(vals[-1] - vals[0], 2), dd=_dd(vals), full=w["full"] and bs[0][0] <= max(t0, first) + 900,
                                 spark=[round(v, 2) for _, v in _thin(bs, 40)], t=[round(t) for t, _ in _thin(bs, 40)])
        out["windows"][name] = w
    return out


def public_extra(sw: str = SW) -> dict:
    """The pre-registered verdict's progress and the strategy board's counts for the public /lab/ page. Never raises."""
    out = {}
    try:   # the period toggle for the public page: total change and drawdown per window, no per-book names
        out["windows"] = {k: {f: w.get(f) for f in ("pnl", "dd", "full", "days")} for k, w in (periods(sw).get("windows") or {}).items()}
    except Exception: pass   # noqa: BLE001
    try: out["daily"] = daily(sw)   # the day-by-day grid, losses included (2026-10-31)
    except Exception: pass   # noqa: BLE001
    try:
        from learn import apy as AP
        out["feed"] = AP.feed(sw)
        out["open"] = AP.open_now(sw)
        out.update(AP.risk(load(sw)))
    except Exception: pass   # noqa: BLE001
    try:
        from learn import verdict as VD
        v = VD.state(sw); c = v.get("criteria") or {}
        sm = v.get("sample") or {}
        out["verdict"] = dict(status=v.get("status"), strategy=v.get("strategy"), registered=v.get("registered"),
                              sample={k: sm.get(k) for k in ("n", "win", "mean_bp", "pf", "max_consec_losses")},
                              futility=(v.get("futility") or {}).get("status"),
                              criteria={k: c.get(k) for k in ("n_min", "mean_bp_min", "win_min", "pf_min", "max_consec_losses")})
    except Exception: pass   # noqa: BLE001
    try:
        b = _j(f"{sw}/state/learn/board.json", {}) or {}
        out["board"] = dict(at=b.get("at"), counts=b.get("counts"), tested=len(b.get("rows") or []),
                            top=[dict(rank=r.get("rank"), id=r.get("id"), label=r.get("label"), tf=r.get("tf"), tier=r.get("tier"),
                                      oos={k: (r.get("oos") or {}).get(k) for k in ("n", "win", "mean_bp", "pf")},
                                      holdout={k: (r.get("holdout") or {}).get(k) for k in ("status", "n", "mean_bp")})
                                 for r in sorted(b.get("rows") or [], key=lambda r: r.get("rank") or 999)[:10]])
    except Exception: pass   # noqa: BLE001
    return out
