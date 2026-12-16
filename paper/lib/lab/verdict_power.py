"""How often does the pre-registered verdict get it wrong? (2026-10-23, "트레이딩 자동시스템 초고도화"). RESEARCH ONLY: reads
the 1-year fade journal and config/scoring.json, writes state/lab/verdict_power.json and a chronicle line; changes no
criterion, hash, plan or order.

The verdict (lib/learn/verdict.py, registered 2026-10-21) fixed its false-FAIL risk (a fade as good as in-sample fails the
win-rate criterion about 1 time in 3 at 30 trades, accepted by owner). Its false-PASS risk was never measured: how often a
fade with NO edge clears every criterion by luck. Two things make that rate larger than a coin-flip intuition says:
  1. 30 trades is a small sample against a ~150 bp spread per trade: the mean alone clears 10 bp by luck often.
  2. Trades are not independent: one market-wide cascade fires the fade on several of the 6 coins inside the hour
     (1-year journal: 2.7 trades per event), so 30 trades are ~11 independent draws.
Method: resample the fade's own 1-year journal trades (exact price accounting, after Lighter costs), shifted so the true
mean per trade is a chosen edge (0 = no edge, the registered 10 bp, the out-of-sample mean, the unshifted sample), and run
each simulated sample through verdict.state() itself (same criteria, the registered futility rule on every prefix, no
sealed holdout: it has no trades yet). Two resampling modes:
  iid     trades drawn one by one (what the criteria implicitly assume)
  event   whole events drawn (trades whose entries sit within EVENT_GAP_MIN of the previous one, across coins), keeping
          the clustering the live sample will have
Variants of n_min (same per-trade thresholds) show what a larger sample buys. The registered verdict is not touched: a
variant is a number for the owner's decision, never applied here."""
from __future__ import annotations
import copy, json, os, time
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
STRAT = "liquidation_cascade_fade"
EVENT_GAP_MIN = 60                     # same 1-hour window as the fade event-cap study (2026-10-22)
SIMS = 2000                            # per cell: standard error of a rate <= 1.1 %p (about 35 s for the 24 cells)
N_VARIANTS = (30, 50, 80)


def trades(sw: str = SW) -> pd.DataFrame:
    # the journal is this repo's own state file (bin/learn.py writes it), the same pickle every learn module reads
    j = pd.read_pickle(f"{sw}/state/learn/journal_bt.pkl")
    t = j[j.strategy == STRAT][["coin", "entry", "pnl"]].copy()
    t["entry"] = pd.DatetimeIndex(t.entry); t = t.sort_values("entry").reset_index(drop=True)
    gap = np.diff(t.entry.values.astype("datetime64[m]").astype(np.int64))
    t["event"] = np.r_[0, np.cumsum(gap > EVENT_GAP_MIN)]
    t["bp"] = t.pnl * 1e4
    return t


def _cfg(v: dict, n_min: int) -> dict:
    """The registered verdict with n_min swapped (hashes recomputed on this in-memory copy only)."""
    from learn import verdict as V
    w = copy.deepcopy(v); w["criteria"]["n_min"] = n_min
    w["sha256"] = V.digest(w)
    if w.get("futility"): w["futility"]["sha256"] = V.futility_digest(w)
    return {"verdict": w}


def judge(bps, cfg: dict) -> str:
    """verdict.state() on one simulated sample; futility is checked on every prefix as the live job would."""
    from learn import verdict as V
    v = cfg["verdict"]; c = v["criteria"]; N = int(c["n_min"]); f = v.get("futility") or {}
    t0 = pd.Timestamp(v["since"], tz="UTC")                     # 2 h apart: ordered, and each its own event for verdict.events (information only)
    fld = V._field(c)                                           # the outcome field the registered sample reads (2026-10-27: orig_out)
    rows = {str(i): {"strategies": [v["strategy"]], "done": True, fld: dict(ret_bp=float(x)), "at": (t0 + pd.Timedelta(hours=2 * i)).isoformat()} for i, x in enumerate(bps[:N])}
    if f:
        for n in range(int(f.get("min_n", 1)), N):                 # the early stop could have ended it before N
            pre = {k: r for k, r in rows.items() if int(k) < n}
            if V.state(cfg=cfg, ledger=dict(rows=pre), sealed={})["status"] == "futile": return "futile"
    return V.state(cfg=cfg, ledger=dict(rows=rows), sealed={})["status"]


def simulate(t: pd.DataFrame, cfg: dict, edge_bp: float, mode: str, sims: int = SIMS, seed: int = 7) -> dict:
    rng = np.random.default_rng(seed); N = int(cfg["verdict"]["criteria"]["n_min"])
    x = t.bp.values - t.bp.mean() + edge_bp
    evs = [x[t.event.values == e] for e in np.unique(t.event.values)]
    out = dict(pass_=0, fail=0, futile=0)
    for _ in range(sims):
        if mode == "event":
            s = []
            while len(s) < N: s.extend(evs[rng.integers(len(evs))])
        else: s = x[rng.integers(len(x), size=N)]
        st = judge(s, cfg); out["pass_" if st == "pass" else st] += 1
    return dict(edge_bp=round(edge_bp, 2), mode=mode, n_min=N, pass_rate=round(out["pass_"] / sims, 4), futile_rate=round(out["futile"] / sims, 4), sims=sims)


def run(sw: str = SW, sims: int = SIMS) -> dict:
    from learn import verdict as V
    from zoo import evaluate as E
    v = (json.load(open(f"{sw}/config/scoring.json")) or {}).get("verdict") or {}
    if v.get("sha256") != V.digest(v): return dict(status="invalid", why="등록 판정 해시 불일치: 측정 안 함")
    t = trades(sw); split = pd.Timestamp(E.BL.SPLIT)
    split = split.tz_localize("UTC") if split.tzinfo is None else split
    oos = float(t.bp[t.entry >= split].mean()); full = float(t.bp.mean())
    edges = dict(none=0.0, threshold=float(v["criteria"]["mean_bp_min"]), oos=oos, sample=full)
    cells = [dict(simulate(t, _cfg(v, n), e, m, sims), edge=k) for n in N_VARIANTS for k, e in edges.items() for m in ("iid", "event")]
    reg = {(c["edge"], c["mode"]): c for c in cells if c["n_min"] == v["criteria"]["n_min"]}
    fp = reg[("none", "event")]["pass_rate"]; pw = reg[("sample", "event")]["pass_rate"]
    best = min((c for c in cells if c["edge"] == "none" and c["mode"] == "event"), key=lambda c: c["pass_rate"])
    res = dict(at=time.time(), strategy=STRAT, n_trades=int(len(t)), n_events=int(t.event.nunique()),
               trades_per_event=round(len(t) / t.event.nunique(), 2), edges={k: round(e, 2) for k, e in edges.items()},
               registered=dict(n_min=v["criteria"]["n_min"], false_pass=fp, power_at_sample_edge=pw), cells=cells,
               status="weak" if fp > 0.10 else "ok",
               why=(f"엣지 0 인 페이드가 등록 판정({v['criteria']['n_min']}건)을 통과할 확률 {fp:.0%} (캐스케이드 묶음 재표본), "
                    f"1년 표본 수준 엣지({full:+.1f}bp)의 통과 확률 {pw:.0%}; {best['n_min']}건이면 오통과 {best['pass_rate']:.0%}"),
               rule=__doc__.split("Method:")[1].split("Variants")[0].strip())
    os.makedirs(f"{sw}/state/lab", exist_ok=True)
    p = f"{sw}/state/lab/verdict_power.json"; tmp = p + ".tmp"; json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "verdict_power", dict(status=res["status"], why=res["why"], trades_per_event=res["trades_per_event"],
                                                     cells=[{k: c[k] for k in ("n_min", "edge", "mode", "pass_rate", "futile_rate")} for c in cells]))
    except Exception: pass   # noqa: BLE001
    return res


if __name__ == "__main__":
    import sys
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
    r = run(sims=int(sys.argv[1]) if len(sys.argv) > 1 else SIMS)
    print(r["why"]); print(f"{'n':>3} {'edge':>9} {'bp':>6} {'mode':>5} {'pass':>6} {'futile':>6}")
    for c in r["cells"]: print(f"{c['n_min']:>3} {c['edge']:>9} {c['edge_bp']:>6} {c['mode']:>5} {c['pass_rate']:>6.1%} {c['futile_rate']:>6.1%}")
